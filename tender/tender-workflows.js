// "Download Tender Documents": one handler per IREPS workflow.
// Every identifier (nitId, nitOid, tenderOID, letter ids, tokens, dates...) is read from the live
// IREPS responses; nothing captured from a previous session is baked in.
//
// Financial and Commercial Tabulation are downloaded from the tender's row: by closing date from IREPS "Search
// Tender" (scanTenderSearch), for one tender from its search row (or its row in IREPS "Closed Tenders");
// OUT OF SCOPE (never requested, enforced in tender-core.isExcludedUrl):
//   any other commTboPdfAction.do pdfType (e.g. a Techno-Commercial Tabulation). "TECH-TAB-<no>-<oid>.pdf" is
//   IREPS's name for the Commercial Tabulation itself, not a Techno-Commercial one; it passes only inside a
//   commercialTabulation response.

import {
  TenderError, SESSION_MSG, IREPS_DOWN_CODES, log, norm,
  irepsFetch, assertSession, parseHtml, formParams, findForm,
  elementActions, parseCalls, qparam, toRequest, requestKey, fetchDocument, fetchLinkedDocument, createSaver, safeSegment,
  INBOX_PATH, CORRES_LIST_PATH, CORRES_REPLY_PATH, CORRES_VIEW_FALLBACK_PATH, dmyOf, inlineScripts,
  isVendorInboxPage, isCorrespondencePage, pageNotRecognised, listFailed, listUnanswered, listCut,
} from './tender-core.js';
import { describeError } from '../utils/messages.js';
import { assertSameAccount, startTenderJob } from './tender-account.js';
import { printPageToPdf } from './tender-print.js';
import { sharedRun } from './tender-shared-run.js';
import {
  searchTender, findTenderRows, findTenderRowsLoose, fmtDate, railwayOf, tenderEquals,
  describeRow, loadForm, classifySearchResponse, closingDaySearchBody, nextResultPage, resultPageLink, resultPageLinks, searchResultsTotal,
  shownResultPage,
} from './tender-search.js';
import { withIrepsFormLock } from '../services/ireps-form-lock.js';
import { ecmDocumentFor, ecmCheckDocumentFor, ecmFileName, tenderEcmSink, CATEGORY_ECM_KIND } from './tender-ecm.js';
import { loadDownloadLogConfig, preflightDownloads, confirmRedownload, logDownload, flushDownloadLog, downloadRecord, downloadKey, TENDER_DOC_TYPE, LOG_DESTINATION, SKIP_REASON } from '../services/download-log.js';

const MAX_INBOX_PAGES = 15;
/** A list scanned by date (letters, Closed Tenders) normally stops long before this (see OLD_PAGES_TO_STOP). */
const MAX_LIST_PAGES = 60;
/** Consecutive pages older than the From date after which a newest-first list is not read further. */
const OLD_PAGES_TO_STOP = 2;
const INBOX_WINDOW_DAYS = 90;
const INBOX_WINDOWS = 5;

export const EXCLUSIONS = ['Techno-Commercial Tabulation'];
export const CATEGORY_KEYS = ['tenderPdf', 'attachments', 'corrigenda', 'myOffer', 'negotiation', 'counterOffer', 'loa', 'correspondence', 'financialTabulation', 'commercialTabulation'];
const DATE_RE = /\b\d{1,2}[-/ ](?:\d{1,2}|[A-Za-z]{3})[-/ ]\d{2,4}\b/;
const pad2 = (n) => String(n).padStart(2, '0');

// ---------------------------------------------------------------- result model

export function newCategory(category) {
  return { category, status: 'NOT_AVAILABLE', discovered: 0, downloaded: 0, failed: 0, files: [], warnings: [], note: '' };
}

/** DOWNLOADED | NOT_AVAILABLE | FAILED | PARTIAL */
export function finalize(r) {
  if (r.discovered === 0) r.status = 'NOT_AVAILABLE';
  else if (r.downloaded === 0) r.status = 'FAILED';
  else if (r.failed > 0 || r.downloaded < r.discovered) r.status = 'PARTIAL';
  else r.status = 'DOWNLOADED';
  return r;
}

/** A category that failed as a whole; `code`: the error's own code, kept on its FAILED file (a scheduled run names it). */
function failedCategory(category, message, code = '') {
  const r = newCategory(category);
  r.discovered = 1;
  r.failed = 1;
  r.note = message;
  r.files.push({ fileName: '', status: 'FAILED', error: message, ...(code ? { code } : {}) });
  return finalize(r);
}

/** Remove duplicate requests (same method/path/params) - different letters are never merged by title. */
export function dedupeItems(items) {
  const seen = new Set();
  return items.filter((it) => {
    if (!it.req) return true;
    const k = requestKey(it.req);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * The single download path used by every category: issue the request exactly as the IREPS page
 * would, validate/resolve the response into a real document, save it, return the file record.
 *   action = { req, opts, subdir, fileName(ext) -> string, id, category, before?(), print? }
 * `print`: a letter that IREPS only serves as a web page is printed by Chrome itself (Ctrl+P, see
 * tender-print.js) instead of the text-only rendering; if Chrome cannot print, the text PDF is kept.
 * Under "Save to: ECM / S3" (run.ecm) a document whose category has an ECM kind goes to the ECM
 * folder of the account's unit; when the ECM does not take it, it is saved locally as before.
 * The file record then carries `ecm` (and no relPath unless a local copy was made).
 */
/**
 * Fetch one IREPS document and save it (locally or to the ECM), with the download log record.
 *   action.print     : a web page is printed by Chrome as Ctrl+P would (tender-print.js)
 *   action.keepPage  : the page is the document and the files it links are its attachments (a corrigendum):
 *                      the page and each attachment are saved, as "<name>_Attachment_N<ext>"
 *   action.earlier   : (keepPage) what an earlier run saved of this document while an attachment failed (savedBefore):
 *                      the page and the attachments saved then are not saved again, only the ones missing
 *   action.pageOnly  : the page alone is the document (an LOA letter): nothing it links is fetched and exactly
 *                      one file is saved (no .html companion when Chrome cannot print it)
 *   action.trusted   : an allowed Financial / Commercial Tabulation response, its pdfType (see resolveIrepsDocument)
 *   action.logAs     : log tag for what IREPS answered (describeResponse)
 * A page with attachments is logged as downloaded (a scheduled run: reported saved) only once every attachment is
 * saved (2.1); until then the next run fetches it again for what is missing.
 * -> { files, converted, htmlKept, printError, attachmentFailures: [{ code, message }] }
 */
export async function resolveAndDownloadIrepsDocument(action, run) {
  if (action.before) await action.before();
  let doc = await fetchDocument(run.base, { ...action.req, relativeTo: action.req.relativeTo || run.ctx.searchUrl },
    { allowHtml: !!action.allowHtml, allowAnyFile: !!action.allowAnyFile, keepPage: !!action.keepPage, pageOnly: !!action.pageOnly, trusted: action.trusted || false, logAs: action.logAs || '', nameHint: action.nameHint || '' });
  const earlier = doc.kind === 'html' && action.keepPage ? action.earlier || null : null;
  let printError = '';
  if (doc.kind === 'html' && action.print && !earlier) {
    try {
      doc = { ...doc, bytes: await printPageToPdf(doc.page), converted: false, printed: true };
    } catch (e) {
      printError = e.message;
      log('Download', `Chrome print failed, keeping the text rendering: ${e.message}`);
    }
  }
  log('Download', `Validating document (${doc.kind}${doc.printed ? ', printed by Chrome' : doc.converted ? ', rendered from HTML' : ''})`);
  // a file IREPS served keeps the name IREPS gave it; DocLink names only what it made itself (a printed or
  // rendered page) or a file served without a name (a POST to a .do action)
  const given = doc.kind === 'file' && doc.sourceName ? doc.sourceName : action.fileName(doc.ext);
  const fileName = reserveFileName(run, action, action.id, given);
  const out = [];
  // the page's own record waits for its attachments: a corrigendum is downloaded only with all of them (2.1)
  let pageRecord;
  if (earlier) {
    log('Download', `${fileName}: saved by an earlier run as ${earlier.page.fileName}; only the attached documents missing then are fetched`);
    pageRecord = documentRecord(run, action, action.id, { filename: earlier.page.fileName, ecm: earlier.page.ecm || null });
  } else {
    const page = await saveDocument(run, action, { fileName, bytes: doc.bytes, contentType: doc.contentType, id: action.id, meta: action.meta },
      { converted: !!doc.converted, ...(doc.printed ? { printed: true } : {}), validation: { kind: doc.kind, extension: doc.ext, httpStatus: doc.httpStatus, contentType: doc.contentType || '' } },
      { holdRecord: !!doc.links?.length });
    out.push(page.entry);
    pageRecord = page.record;
    if (doc.kind === 'html' && !doc.printed && !action.pageOnly && !sharedRun()) {
      // Keep the complete original page next to the text rendering: nothing from the letter is lost.
      // (Not in a scheduled run: it saves to the ECM only, and the ECM has the rendering.)
      // (A page Chrome printed is already complete, as Ctrl+P would save it.)
      const htmlName = fileName.replace(/\.pdf$/i, '') + '.html';
      const savedHtml = await run.saver.save(action.subdir, htmlName, new TextEncoder().encode(doc.html), 'text/html');
      out.push({ fileName: savedHtml.relPath.split('/').pop(), relPath: savedHtml.relPath, status: 'DOWNLOADED', id: action.id || '', downloadId: savedHtml.downloadId, size: savedHtml.size, note: 'original HTML' });
    }
  }
  // the documents attached to the page, each saved next to it; one that fails does not undo the page. An attachment
  // keeps the number it was saved under by an earlier run; one saved now takes the next number after those.
  const attachmentFailures = [];
  const links = (doc.links || []).map((url) => ({ url, link: pathOf(url) }));
  const once = (link) => links.filter((x) => x.link === link).length === 1;
  let n = earlier ? Math.max(0, ...earlier.links.values()) : 0;
  let saved = 0;
  for (const { url, link } of links) {
    if (earlier?.links.has(link) && once(link)) continue; // saved by the earlier run
    try {
      const att = await fetchLinkedDocument(run.base, url, { allowAnyFile: !!action.allowAnyFile });
      if (!att) continue;
      n++;
      const title = [action.meta?.title, `Attachment ${n}`].filter(Boolean).join(' - ');
      const attId = `${action.id || ''}#${n}`;
      const attMeta = { ...action.meta, title };
      const attName = reserveFileName(run, { ...action, meta: attMeta }, attId, att.sourceName || `${fileName.replace(/\.[^.]+$/, '')}_Attachment_${n}${att.ext}`);
      out.push((await saveDocument(run, action, { fileName: attName, bytes: att.bytes, contentType: att.contentType, id: attId, meta: attMeta },
        { role: 'attachment', attachmentOf: fileName, link, validation: { kind: att.kind, extension: att.ext, httpStatus: att.httpStatus, contentType: att.contentType || '' } })).entry);
      saved++;
    } catch (e) {
      if (e.code === 'SESSION_EXPIRED' || e.code === 'EXCLUDED') throw e;
      const name = fileNameOf(url);
      attachmentFailures.push({ code: e.code || '', message: `${fileName}: an attached document${name ? ` (${name})` : ''} could not be downloaded (${e.message})` });
      log('Download', `attachment of ${fileName} failed: ${e.message}`);
    }
  }
  if (links.length) log('Download', `${fileName}: ${saved} attached document(s) saved${attachmentFailures.length ? `, ${attachmentFailures.length} not: it is logged as downloaded once they are in` : ''}`);
  if (pageRecord && !attachmentFailures.length) await logSaved(pageRecord);
  const rendered = !earlier && doc.kind === 'html' && !doc.printed;
  return { files: out, converted: rendered, htmlKept: rendered && !action.pageOnly, printError, attachmentFailures };
}

/** The file name a link ends with ("Revised_Spec.pdf"), or '' (never the URL itself: it goes in messages). */
function fileNameOf(url) {
  try {
    return decodeURIComponent(new URL(url, 'https://x.invalid/').pathname.split('/').pop() || '');
  } catch {
    return '';
  }
}

/**
 * What an earlier run of this job saved of a document it could not complete: a corrigendum whose page was saved while
 * an attached document failed (2.1). Read from the tender's download record (tender-jobs.js recordManifest keeps the
 * file entries saveDocument returns) -> { page: its entry, links: Map(link -> attachment number) }, or null: the job
 * keeps no ledger, the ledger has the document as complete (downloaded again only when asked, and then in full), or
 * no page of it was saved.
 */
function savedBefore(run, category, bucket, ledgerKey, id) {
  if (!run.ledger || !bucket || run.ledger.has(bucket, ledgerKey)) return null;
  const doc = String(id ?? '');
  const files = (run.ledger.manifest(run.ctx.tenderNo)?.files || []).filter((f) => f.category === category && f.status === 'DOWNLOADED');
  const page = files.find((f) => String(f.id) === doc && !f.role && f.note !== 'original HTML');
  if (!page) return null;
  const links = new Map();
  for (const f of files) {
    const n = f.role === 'attachment' && f.link && String(f.id).startsWith(`${doc}#`) ? Number(String(f.id).slice(doc.length + 1)) : 0;
    if (Number.isInteger(n) && n > 0) links.set(f.link, n);
  }
  return { page, links };
}

/**
 * The name a document is saved under, the same locally and in the ECM. Two different documents of one run
 * may come with the same IREPS name: the later one gets "_2", "_3"... when it would share the local folder
 * or the ECM document (a grouped "<T> - NIT" tells its PDFs apart by file name). Synchronous, so documents
 * saved in parallel never take the same name.
 */
function reserveFileName(run, action, id, fileName) {
  const ecmDoc = run.ecm ? ecmDocumentFor(action.category, { ...action, id }, run.ctx) : null;
  const scopes = [`dir:${safeSegment(action.subdir || '')}`, ...(ecmDoc ? [`ecm:${ecmDoc.kind}|${ecmDoc.title}`] : [])];
  run.fileNames ||= new Set();
  const taken = (name) => scopes.some((sc) => run.fileNames.has(`${sc}|${name.toLowerCase()}`));
  const dot = fileName.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [fileName.slice(0, dot), fileName.slice(dot)] : [fileName, ''];
  let name = fileName;
  for (let n = 2; taken(name); n++) name = `${stem}_${n}${ext}`;
  for (const sc of scopes) run.fileNames.add(`${sc}|${name.toLowerCase()}`);
  return name;
}

/** The download-log record of a saved document file: keyed by category, tender number and document id (downloadKey). */
const documentRecord = (run, action, id, { filename, ecm }) => downloadRecord(
  { docType: TENDER_DOC_TYPE[action.category] || 'tender_document', key: downloadKey.tender(action.category, run.ctx.tenderNo, id) },
  { filename, ecm, account: run.account }
);

/** Log a saved document: a scheduled run reports it with its reservation (tender-shared-run.js); a manual run queues it. */
async function logSaved(record) {
  const shared = sharedRun();
  if (shared) await shared.documentSaved(record);
  else logDownload(record);
}

/**
 * Save one document file (ECM or local) and record it in the download log. -> { entry: the result file entry, record }
 * `holdRecord`: the record is not logged here but returned, for the caller to log once the document is complete
 * (a page whose attachments are still to come); otherwise `record` is null.
 */
async function saveDocument(run, action, { fileName, bytes, contentType, id, meta }, extra = {}, { holdRecord = false } = {}) {
  const ecmDoc = run.ecm ? ecmDocumentFor(action.category, { ...action, id, meta }, run.ctx) : null;
  let saved;
  let ecm = null;
  if (ecmDoc) {
    const mimeType = /\.pdf$/i.test(fileName) ? 'application/pdf' : contentType || 'application/octet-stream';
    // "<T> - NIT": the tender PDF becomes the document's main file, so its attachments wait for it (runSteps)
    if (action.category === 'ATTACHMENTS' && run.nitPdfSaved) await run.nitPdfSaved;
    ({ ecm, local: saved } = await run.ecm.save({ ...ecmDoc, bytes, filename: ecmFileName(action.category, fileName, id), mimeType },
      () => run.saver.save(action.subdir, fileName, bytes, undefined, { exact: true })));
    log('Download', `ECM ${ecm.status}${ecm.site ? ` (${ecm.site})` : ''}: ${fileName}`);
  } else {
    saved = await run.saver.save(action.subdir, fileName, bytes, undefined, { exact: true });
  }
  const size = saved ? saved.size : bytes.length;
  const name = saved ? saved.relPath.split('/').pop() : fileName;
  // the download log (no-op when it is off); the HTML companion of a rendered page is not a document of its own
  const record = documentRecord(run, action, id, { filename: name, ecm });
  if (!holdRecord) await logSaved(record);
  const { validation, ...rest } = extra;
  // fileName / relPath: the file as Chrome saved it (L11); requestedPath: the name asked for, when Chrome had to change it
  const entry = { fileName: name, relPath: saved ? saved.relPath : null, ...(saved?.requestedPath ? { requestedPath: saved.requestedPath } : {}), status: 'DOWNLOADED', id: id || '', downloadId: saved ? saved.downloadId : null, size, ...rest,
    title: meta?.title || '', docDate: meta?.docDate || '', downloadedAt: new Date().toISOString(),
    validation: { ...validation, bytes: size },
    ...(ecm ? { ecm } : {}) };
  return { entry, record: holdRecord ? record : null };
}

// docs: the NIT documents, one entry each, so a NIT whose attachment failed is run again for that attachment
// alone (H7; NIT Documents re-opens the message until every NIT category succeeded)
const LEDGER_BUCKET = { TENDER_PDF: 'docs', ATTACHMENTS: 'docs', MY_OFFER: 'docs', CORRIGENDA: 'corrigenda', NEGOTIATION: 'letters', COUNTER_OFFER: 'letters', LOA: 'letters', CORRESPONDENCE: 'letters', FINANCIAL_TABULATION: 'letters', COMMERCIAL_TABULATION: 'letters' };

const ITEM_CONCURRENCY = 3;

/**
 * The download log's check (services/download-log.js): which of a category's documents this
 * user already downloaded to the same destination, or (Save to: ECM) the ECM already holds.
 * The panel asks which to download again; a "same answer for the rest of this run" is kept
 * on run.redownloadMemo (shared by every tender of a job). null when the log is off.
 */
const itemId = (it) => String(it.id ?? '') || '-'; // the NIT itself may have no id

async function checkAlreadyDownloaded(run, result, items, build) {
  if (!items.length) return null;
  const shared = sharedRun();
  if (shared) return reserveForSharedRun(shared, run, result, items);
  if (!(await loadDownloadLogConfig())) return null;
  const toEcm = Boolean(run.ecm && CATEGORY_ECM_KIND[result.category]);
  const candidates = items.map((it) => ({
    id: itemId(it),
    label: `${run.ctx.tenderNo} - ${build(it).meta?.title || it.id || result.category}`,
    log: { docType: TENDER_DOC_TYPE[result.category] || 'tender_document', key: downloadKey.tender(result.category, run.ctx.tenderNo, it.id) },
    ecm: toEcm ? ecmCheckDocumentFor(result.category, build(it), run.ctx) : null, // null for grouped kinds (NIT, LOA, Result)
  }));
  const memo = run.redownloadMemo || (run.redownloadMemo = {});
  const asked = new Set(); // what the question named: one downloaded again is downloaded in full (savedBefore is not used)
  const ask = (question) => {
    for (const q of [...question.alreadyDownloaded, ...question.inEcm]) asked.add(q.id);
    // categories run in parallel: their questions wait in turn, so a remembered answer applies at once
    const answered = (memo.turn || Promise.resolve()).then(async () => {
      const ids = [...new Set([...question.alreadyDownloaded, ...question.inEcm].map((q) => q.id))];
      if (memo.answer === 'skip') return { redownload: [] };
      if (memo.answer === 'all') return { redownload: ids };
      const answer = await confirmRedownload({ ...question, forRun: true });
      if (answer && answer.sameForRun) memo.answer = answer.redownload.length === 0 ? 'skip' : answer.redownload.length === ids.length ? 'all' : undefined;
      return answer;
    });
    memo.turn = answered.catch(() => {});
    return answered;
  };
  const checked = await preflightDownloads(candidates, { destination: toEcm ? LOG_DESTINATION.ECM : LOG_DESTINATION.LOCAL, account: run.account, ask });
  for (const w of checked.warnings) result.warnings.push(w);
  return { ...checked, asked };
}

/**
 * A scheduled run (tender-shared-run.js): every document is reserved for the IREPS account before it is
 * fetched; one anyone already saved (or another run holds) is skipped, without a question. A reservation
 * that cannot be made throws, so nothing is fetched without one.
 */
async function reserveForSharedRun(shared, run, result, items) {
  const keyOf = (it) => downloadKey.tender(result.category, run.ctx.tenderNo, it.id);
  const { granted, taken } = await shared.reserveDocuments(items.map(keyOf));
  const skip = new Map();
  for (const it of items) if (!granted.has(keyOf(it))) skip.set(itemId(it), taken.get(keyOf(it)) || { reason: SKIP_REASON.ALREADY_SAVED_FOR_ACCOUNT, by: '' });
  return { checked: true, skip, warnings: [] };
}

/**
 * A scheduled run (tender-shared-run.js) hears why a document failed, so the Schedule view can name the
 * document and the reason. Reporting never fails the category.
 */
function reportSharedFailure(run, result, outcome, build) {
  const shared = sharedRun();
  if (!shared || !shared.documentFailed) return;
  try {
    const title = build(outcome.item).meta?.title || outcome.item.id || result.category;
    shared.documentFailed({ key: downloadKey.tender(result.category, run.ctx.tenderNo, outcome.item.id), doc: `Tender ${run.ctx.tenderNo} - ${title}`, code: outcome.error.code || '', detail: outcome.error.message });
  } catch (e) {
    log(result.category, `the failure of ${outcome.item.id || ''} was not reported to the scheduler: ${e.message}`);
  }
}

/** The name a document goes by in the panel ("5821368.pdf - SBD JUNE-26", "NIT / Tender document"); '' when unknown. */
function itemTitle(item, build) {
  try {
    return build(item).meta?.title || '';
  } catch {
    return '';
  }
}

/**
 * A document saved without all of its attached documents (a corrigendum, 2.1): each one missing is a failed document
 * of the category (so it is PARTIAL), and a scheduled run reports the document itself as failed with the first
 * reason: its reservation is released, the slot ends partial and the next check fetches what is missing. The
 * document's own record is not logged until then (resolveAndDownloadIrepsDocument).
 */
function attachmentsFailed(run, result, o, build) {
  for (const f of o.attachmentFailures) {
    result.discovered++;
    result.failed++;
    result.files.push({ fileName: '', id: o.item.id || '', status: 'FAILED', role: 'attachment', error: f.message, code: f.code });
  }
  reportSharedFailure(run, result, { item: o.item, error: o.attachmentFailures[0] }, build);
}

async function downloadItems(run, result, items, build) {
  items = dedupeItems(items);
  const bucket = LEDGER_BUCKET[result.category];
  // a NIT document is told apart by its link too: two attachments can share one IREPS name
  const ledgerKey = (it) => `${result.category}|${run.ctx.tenderNo}|${it.id}${bucket === 'docs' && it.req ? `|${pathOf(it.req.url)}` : ''}`;
  const logged = await checkAlreadyDownloaded(run, result, items, build);
  if (logged && logged.checked) {
    // the signed-in user's own download log decides (the ledger is still kept, below)
    result.skippedFiles = items.filter((it) => logged.skip.has(itemId(it))).map((it) => ({ id: it.id || '', title: build(it).meta?.title || '', skip: logged.skip.get(itemId(it)) }));
    result.alreadyDownloaded = result.skippedFiles.length;
    items = items.filter((it) => !logged.skip.has(itemId(it)));
  } else if (run.ledger && bucket && run.ledgerMode === 'skip') {
    // scheduled jobs: only what has not been downloaded before (also when the download log cannot answer)
    const fresh = items.filter((it) => !run.ledger.has(bucket, ledgerKey(it)));
    result.alreadyDownloaded = items.length - fresh.length;
    items = fresh;
  }
  result.discovered = items.length;
  if (items.length) {
    try {
      await assertSameAccount(run.account, { base: run.base }); // steps run in parallel: re-check before this category starts saving
    } catch (e) {
      // a scheduled run reserved these documents already: each is reported with why it was not fetched (5.10)
      for (const item of items) reportSharedFailure(run, result, { item, error: e }, build);
      throw e;
    }
  }
  // up to ITEM_CONCURRENCY documents of one category download at the same time; results keep the list order
  const outcomes = new Array(items.length);
  let next = 0;
  let fatal = null;
  const worker = async () => {
    while (!fatal && next < items.length) {
      const i = next++;
      const item = items[i];
      try {
        if (item.skip) throw new TenderError(item.skip.code, item.skip.message);
        const action = { category: result.category, ...build(item) };
        // a corrigendum an earlier run left without an attachment: only what is missing (not when asked to download it again)
        if (action.keepPage && !logged?.asked?.has(itemId(item))) action.earlier = savedBefore(run, result.category, bucket, ledgerKey(item), item.id);
        const got = await resolveAndDownloadIrepsDocument(action, run);
        // the ledger marks a document once it is complete: a corrigendum whose attachment failed is fetched again (2.1)
        if (run.ledger && bucket && !got.attachmentFailures.length) run.ledger.mark(bucket, ledgerKey(item));
        outcomes[i] = { ok: true, item, ...got };
      } catch (e) {
        if (e.code === 'SESSION_EXPIRED' || e.code === 'EXCLUDED') { fatal = fatal || e; return; }
        outcomes[i] = { ok: false, item, error: e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ITEM_CONCURRENCY, items.length) }, worker));
  if (fatal) throw fatal;
  for (const o of outcomes) {
    if (!o) continue;
    if (o.ok) {
      result.downloaded++;
      result.files.push(...o.files);
      if (o.printError) result.warnings.push(`Chrome could not print these documents as Ctrl+P would: ${o.printError}`);
      if (o.attachmentFailures.length) attachmentsFailed(run, result, o, build);
      if (o.converted) {
        result.warnings.push(o.htmlKept
          ? 'Some documents were printable web pages. A text-only PDF rendering and the complete original .html were saved; the PDF does not keep the page layout.'
          : 'Some documents were printable web pages. A text-only PDF rendering was saved; the PDF does not keep the page layout.');
      }
    } else {
      result.failed++;
      // named as a downloaded or skipped document is, so the panel says which one failed
      result.files.push({ fileName: '', id: o.item.id || '', title: itemTitle(o.item, build), status: 'FAILED', error: o.error.message, code: o.error.code || '' });
      log(result.category, `failed ${o.item.id || ''}: ${o.error.message}`);
      reportSharedFailure(run, result, o, build);
    }
  }
  result.warnings = [...new Set(result.warnings)];
  flushDownloadLog();
  return finalize(result);
}

// ---------------------------------------------------------------- identifiers
// Each identifier has its own meaning and is only ever filled from a parameter of the same name.
// (nitOid also has a lower-priority source, see ensureNitOid.)

const ID_PARAMS = { nitid: 'nitId', nitoid: 'nitOid', tenderoid: 'tenderOID', tdid: 'tdId', tdversion: 'tdVersion', bidid: 'bidId' };
const SOURCE_RANK = { inbox: 3, correspondence_list: 2, row_oid: 1 };

function setId(run, key, value, source) {
  if (!value) return;
  const cur = run.ids[key];
  if (!cur) {
    run.ids[key] = value;
    run.idSource[key] = source;
    log('Tender', `${key} discovered (${source})`);
  } else if (cur !== value) {
    // only nitOid has competing sources of different reliability; every other id keeps its first (tender-row) value
    if (key === 'nitOid' && (SOURCE_RANK[source] || 0) > (SOURCE_RANK[run.idSource[key]] || 0)) {
      log('Tender', `${key} replaced by a more reliable source (${source})`);
      run.ids[key] = value;
      run.idSource[key] = source;
    } else {
      log('Tender', `${key} conflict ignored (${source})`);
    }
  }
}

function noteIds(run, url, source) {
  let u;
  try {
    u = new URL(url, 'https://x.invalid/');
  } catch {
    return;
  }
  for (const [k, v] of u.searchParams) {
    const key = ID_PARAMS[k.toLowerCase()];
    if (key) setId(run, key, v, source);
  }
}

const allReqs = (actions) => actions.flatMap((a) => a.reqs.map((r) => ({ ...r, action: a })));
const pathOf = (u) => {
  try {
    return new URL(u, 'https://x.invalid/').pathname;
  } catch {
    return String(u);
  }
};

// ---------------------------------------------------------------- page-script route inference

/**
 * Reconstruct the URL that a page's own helper (e.g. showPubCorriDetail, viewPublishedLtr) builds,
 * by reading the helper's source out of the live page instead of assuming a route.
 *   -> { method, url } | null
 */
export function inferRoute(scriptText, fnName, argValues) {
  const src = scriptText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
  const at = src.search(new RegExp(`function\\s+${fnName}\\s*\\(`, 'i'));
  if (at < 0) return null;
  const rest = src.slice(at);
  const next = rest.slice(10).search(/\nfunction\s/);
  const body = next < 0 ? rest.slice(0, 5000) : rest.slice(0, next + 10);
  const params = (/function\s+\w+\s*\(([^)]*)\)/.exec(body)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const vars = {};
  for (const m of body.matchAll(/\bvar\s+(\w+)\s*=\s*(['"])([^'"]*)\2\s*;?/g)) if (m[1] !== 'url') vars[m[1]] = m[3];
  params.forEach((p, i) => (vars[p] = argValues[i] ?? ''));

  let chosen = null;
  for (const m of body.matchAll(/(?:\bvar\s+)?\burl\s*=\s*([^;]+);/g)) {
    const before = body.slice(Math.max(0, m.index - 160), m.index);
    const cond = [...before.matchAll(/(\w+)\s*==\s*["']([^"']*)["']/g)].pop();
    if (cond && vars[cond[1]] !== undefined && vars[cond[1]] !== cond[2]) continue;
    // a condition on a variable we cannot resolve is not a match unless it is the only assignment
    if (cond && vars[cond[1]] === undefined) {
      chosen = chosen || m[1];
      continue;
    }
    chosen = m[1];
  }
  if (!chosen) return null;

  let url = '';
  for (const tok of chosen.match(/(['"])(?:(?!\1).)*\1|[A-Za-z_$][\w$]*/g) || []) {
    if (/^['"]/.test(tok)) url += tok.slice(1, -1);
    else if (vars[tok] !== undefined) url += vars[tok];
    else return null; // an identifier we cannot resolve: do not guess
  }
  const method = /postRequest\w*\s*\(/i.test(body) ? 'POST' : 'GET';
  return { method, url };
}


// ---------------------------------------------------------------- NIT page (shared)

function nitPage(run) {
  // cached as a promise so steps running in parallel share one request
  if (!run.nitP) run.nitP = loadNitPage(run).catch((e) => { run.nitP = null; throw e; });
  return run.nitP;
}

async function loadNitPage(run) {
  const act = allReqs(run.ctx.row.actions).find((r) => /nitPublish\.do/i.test(pathOf(r.url)));
  if (!act) throw new TenderError('NO_NIT', 'The tender row has no View NIT action.');
  noteIds(run, act.url, 'row_action');
  run.ctx.nitPageUrl = act.url;
  const res = await irepsFetch(run.base, act.url, { relativeTo: run.ctx.searchUrl });
  assertSession(res);
  if (res.status !== 200) throw new TenderError('HTTP', `View NIT page returned HTTP ${res.status}.`);
  const doc = parseHtml(res.text());
  log('Tender', `View NIT page loaded (title "${norm(doc.title)}")`);
  return { res, doc, actions: elementActions(doc.body || doc) };
}

// ---------------------------------------------------------------- A. Tender / NIT PDF

async function tenderPdf(run) {
  const r = newCategory('TENDER_PDF');
  const { ctx } = run;
  let req = allReqs(ctx.row.actions).find((x) => /viewNitPdf_[^/]*\.pdf/i.test(x.url));
  if (!req) {
    log('TenderPDF', 'No direct PDF action on the tender row; opening the View NIT page');
    const nit = await nitPage(run);
    req = allReqs(nit.actions).find((x) => /viewNitPdf_[^/]*\.pdf/i.test(x.url)) ||
      allReqs(nit.actions).find((x) => /download tender doc/i.test(x.action.label) && x.url);
  }
  if (!req) return failedCategory('TENDER_PDF', 'No Tender PDF action was found on the tender row or the View NIT page.');
  ctx.tenderPdfUrl = pathOf(req.url);
  ctx.discoveredActions.tenderPdf = [{ method: req.method, path: ctx.tenderPdfUrl }];
  log('TenderPDF', 'PDF action discovered');
  return downloadItems(run, r, [{ id: run.ids.nitId || '', req: { ...toRequest(req.url, req.method), relativeTo: ctx.searchUrl } }], (it) => ({
    req: it.req, subdir: 'NIT_and_Supporting_Documents', id: it.id, meta: { title: 'NIT / Tender document' }, fileName: () => `NIT_${safeSegment(ctx.tenderNo)}.pdf`,
  }));
}

// ---------------------------------------------------------------- B. Tender attachments

const LIST_HEADING = /list of documents attached with the tender/i;

/** Parse the "List of documents attached with the tender" table of a View NIT page. */
export function parseAttachmentRows(doc) {
  const all = [...doc.querySelectorAll('*')];
  const heading = all.find((e) => LIST_HEADING.test(norm(e.textContent)) && ![...e.children].some((c) => LIST_HEADING.test(norm(c.textContent))));
  if (!heading) return { found: false, rows: [] };
  const after = (a, b) => !!(a.compareDocumentPosition(b) & 4); // b follows a
  // the section ends at the next heading ("Corrigenda")
  const endMark = all.find((e) => after(heading, e) && !heading.contains(e) && !e.children.length && /^corrigend/i.test(norm(e.textContent)));
  const rowsOf = (t) => [...t.querySelectorAll('tr')].filter((tr) => !tr.querySelector('tr') && after(heading, tr) && (!endMark || after(tr, endMark)) && tr.querySelector('a,[onclick]'));
  const table = [...doc.querySelectorAll('table')].filter((t) => !t.querySelector('table')).find((t) => rowsOf(t).length);
  if (!table) return { found: true, rows: [] };
  const rows = [];
  for (const tr of rowsOf(table)) {
    if (tr.querySelector('th') || /^s\.?\s*no/i.test(norm(tr.textContent))) continue;
    const cells = [...tr.children].filter((c) => /^t[dh]$/i.test(c.tagName)).map((c) => norm(c.textContent));
    const acts = allReqs(elementActions(tr)).filter((x) => x.url && !/^(javascript:|#)/i.test(x.url));
    if (!acts.length) continue;
    rows.push({ cells, req: acts[0], name: norm(tr.querySelector('a')?.textContent) || cells[1] || '', description: cells.length > 2 ? cells[2] : '' });
  }
  return { found: true, rows };
}

const stemOf = (n) => String(n).replace(/\.[A-Za-z0-9]{2,5}$/, '');

async function attachments(run) {
  const r = newCategory('ATTACHMENTS');
  const { ctx } = run;
  const nit = await nitPage(run);
  const { found, rows } = parseAttachmentRows(nit.doc);
  log('Attachments', `Found ${rows.length} attachments (section ${found ? 'present' : 'absent'})`);
  if (!found) {
    const looksLikeNit = /download tender doc|tender no/i.test(norm(nit.doc.body?.textContent));
    if (!looksLikeNit) return failedCategory('ATTACHMENTS', `Unexpected page for View NIT (title "${norm(nit.doc.title)}"); attachments could not be listed.`);
    r.note = 'The View NIT page has no attached-documents section.';
    return finalize(r);
  }
  const items = rows.map((x, i) => ({
    id: stemOf(x.name), index: i + 1, name: x.name, description: x.description, meta: { name: x.name, description: x.description },
    req: { ...toRequest(x.req.url, x.req.method), relativeTo: nit.res.url },
  }));
  ctx.attachments = items.map((i) => ({ name: i.name, description: i.description }));
  ctx.discoveredActions.attachments = items.map((i) => ({ method: i.req.method, path: pathOf(i.req.url) }));
  return downloadItems(run, r, items, (it) => ({
    req: it.req, subdir: 'NIT_and_Supporting_Documents', id: it.id, meta: { title: [it.name, it.description].filter(Boolean).join(' - ') }, allowAnyFile: true, nameHint: it.name,
    fileName: (ext) => {
      const stem = safeSegment(stemOf(it.name), 60);
      const desc = it.description && norm(it.description).toLowerCase() !== norm(it.name).toLowerCase() ? safeSegment(stemOf(it.description), 60) : '';
      const base = desc && !desc.toLowerCase().includes(stem.toLowerCase()) ? `${desc}_${stem}` : stem;
      return `Attachment_${pad2(it.index)}_${base.replace(/\s+/g, '_')}${ext}`;
    },
  }));
}

// ---------------------------------------------------------------- C. Published corrigenda

/** Rows of the "View Published Corrigendum" list: showPubCorriDetail('<corrigendumId>','<cn>'). */
export function parseCorrigendumList(doc) {
  const items = [];
  const seen = new Set();
  for (const el of doc.querySelectorAll('[onclick],a[href]')) {
    const src = `${el.getAttribute('onclick') || ''} ${el.getAttribute('href') || ''}`;
    const call = parseCalls(src).find((c) => /^showPubCorriDetail$/i.test(c.fn));
    if (!call) continue;
    const [corrigendumId, cn] = call.args;
    if (!corrigendumId || seen.has(`${corrigendumId}|${cn}`)) continue;
    seen.add(`${corrigendumId}|${cn}`);
    const cells = [...(el.closest('tr')?.children || [])].map((c) => norm(c.textContent)).filter(Boolean);
    items.push({
      id: corrigendumId, corrigendumId, cn, args: call.args,
      number: cells.find((c) => /corrigendum/i.test(c)) || '',
      publishedDate: cells.map((c) => DATE_RE.exec(c)?.[0]).find(Boolean) || '',
    });
  }
  // Only real showPubCorriDetail rows count. (Never scrape stray .pdf links: every IREPS page footer
  // carries About/Disclaimer/Privacy/Terms/Copyright PDFs.)
  return items;
}


// ---------------------------------------------------------------- corrigendum notices in the message inbox

/** Today (or `d`) as dd/mm/yyyy. */
export const todayStr = (d = new Date()) => dmyOf(d);

/**
 * "Issue of Corrigendum towards <unit>, Tender no: <no>" messages in My Messages > Inbox sent on `dateStr`
 * (default: today). These are notices only - the corrigendum document itself comes from the tender's
 * published list - but they tell us a corrigendum was issued today.
 */
/**
 * Read My Messages > Inbox (POST vendorInboxLink.do listType=MyMsg&pageNo=N, newest first) and return the
 * messages sent on any of `dates` (dd/mm/yyyy) whose subject `parse()` accepts.
 * Stops once a whole page is older than the earliest wanted date. A page IREPS fails to give (HTTP error),
 * or one with no messages that is not the inbox, ends the scan as before, and the messages read so far are
 * still returned - with `incomplete` (on the array) saying why the rest was not read (H4). So does a later page
 * IREPS does not answer at all (2.5), and the page limit while IREPS shows more pages (10.1).
 * My Messages carries a Struts token (corrigendum response.har), so the scan runs under the IREPS form lock, as
 * scanMessages does (M2); its callers (the corrigendum step, the NIT and corrigendum jobs) hold no lock.
 */
export function scanInbox(run, dates, parse) {
  return withIrepsFormLock(() => scanInboxPages(run, dates, parse));
}

async function scanInboxPages(run, dates, parse) {
  const wanted = new Set(dates);
  const key = (d) => d.split('/').reverse().join('');
  const earliest = [...wanted].map(key).sort()[0];
  const out = [];
  let prevSig = '';
  for (let pageNo = 1; pageNo <= MAX_INBOX_PAGES; pageNo++) {
    let res;
    try {
      res = await irepsFetch(run.base, INBOX_PATH, { method: 'POST', form: { listType: 'MyMsg', pageNo: String(pageNo) } });
    } catch (e) {
      if (pageNo === 1 || !IREPS_DOWN_CODES.has(e.code)) throw e;
      out.incomplete = listUnanswered(`My Messages page ${pageNo}`, e).message;
      break;
    }
    assertSession(res);
    if (res.status !== 200) { out.incomplete = listFailed(`My Messages page ${pageNo}`, res.status).message; break; }
    const doc = parseHtml(res.text());
    const rows = [...doc.querySelectorAll('tr')].filter((tr) => !tr.querySelector('tr') && /^\d{2}\/\d{2}\/\d{4}/.test(norm(tr.firstElementChild?.textContent)));
    if (!rows.length && !isVendorInboxPage(doc)) { out.incomplete = pageNotRecognised(`My Messages page ${pageNo}`, doc).message; break; }
    const sig = rows.map((r) => norm(r.textContent)).join('\n');
    if (!rows.length || sig === prevSig) break;
    prevSig = sig;
    for (const tr of rows) {
      const date = norm(tr.firstElementChild.textContent).slice(0, 10);
      if (!wanted.has(date)) continue;
      const subject = norm(tr.querySelector('a[title]')?.getAttribute('title') || tr.textContent);
      const hit = parse(subject);
      if (hit) out.push({ date, subject, ...hit, messageOid: qparam(tr.innerHTML.match(/ViewMessageDetailAction\.do\?oid=\d+/)?.[0] || '', 'oid') });
    }
    if (rows.every((tr) => key(norm(tr.firstElementChild.textContent).slice(0, 10)) < earliest)) break;
    if (pageNo === MAX_INBOX_PAGES && hasMorePages(doc, pageNo)) out.incomplete = listCut('My Messages', MAX_INBOX_PAGES).message;
  }
  if (out.incomplete) log('Inbox', `My Messages not read to the end: ${out.incomplete}`, 'warn');
  return out;
}

const TENDER_AT_END = /tender\s*(?:no\.?|number)\s*:?\s*(\S+)\s*$/i;

/** "Issue of Corrigendum towards <unit>, Tender no: X" notices sent on `dateStr` (default today); optional tender filter. */
export async function findCorrigendumNotices(run, { tenderNo = null, dateStr = todayStr() } = {}) {
  return scanInbox(run, [dateStr], (subject) => {
    const m = /corrigendum/i.test(subject) && TENDER_AT_END.exec(subject);
    if (!m) return null;
    if (tenderNo && norm(m[1]).toLowerCase() !== norm(tenderNo).toLowerCase()) return null;
    return { tenderNo: m[1] };
  });
}

/** "NIT for <dept/unit>, Tender Number: X" notices sent on any of `dates`. */
export async function findNitNotices(run, dates) {
  return scanInbox(run, dates, (subject) => {
    const m = /^NIT for\b/i.test(subject) && TENDER_AT_END.exec(subject);
    return m ? { tenderNo: m[1] } : null;
  });
}

async function corrigenda(run) {
  const r = newCategory('CORRIGENDA');
  const { ctx } = run;
  const list = allReqs(ctx.row.actions).find((x) => /viewCorrigendum\.do/i.test(pathOf(x.url)));
  if (!list) {
    log('Corrigendum', 'Found 0 published corrigenda (no action on the tender row)');
    r.note = 'The tender row has no Published Corrigendum action.';
    return finalize(r);
  }
  noteIds(run, list.url, 'row_action');
  ctx.discoveredActions.corrigenda = [{ method: list.method, path: pathOf(list.url) }];
  const res = await irepsFetch(run.base, list.url, { method: list.method, relativeTo: ctx.searchUrl });
  assertSession(res);
  const doc = parseHtml(res.text());
  const items = parseCorrigendumList(doc);
  log('Corrigendum', `Found ${items.length} published corrigenda (page "${norm(doc.title)}", HTTP ${res.status})`);
  if (res.status !== 200 || (!items.length && !/corrigendum/i.test(norm(doc.title)))) {
    return failedCategory('CORRIGENDA', `Unexpected response for the corrigendum list (HTTP ${res.status}, title "${norm(doc.title)}").`);
  }
  if (!items.length) {
    // nothing published in the list: look for a corrigendum notice sent to the inbox today
    try {
      const notices = await findCorrigendumNotices(run, { tenderNo: ctx.tenderNo });
      log('Corrigendum', `Inbox notices dated today: ${notices.length}`);
      if (notices.length) {
        r.note = 'The inbox has a corrigendum notice for this tender dated today, but IREPS does not list a published corrigendum yet. Try again later.';
      } else if (notices.incomplete) {
        r.note = `IREPS lists no published corrigendum for this tender. DocLink could not read all of My Messages for a corrigendum notice dated today: ${notices.incomplete}`;
      }
    } catch (e) {
      if (e.code === 'SESSION_EXPIRED') throw e;
      log('Corrigendum', `inbox notice check failed: ${e.message}`, 'warn');
      // the list itself was read (no corrigendum published); say that today's notices could not be checked
      r.note = `IREPS lists no published corrigendum for this tender. DocLink could not check My Messages for a corrigendum notice dated today: ${e.message}`;
    }
    return finalize(r);
  }
  ctx.corrigenda = items.map((i) => ({ number: i.number, cn: i.cn, publishedDate: i.publishedDate }));
  const wantDate = (d) => (run.dateRange ? run.dateRange.has(d) : run.onlyDate ? d === run.onlyDate : true);
  if (run.onlyDate || run.dateRange) {
    // date-based runs: just the corrigenda published in the selected range, not the tender's older ones
    const todays = items.filter((i) => wantDate(i.publishedDate));
    log('Corrigendum', `${todays.length} of ${items.length} listed corrigenda fall in the selected date(s)`);
    if (!todays.length) {
      r.note = `The list has no corrigendum dated ${run.onlyDate || 'in the selected range'} yet.`;
      return finalize(r);
    }
    items.splice(0, items.length, ...todays);
  }

  const scripts = inlineScripts(doc);
  for (const it of items) {
    if (it.direct) {
      it.req = { ...toRequest(it.direct.url, it.direct.method), relativeTo: res.url };
      continue;
    }
    const route = inferRoute(scripts, 'showPubCorriDetail', it.args);
    if (!route) {
      it.skip = { code: 'NO_ROUTE', message: 'Could not read the corrigendum detail route from the IREPS page.' };
      continue;
    }
    it.req = { ...toRequest(route.url, route.method), relativeTo: res.url };
  }
  // print: IREPS shows a corrigendum as a web page (POST supply/viewCorrigendum.do) that staff save with Ctrl+P;
  // Chrome prints it to PDF as it does the published letters. A corrigendum served as a file is saved as is.
  // keepPage: a document attached to the corrigendum is linked from that page; it is saved next to the page,
  // never in its place.
  return downloadItems(run, r, items, (it) => ({
    req: it.req, subdir: 'Corrigenda', id: it.id, meta: { title: it.number, docDate: it.publishedDate }, allowHtml: true, allowAnyFile: true, print: true, keepPage: true,
    fileName: (ext) => `Corrigendum_${pad2(parseInt(it.cn, 10) || items.indexOf(it) + 1)}_${safeSegment(ctx.tenderNo)}${ext}`,
  }));
}

// ---------------------------------------------------------------- D. My Offer

async function myOffer(run) {
  const r = newCategory('MY_OFFER');
  const { ctx } = run;
  const offer = allReqs(ctx.row.actions).find((x) => /commTboPdfAction\.do/i.test(pathOf(x.url)) && /^offer$/i.test(qparam(x.url, 'pdfType')));
  log('MyOffer', `Checking offer action: ${offer ? 'found' : 'not present'}`);
  if (!offer) {
    r.note = 'No My Offer action is shown for this tender (it appears on the tender row once you have submitted an offer).';
    return finalize(r);
  }
  setId(run, 'tenderOID', qparam(offer.url, 'tenderOID'), 'row_action');
  ctx.discoveredActions.myOffer = [{ method: offer.method, path: pathOf(offer.url) }];
  const acct = qparam(offer.url, 'accountID');
  const item = { id: qparam(offer.url, 'tenderOID'), req: { ...toRequest(offer.url, offer.method), relativeTo: ctx.searchUrl } };
  if (acct && acct !== run.account.irepsAccountId) {
    item.skip = { code: 'ACCOUNT_MISMATCH', message: `Account mismatch: this offer belongs to account ${acct} but the active account is ${run.account.irepsAccountId}.` };
  }
  return downloadItems(run, r, [item], (it) => ({
    req: it.req, subdir: 'My_Offer', id: it.id, meta: { title: 'My Offer' }, fileName: () => `My_Offer_${safeSegment(ctx.tenderNo)}.pdf`,
  }));
}

// ---------------------------------------------------------------- D2. Financial / Commercial Tabulation

/**
 * The tabulations sit next to My Offer on commTboPdfAction.do (pdfType=...), on the tender's row in IREPS
 * "Closed Tenders" (Vendor inbox, Tenders > Closed Tenders, filtered by closing date) once the bids are opened:
 *   View Financial Tabulation   /epsn/tbo/commTboPdfAction.do?tenderOID=<oid>&pdfType=financialTabulation&accountID=<acct>
 *   View Commercial Tabulation  /epsn/tbo/commTboPdfAction.do?pdfType=commercialTabulation&tenderOID=<oid>&accountID=<acct>
 * (01_api_data/finncial and commercial documentation response.har). Both open with postRequestNewWindow (POST).
 */
export const TABULATIONS = Object.freeze({
  financialTabulation: { pdfType: 'financialTabulation', category: 'FINANCIAL_TABULATION', key: 'financialTabulation', label: 'Financial Tabulation', file: 'Financial_Tabulation' },
  commercialTabulation: { pdfType: 'commercialTabulation', category: 'COMMERCIAL_TABULATION', key: 'commercialTabulation', label: 'Commercial Tabulation', file: 'Commercial_Tabulation' },
});
const CLOSED_STATUS = 'MyBidsClosed';
const CLOSED_WINDOW_DAYS = 90; // the Closed Tenders page's own default range
/** Search Tender shows 25 rows a page; one closing day was 49 pages (19 Nov 2026, Stores), read to its end within this. */
const MAX_SEARCH_PAGES = 100;
/**
 * Search Tender requests of one closing day under way at once: the result page read next and up to two after it,
 * as PO Search reads its pages (PAGE_FETCH_CONCURRENCY). IREPS takes about 13 s over each page (23 Nov 2026: 76
 * pages in 16.5 min, one at a time), and three at a time stays gentle on it.
 */
const SEARCH_PAGES_AT_ONCE = 3;
/**
 * A closing day whose different tenders are still fewer than IREPS's count after its last page has its pages read
 * again, at most this many more times (readClosingDay): 1 Dec 2026, IREPS listed 1640 tenders closing on 30/11/2026
 * and two runs read 1345 and 1312 of them over its pages.
 */
const SEARCH_READ_AGAIN_PASSES = 2;
/** How many more times a result page IREPS answered as another page is asked for on its own (readClosingDay). */
const WRONG_PAGE_RETRIES = 2;
/**
 * How often one closing day is searched again when IREPS's answers stop being the day's own pages (readClosingDay
 * resumeAt). IREPS keeps one search per login, so a Search Tender search made in the same IREPS login while DocLink reads
 * a day's pages would turn them into that search's (not seen live yet). "IREPS answered page 1 each time page 20 was
 * asked for" (1-4 Dec 2026) was not that: IREPS sent page 20, and DocLink took it for page 1 (shownResultPage).
 */
const SEARCH_RESUMES = 2;
const CLOSING_RE = /^(\d{2}\/\d{2}\/\d{4})(?:\s+\d{1,2}:\d{2})?$/;
/** "23/10/2026 11:30" or "23/10/2026" -> that day (local), or null. */
const closingDay = (text) => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(norm(text));
  return m ? new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : null;
};

const tabulationReq = (actions, pdfType) =>
  allReqs(actions).find((x) => /commTboPdfAction\.do/i.test(pathOf(x.url)) && qparam(x.url, 'pdfType').toLowerCase() === pdfType.toLowerCase()) || null;

/**
 * The rows of a Closed Tenders page:
 *   Dept/Rly. Unit | Tender No. (Bid Id) | Tender Title | Closing Date/Time | Actions
 * -> [{ tenderNo, bidId, nitId, tenderOid, dept, title, closingDate, links: { financialTabulation, commercialTabulation } }]
 * A link is the request ({ method, url }) or null when IREPS does not show it (yet).
 */
export function parseClosedTenders(doc) {
  const rows = [];
  for (const tr of doc.querySelectorAll('tr')) {
    if (tr.querySelector('tr')) continue;
    const nitLink = [...tr.querySelectorAll('a')].find((a) => /nitPublish\.do/i.test(`${a.getAttribute('onclick') || ''} ${a.getAttribute('href') || ''}`) && norm(a.textContent));
    if (!nitLink) continue;
    const cells = [...tr.children].filter((c) => /^td$/i.test(c.tagName));
    const at = cells.indexOf(nitLink.closest('td'));
    const text = (i) => (i >= 0 && i < cells.length ? norm(cells[i].textContent) : '');
    const actions = elementActions(tr);
    const reqs = allReqs(actions);
    const closing = cells.map((c) => norm(c.textContent)).find((t) => CLOSING_RE.test(t)) || '';
    rows.push({
      tenderNo: norm(nitLink.textContent),
      bidId: /\((\d+)\)/.exec(text(at))?.[1] || '',
      nitId: reqs.map((x) => qparam(x.url, 'nitId')).find(Boolean) || '',
      tenderOid: reqs.map((x) => qparam(x.url, 'tenderOID') || qparam(x.url, 'oid') || qparam(x.url, 'nitOid')).find(Boolean) || '',
      dept: text(at - 1),
      title: text(at + 1),
      closingDate: closing,
      links: Object.fromEntries(Object.keys(TABULATIONS).map((t) => [t, tabulationReq(actions, t)])),
    });
  }
  return rows;
}

/** [from, to] (Dates, both included) in windows of at most CLOSED_WINDOW_DAYS days. */
function closingWindows(from, to) {
  const day = 86400000;
  const out = [];
  for (let start = new Date(from.getFullYear(), from.getMonth(), from.getDate()); start <= to; ) {
    const end = new Date(Math.min(start.getTime() + (CLOSED_WINDOW_DAYS - 1) * day, to.getTime()));
    out.push({ from: start, to: end });
    start = new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1);
  }
  return out;
}

/**
 * Read IREPS Closed Tenders for tenders CLOSING between `from` and `to` (Dates, both included), optionally
 * one tender number, across windows and result pages. -> { rows (see parseClosedTenders), pages }
 * The range is sent to IREPS as its own form does, but each row's own Closing Date decides: a row outside
 * the range (or without a readable date) is never returned. The list is newest closing date first, so
 * paging stops after OLD_PAGES_TO_STOP pages that closed before `from`, and a window whose first page
 * repeats the previous window's (IREPS ignoring the dates) ends the scan.
 * After pages were read, a page IREPS fails to give (HTTP error) ends that window and one it does not answer at all
 * ends the scan (2.5), and the page limit with more pages shown is said too (10.1): what was read is kept and
 * `incomplete` says why the rest was not read. The first page failing fails the scan, as before.
 */
export async function scanClosedTenders(run, { from, to, tenderNo = '' }) {
  const form = await loadInboxForm(run, CLOSED_STATUS, 'Tenders');
  const sample = form.defaults.get('startDate') || form.defaults.get('endDate') || '';
  const fromDay = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const toDay = new Date(to.getFullYear(), to.getMonth(), to.getDate());
  const rows = [];
  const seen = new Set();
  let pages = 0;
  let outside = 0;
  let undated = 0;
  let prevFirstSig = '';
  let datesIgnored = false;
  let unanswered = false;
  let incomplete = '';
  for (const win of closingWindows(from, to)) {
    if (datesIgnored || unanswered) break;
    let prevSig = '';
    let oldPages = 0;
    for (let pageNo = 1; pageNo <= MAX_LIST_PAGES; pageNo++) {
      const p = new URLSearchParams(form.defaults);
      Object.entries({ menuLink: 'Tenders', status: CLOSED_STATUS, listType: CLOSED_STATUS, tenderNo, startDate: fmtDate(win.from, sample), endDate: fmtDate(win.to, sample), pageNo: String(pageNo) })
        .forEach(([k, v]) => p.set(k, v));
      const where = `Closed Tenders ${fmtDate(win.from)}..${fmtDate(win.to)} page ${pageNo}`;
      let res;
      try {
        res = await irepsFetch(run.base, form.action, { method: 'POST', form: p, relativeTo: form.pageUrl || undefined });
      } catch (e) {
        if (!pages || !IREPS_DOWN_CODES.has(e.code)) throw e;
        incomplete = incomplete || listUnanswered(where, e).message;
        unanswered = true;
        break;
      }
      assertSession(res);
      if (res.status !== 200) {
        if (!pages) throw new TenderError('HTTP', `IREPS returned HTTP ${res.status} for the Closed Tenders list.`);
        incomplete = incomplete || listFailed(where, res.status).message;
        break;
      }
      pages++;
      const doc = parseHtml(res.text());
      const found = parseClosedTenders(doc);
      // no rows is "none closed" only on IREPS's own Closed Tenders page (H4): otherwise the scan is incomplete
      if (!found.length && !isVendorInboxPage(doc)) incomplete = incomplete || pageNotRecognised(where, doc).message;
      const sig = found.map((r) => `${r.tenderNo}|${r.bidId}`).join(',');
      if (!found.length || sig === prevSig) break;
      if (pageNo === 1) {
        if (sig === prevFirstSig) { datesIgnored = true; log('Closed', `Same list for ${fmtDate(win.from)}..${fmtDate(win.to)}; IREPS ignores the dates, the other date ranges are skipped`); break; }
        prevFirstSig = sig;
      }
      prevSig = sig;
      const days = [];
      for (const r of found) {
        const k = `${r.tenderNo}|${r.bidId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const d = closingDay(r.closingDate);
        if (!d) { undated++; continue; }
        days.push(d);
        if (d < fromDay || d > toDay) { outside++; continue; }
        rows.push({ ...r, pageUrl: res.url });
      }
      if (!hasMorePages(doc, pageNo)) break;
      // newest first: once whole pages closed before From, the rest of the list closed earlier still
      oldPages = days.length && days.every((d) => d < fromDay) ? oldPages + 1 : 0;
      if (oldPages >= OLD_PAGES_TO_STOP) {
        log('Closed', `Pages ${pageNo - OLD_PAGES_TO_STOP + 1}-${pageNo} all closed before ${fmtDate(fromDay)}; stopping (the list is newest first)`);
        break;
      }
      if (pageNo === MAX_LIST_PAGES) {
        incomplete = incomplete || listCut(`Closed Tenders ${fmtDate(win.from)}..${fmtDate(win.to)}`, MAX_LIST_PAGES).message;
        log('Closed', `Stopped at the ${MAX_LIST_PAGES}-page limit; older pages of Closed Tenders were not read`);
      }
    }
  }
  log('Closed', `${rows.length} closed tender(s) closing ${fmtDate(fromDay)}..${fmtDate(toDay)} over ${pages} page(s), ${rows.filter((r) => r.links.financialTabulation || r.links.commercialTabulation).length} with a tabulation${outside ? `; ${outside} outside the dates skipped` : ''}${undated ? `; ${undated} without a readable closing date skipped` : ''}`);
  if (incomplete) log('Closed', `Closed Tenders not fully read: ${incomplete}`, 'warn');
  return { rows, pages, incomplete };
}

/**
 * This tender's Closed Tenders row (one scan per run, shared by both tabulation steps), or null. A row not found on
 * a list that was not read to its end is an error with the reason, never "not available yet": it may be on the
 * part not read.
 */
function closedTenderRow(run) {
  if (!run.closedRowP) {
    const day = 86400000;
    const closing = closingDay(run.ctx.closingDate || '');
    const now = new Date();
    // around the known closing date, else the page's own last 90 days
    const [from, to] = closing ? [new Date(closing.getTime() - day), new Date(closing.getTime() + day)] : [new Date(now.getTime() - (CLOSED_WINDOW_DAYS - 1) * day), now];
    run.closedRowP = scanClosedTenders(run, { from, to, tenderNo: run.ctx.tenderNo }).then(({ rows, incomplete }) => {
      const want = norm(run.ctx.tenderNo).toLowerCase();
      const row = rows.find((r) => norm(r.tenderNo).toLowerCase() === want) || null;
      if (!row && incomplete) throw new TenderError('LIST', incomplete);
      return row;
    });
  }
  return run.closedRowP;
}

/**
 * The rows of a Search Tender result page (advancedSearch.do, 20 Nov 2026 capture):
 *   Deptt./Rly. Unit | Tender No | Tender Title | Status | Opening Date/Time | Due Date/Time | Due Days | Actions
 * -> [{ tenderNo, nitId, tenderOid, dept, title, status, closingDate, offer, links: { financialTabulation, commercialTabulation } }]
 * Search Tender lists every tender, not only this vendor's: `offer` says the row shows My Offer (this vendor bid).
 * The closing date is "Due Date/Time" ("Opening Date/Time" is when the tender box was opened). A link is the
 * request ({ method, url }), a window.open GET without an accountID, or null when IREPS does not show it (yet).
 */
export function parseSearchTenderRows(doc) {
  const rows = [];
  for (const tr of doc.querySelectorAll('tr')) {
    if (tr.querySelector('tr')) continue;
    const nitLink = [...tr.querySelectorAll('a')].find((a) => /nitPublish\.do/i.test(`${a.getAttribute('onclick') || ''} ${a.getAttribute('href') || ''}`) && norm(a.textContent));
    if (!nitLink) continue;
    const actions = elementActions(tr);
    const reqs = allReqs(actions);
    const info = describeRow(tr);
    const offer = reqs.find((x) => /commTboPdfAction\.do/i.test(pathOf(x.url)) && qparam(x.url, 'pdfType').toLowerCase() === 'offer') || null;
    const links = Object.fromEntries(Object.keys(TABULATIONS).map((t) => [t, tabulationReq(actions, t)]));
    rows.push({
      tenderNo: norm(nitLink.textContent),
      nitId: reqs.map((x) => qparam(x.url, 'nitId')).find(Boolean) || '',
      tenderOid: [offer, ...Object.values(links)].filter(Boolean).map((x) => qparam(x.url, 'tenderOID')).find(Boolean) || '',
      dept: [info.department, info.railwayUnit].filter(Boolean).join('/'),
      // a long title is cut ("......"); the whole one is the title of the image after it
      title: norm(tr.querySelector('.dataText img[title]')?.getAttribute('title')) || info.tenderTitle,
      status: info.tenderStatus,
      closingDate: info.closingDate,
      offer: !!offer,
      links,
    });
  }
  return rows;
}

/** Each day from `from` to `to` (Dates, both included), at local midnight. */
function closingDays(from, to) {
  const last = new Date(to.getFullYear(), to.getMonth(), to.getDate());
  const out = [];
  for (let d = new Date(from.getFullYear(), from.getMonth(), from.getDate()); d <= last; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) out.push(d);
  return out;
}

/**
 * One closing day of Search Tender: the search, then every result page through the links IREPS shows.
 * -> { rows (this vendor's tenders closing that day, + pageUrl), pages, read (different tenders read), problem }
 * The pages after the one being read are asked for ahead, up to SEARCH_PAGES_AT_ONCE requests under way, each
 * through a link IREPS showed on a page read before (it shows ten page links and "next"; a page with no link shown
 * yet waits for one). They are still read in order, so every check below works as with one page at a time.
 * An answer is taken only as the page IREPS marks it (shownResultPage): one marked as another page is asked for again
 * on its own (pageAnswer), and once that gives the right page this run asks for one page at a time.
 * The list of a closing day can change while its pages are read (on that day tenders are extended or withdrawn),
 * so IREPS's count moves a little between pages (23 Nov 2026: 1894, 1893, 1892, 1885 in half an hour):
 *   - it drops by up to a page: a tender left the list before the page being read and the rows after it moved up,
 *     so a row can have slipped onto the page read before. That page is read again, and the day carries on;
 *   - it rises by up to a page: the rows moved down, and a tender read already repeats; it is taken once;
 *   - it changes by more than a page, or a page has no tender closing that day: that is not this day's list (below).
 * IREPS keeps one search per login, so a Search Tender search made in the same IREPS login while the day is read (a
 * user's, in the IREPS tab) would replace the day's own. An answer that is not the day's page (another page, also when
 * asked for again on its own; a page of another closing day; IREPS's count far off; "No Results Found") is never
 * taken: the day is searched again and its pages followed back to the one it stopped at (resumeAt), up to
 * SEARCH_RESUMES times; after that it stops there, and says how much of it was checked and why.
 * The day is read up to the last page IREPS's count gives: a page that repeats the one before it, or shows no link
 * to the next page, does not end it early. When the different tenders read are still fewer than IREPS's count, the
 * day's pages are read again (readPagesAgain), up to SEARCH_READ_AGAIN_PASSES times, until every tender is read or
 * a reading finds no new one; then the shortfall is said.
 * `problem`: why the day was not read in full (a page DocLink does not recognise, an HTTP error, an answer of another
 * closing day or count, an answer that stays another page, fewer tenders read than IREPS's count, a page IREPS did not
 * answer at all); the
 * rows read before it are still returned. `unanswered`: IREPS stopped answering (no answer in time, or not reached)
 * after the first page (2.5); the day's first page not answered is thrown, as before.
 */
async function readClosingDay(run, form, day, { tenderNo = '', label = '' } = {}) {
  const what = `Search Tender ${fmtDate(day)}`;
  const out = { rows: [], pages: 0, read: 0, problem: '', unanswered: false };
  const seen = new Set();
  // for the day's log line: what reading the day took beyond its pages
  const stats = { outside: 0, repeated: 0, otherPage: 0, readings: 0, foundAgain: 0 };
  /** A page's rows: each tender once; this vendor's tenders that close that day are kept. -> how many were new */
  const take = (found, pageUrl) => {
    let fresh = 0;
    for (const r of found) {
      const key = `${r.tenderNo}|${r.nitId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      fresh++;
      const d = closingDay(r.closingDate);
      if (!d || d.getTime() !== day.getTime()) { stats.outside++; continue; }
      if (r.offer || r.links.financialTabulation || r.links.commercialTabulation) out.rows.push({ ...r, pageUrl });
    }
    out.read = seen.size;
    return fresh;
  };
  /** An answer that is not this day's page (the day is searched again: resumeAt); `reason`: how it showed. */
  const lost = (reason) => ({ replaced: true, reason, problem: reason });
  let resumes = 0; // how often the day was searched again (resumeAt)
  const pageLinks = new Map(); // page number -> { url, relativeTo }: the page links IREPS showed on the pages read
  const ahead = new Map(); // page number -> its answer (a promise), asked for before the page is read
  /** Result pages under way at once: one once IREPS mixed up pages asked for together (run.searchOnePageAtATime). */
  const atOnce = () => (run.searchOnePageAtATime ? 1 : SEARCH_PAGES_AT_ONCE);
  /** Ask for result page `n` before it is read, through a link IREPS showed: with no link shown yet, it waits. */
  const askAhead = (n, link = pageLinks.get(n)) => {
    if (ahead.has(n) || !link?.url || n > MAX_SEARCH_PAGES) return;
    const answer = irepsFetch(run.base, link.url, { relativeTo: link.relativeTo });
    answer.catch(() => {}); // the answer of a page after the one the day stops at is not read: no error
    ahead.set(n, answer);
  };
  /** The answer to result page `pageNo`, or null when IREPS did not answer it after a page was read: the day stops there. */
  const answerOf = async (pageNo, request) => {
    try {
      return await request;
    } catch (e) {
      if (!out.pages || !IREPS_DOWN_CODES.has(e.code)) throw e;
      out.problem = out.problem || listUnanswered(`${what} page ${pageNo}`, e).message;
      out.unanswered = true;
      return null;
    }
  };
  /**
   * What an answer to result page `pageNo` holds: { doc, found, shown (IREPS's count, or null), served (the page its
   * links mark as shown, or null), url }; { none } for IREPS's own "No Results Found" answering the search itself
   * (`search`); { problem } for an answer that is not a result page; lost() for one that is not this day's (a page of
   * another closing day, or "No Results Found" for a page of a day that had results).
   */
  const examine = (res, pageNo, { search = false } = {}) => {
    assertSession(res);
    if (res.status !== 200) return { problem: listFailed(`${what} page ${pageNo}`, res.status).message };
    out.pages++;
    const doc = parseHtml(res.text());
    const kind = classifySearchResponse(doc);
    if (kind === 'none' && search) return { none: true };
    if (kind === 'none') return lost(`IREPS answered "No Results Found" for page ${pageNo}`);
    const found = kind === 'results' ? parseSearchTenderRows(doc) : [];
    if (!found.length) return { problem: pageNotRecognised(`${what} page ${pageNo}`, doc).message };
    const dated = found.map((r) => closingDay(r.closingDate)).filter(Boolean);
    if (dated.length && !dated.some((d) => d.getTime() === day.getTime())) return lost(`page ${pageNo} held tenders of another closing date`);
    return { doc, found, shown: searchResultsTotal(doc), served: shownResultPage(doc), url: res.url };
  };
  /**
   * The answer to result page `pageNo` (`request`, a promise of it), examined. An answer IREPS marks as another page
   * is not taken: page `pageNo` is asked for again on its own (no other request of the day under way), through `link`
   * or the wrong answer's own link to it, up to WRONG_PAGE_RETRIES times. When the page asked for on its own is right,
   * asking for pages together is what mixed them up, so the rest of the run asks for one page at a time.
   * -> examine()'s result (lost() when the answer stays another page: IREPS lost the day's search), or null when
   * IREPS did not answer.
   */
  const pageAnswer = async (pageNo, request, link = null, opts = {}) => {
    let res = await answerOf(pageNo, request);
    for (let tries = 0; res; tries++) {
      const page = examine(res, pageNo, opts);
      if (page.problem || page.none || page.served === null || page.served === pageNo) {
        if (tries && page.served === pageNo && !run.searchOnePageAtATime) {
          run.searchOnePageAtATime = true;
          log('Search', `${what}: page ${pageNo} asked for on its own is the right page, so IREPS mixed up the pages asked for together; the rest of this run asks for one page at a time`, 'warn');
        }
        return page;
      }
      stats.otherPage++;
      if (tries >= WRONG_PAGE_RETRIES) return lost(`IREPS sent page ${page.served} each time page ${pageNo} was asked for`);
      log('Search', `${what}: IREPS answered page ${page.served} when page ${pageNo} was asked for; page ${pageNo} is asked for again on its own`, 'warn');
      const again = link || { url: resultPageLink(page.doc, pageNo), relativeTo: page.url };
      await Promise.allSettled(ahead.values());
      res = await answerOf(pageNo, irepsFetch(run.base, again.url, { relativeTo: again.relativeTo }));
    }
    return null;
  };
  /** Read result page `pageNo` again, on its own, through `doc`'s page links: true when its rows were taken. */
  const readAgain = async (doc, pageNo, relativeTo) => {
    const url = resultPageLink(doc, pageNo);
    if (!url) return false;
    await Promise.allSettled(ahead.values());
    let again;
    try {
      again = await irepsFetch(run.base, url, { relativeTo });
    } catch (e) {
      if (!IREPS_DOWN_CODES.has(e.code)) throw e;
      return false; // not answered: the day says the page could not be read again
    }
    const page = examine(again, pageNo);
    if (page.problem || (page.served !== null && page.served !== pageNo)) return false;
    take(page.found, page.url);
    return true;
  };
  const started = Date.now();
  let total = null;
  let perPage = 0;
  let prevSig = '';
  let last = null; // the last result page read ({ doc, url }): its page links lead to the others
  /** The day's last result page by IREPS's count (0 while it is not known). */
  const lastPage = () => (total !== null && perPage ? Math.ceil(total / perPage) : 0);
  let slipped = null; // the page read again in vain after IREPS's count dropped: { page, from, to }
  let readUpTo = 0; // the furthest result page whose tenders were taken
  /**
   * The day's shortfall as the user reads it (TENDER_SEARCH_SHORT): its closing date, how many of IREPS's count were
   * checked and up to which of its pages, then why the rest was not.
   */
  const short = (why) => {
    const n = lastPage();
    const pages = !n || !readUpTo ? '' : readUpTo >= n ? `, all ${n} page(s) read` : `, ${readUpTo === 1 ? 'page 1' : `pages 1-${readUpTo}`} of ${n}`;
    return describeError('TENDER_SEARCH_SHORT', { detail: `closing ${fmtDate(day)}, ${out.read}${total !== null ? ` of ${total}` : ''} checked${pages}; ${why}` }).message;
  };
  /**
   * A day whose answers kept not being its own pages (resumeAt could not get them back): what IREPS answered, and how
   * often the day was searched again. No cause is guessed: the one guessed before ("another search in the same IREPS
   * login") was wrong in every run of 1-4 Dec 2026 (shownResultPage).
   */
  const lostDay = (reason) => short(`${reason}${resumes ? `, also after the day was searched again ${resumes} time${resumes === 1 ? '' : 's'}` : ''}`);
  /**
   * The day's result pages read again from the first, through the page links IREPS showed (only the page number
   * changed for a page it showed no link to): the first time `atOnce()` at a time, the second one page at a time, as
   * a browser asks for them. Each answer is checked as in the first reading; it stops once the day has as many
   * different tenders as IREPS's count, or at an answer that stops the day (out.problem says why).
   */
  const readPagesAgain = async (reading) => {
    const linkTo = (n) => pageLinks.get(n) || { url: resultPageLink(last.doc, n), relativeTo: last.url };
    const width = reading === 1 ? atOnce() : 1;
    log('Search', `${what}: ${out.read} of ${total} tender(s) read over its pages; its ${lastPage()} page(s) are read again${width === 1 ? ', one page at a time' : ''} (${reading} of ${SEARCH_READ_AGAIN_PASSES})`);
    for (let n = 1; n <= lastPage() && out.read < total; n++) {
      for (let m = n; m < n + width && m <= lastPage(); m++) askAhead(m, linkTo(m));
      const asked = ahead.get(n);
      ahead.delete(n);
      if (!asked) {
        out.problem = short(`page ${n} could not be read again, as no page shows a link to it`);
        return;
      }
      const page = await pageAnswer(n, asked, linkTo(n));
      if (!page) return; // IREPS stopped answering: answerOf says so
      if (page.problem) { out.problem = page.replaced ? lostDay(page.reason) : page.problem; return; }
      if (page.shown !== null && page.shown !== total) {
        if (Math.abs(page.shown - total) > perPage) {
          out.problem = lostDay(`IREPS's count changed from ${total} to ${page.shown} at page ${n}`);
          return;
        }
        log('Search', `${what} page ${n}: IREPS's count changed from ${total} to ${page.shown} while its pages were read again`);
        total = page.shown;
      }
      take(page.found, page.url);
      readUpTo = Math.max(readUpTo, n);
      last = { doc: page.doc, url: page.url };
      for (const [k, url] of resultPageLinks(page.doc)) pageLinks.set(k, { url, relativeTo: page.url });
      run.onProgress?.(`Searching IREPS tenders closing on ${fmtDate(day)}${label} again for the ${Math.max(total - out.read, 0)} tender(s) not read: page ${n} of ${lastPage()}...`);
    }
  };
  /** The day's search, sent as the browser sends it (closingDaySearchBody): an answer (a promise of it). */
  const searchDay = () => irepsFetch(run.base, form.action, { method: 'POST', form: closingDaySearchBody(form, day, { tenderNo }), relativeTo: form.pageUrl || undefined });
  /**
   * IREPS's answer for page `pageNo` was not the day's own page (`reason`, see above): the day is searched again,
   * with a fresh Struts token when its form carries one, and its result pages are followed back to page `pageNo`, each
   * through a link the page before shows (page 1 shows pages 1-10 and "next", so page 20 is reached through page 11:
   * three answers, not nineteen). The tenders read already are taken once, and IREPS's count is the new search's.
   * -> page `pageNo`'s answer as pageAnswer gives it (lost() again when it is still not the day's page), { problem }
   * when the day cannot be followed back to it, or null when IREPS stopped answering.
   */
  const resumeAt = async (pageNo, reason) => {
    resumes++;
    await Promise.allSettled(ahead.values());
    ahead.clear();
    pageLinks.clear(); // the links of the search read before
    log('Search', `${what}: ${reason}; the day is searched again and read on from page ${pageNo} (${resumes} of ${SEARCH_RESUMES})`, 'warn');
    run.onProgress?.(`Searching IREPS tenders closing on ${fmtDate(day)}${label} again from page ${pageNo}...`);
    if (form.hasToken) form = await loadForm(run.base); // a form with a Struts token is single use
    let page = await pageAnswer(1, searchDay(), null, { search: true });
    for (let at = 1; page && !page.problem; ) {
      if (page.none) return { problem: short('the day was searched again and IREPS answered "No Results Found"') };
      if (at === 1 && page.shown !== null && page.shown !== total) {
        log('Search', `${what}: IREPS's count is ${page.shown} on the day's new search (${total} before)`);
        total = page.shown;
      }
      if (at === pageNo) return page;
      take(page.found, page.url);
      for (const [n, url] of resultPageLinks(page.doc)) pageLinks.set(n, { url, relativeTo: page.url });
      const hop = Math.max(0, ...[...pageLinks.keys()].filter((n) => n > at && n <= pageNo));
      if (!hop) return { problem: short(`after the day was searched again, no page showed a link back to page ${pageNo}`) };
      const link = pageLinks.get(hop);
      page = await pageAnswer(hop, irepsFetch(run.base, link.url, { relativeTo: link.relativeTo }), link);
      at = hop;
    }
    return page;
  };
  try {
    let page = await pageAnswer(1, searchDay(), null, { search: true });
    let pageNo = 1;
    while (page) {
      // an answer that is not the day's page: the day is searched again and read on from this page
      while (page?.replaced && pageNo > 1 && resumes < SEARCH_RESUMES) page = await resumeAt(pageNo, page.reason);
      if (!page) break; // IREPS stopped answering: answerOf says so
      if (page.replaced) { out.problem = lostDay(page.reason); break; }
      if (page.problem) { out.problem = page.problem; break; }
      if (page.none) break; // IREPS's own "No Results Found": nothing closed that day
      const { doc, found, shown, served } = page;
      const sig = found.map((r) => `${r.tenderNo}|${r.nitId}`).join(',');
      // the same page again, and its links do not say which page it is: the count check below says what was not read
      if (served === null && sig === prevSig) break;
      if (pageNo === 1) [total, perPage] = [shown, found.length];
      else if (shown !== null && total !== null && shown !== total) {
        if (Math.abs(shown - total) > perPage) {
          // a count this far off is not this day's list (not taken): the day is searched again above, or it stops there
          page = lost(`IREPS's count changed from ${total} to ${shown} at page ${pageNo}`);
          continue;
        }
        log('Search', `${what} page ${pageNo}: IREPS's count changed from ${total} to ${shown} while its pages were read${shown < total ? `; page ${pageNo - 1} is read again` : ''}`);
        if (shown < total && !(await readAgain(doc, pageNo - 1, page.url))) {
          // carry on with the day, but a tender that slipped onto the page before may not have been read
          slipped = slipped || { page: pageNo - 1, from: total, to: shown };
        }
        total = shown;
      }
      prevSig = sig;
      stats.repeated += found.length - take(found, page.url);
      readUpTo = Math.max(readUpTo, pageNo);
      last = { doc, url: page.url };
      for (const [n, url] of resultPageLinks(doc)) pageLinks.set(n, { url, relativeTo: page.url });
      run.onProgress?.(`Searching IREPS tenders closing on ${fmtDate(day)}${label}: page ${pageNo}${lastPage() ? ` of ${lastPage()}` : ''}...`);
      let next = nextResultPage(doc, pageNo);
      if (!next && pageNo < lastPage() && resultPageLinks(doc).size) {
        // IREPS's count gives more pages than this page links to: the next one through this page's own links with only
        // the page number changed (as a page is read again), never "the day ends here". (A page with no page links at
        // all ends the day: the count check below says what was not read.)
        next = resultPageLink(doc, pageNo + 1);
        log('Search', `${what}: page ${pageNo} shows no link to page ${pageNo + 1}, but IREPS's count gives ${lastPage()} pages; page ${pageNo + 1} is asked for through the page's other links`, 'warn');
      }
      if (!next) break;
      if (pageNo >= MAX_SEARCH_PAGES) { log('Search', `${what}: stopped at the ${MAX_SEARCH_PAGES}-page limit`, 'warn'); break; }
      // the next page through the link this page shows (unless it was asked for already), and the pages after it
      // whose links IREPS has shown, up to atOnce() under way
      const link = { url: next, relativeTo: page.url };
      askAhead(pageNo + 1, link);
      for (let n = pageNo + 2; n <= pageNo + atOnce(); n++) askAhead(n);
      const asked = ahead.get(pageNo + 1);
      ahead.delete(pageNo + 1);
      page = await pageAnswer(pageNo + 1, asked, link);
      pageNo++;
    }
    // fewer different tenders than IREPS's count after its last page: its pages are read again for the others (an
    // answer of one page shows no page links to read it again by)
    for (let reading = 1; reading <= SEARCH_READ_AGAIN_PASSES && !out.problem && !slipped && last && pageLinks.size && total !== null && out.read < total; reading++) {
      await Promise.allSettled(ahead.values());
      ahead.clear();
      const before = out.read;
      await readPagesAgain(reading);
      stats.readings = reading;
      stats.foundAgain += out.read - before;
      if (out.read === before) break; // a reading that finds no new tender: another one would not either
    }
  } finally {
    // a page asked for after the one the day stopped at is waited for, its answer unread: the IREPS form lock is
    // released only when none of this day's requests is still under way
    await Promise.allSettled(ahead.values());
  }
  if (!out.problem && slipped) {
    out.problem = short(`a tender may have moved onto page ${slipped.page}, which could not be read again after IREPS's count changed from ${slipped.from} to ${slipped.to}`);
  }
  if (!out.problem && total !== null && out.read < total) {
    out.problem = short(readUpTo && readUpTo < lastPage()
      ? `IREPS showed no link to page ${readUpTo + 1}`
      : `its pages showed fewer different tenders than IREPS's count${stats.readings ? `, also when read again (${stats.readings + 1} readings)` : ''}`);
  }
  const notes = [
    stats.outside && `${stats.outside} with another closing date skipped`,
    stats.repeated && `${stats.repeated} repeated from an earlier page`,
    stats.otherPage && `${stats.otherPage} answer(s) were another page than the one asked for`,
    stats.readings && `pages read again ${stats.readings} time(s), ${stats.foundAgain} more tender(s) found`,
    resumes && `searched again ${resumes} time(s) to read on from the page it stopped at`,
  ].filter(Boolean);
  log('Search', `${what}: ${out.read}${total !== null ? ` of ${total}` : ''} tender(s) over ${out.pages} page(s) in ${Math.round((Date.now() - started) / 1000)} s, ${out.rows.length} of this vendor${notes.length ? `; ${notes.join('; ')}` : ''}`);
  return out;
}

/**
 * IREPS Search Tender for the tenders CLOSING between `from` and `to` (Dates, both included), optionally of one
 * tender number: one search per closing day, as the browser searches in the 20 Nov 2026 capture
 * (closingDaySearchBody), each day read to its last result page. Search Tender lists every tender, so only those
 * this vendor bid on (My Offer, or a tabulation link) are returned, and each row's own Due Date/Time decides.
 * IREPS keeps the search in the session and the page links depend on it, so each day's search and pages run
 * under the IREPS form lock, released between days for DocLink's other searches.
 * -> { rows (see parseSearchTenderRows, + pageUrl), pages, searched (rows read), incomplete }
 * `incomplete`: a day not read to its end (H4); what was read is still returned. When IREPS stops answering (no
 * answer in time, not reached, or the form does not open) after pages were read, the scan stops there, keeps what
 * it read and says which days were not searched (2.5); before anything was read, it fails as before.
 */
export async function scanTenderSearch(run, { from, to, tenderNo = '' }) {
  const days = closingDays(from, to);
  const rows = [];
  const problems = [];
  let form = null;
  let pages = 0;
  let searched = 0;
  let stopped = '';
  const notSearched = (first, why) => describeError('TENDER_LIST_FAILED', { detail: `Search Tender ${fmtDate(first)}..${fmtDate(days[days.length - 1])}: not searched, ${why}` }).message;
  for (const [i, day] of days.entries()) {
    const label = days.length > 1 ? ` (day ${i + 1} of ${days.length})` : '';
    let got;
    try {
      got = await withIrepsFormLock(async () => {
        if (!form || form.hasToken) form = await loadForm(run.base); // a form with a Struts token is single use
        return readClosingDay(run, form, day, { tenderNo, label });
      });
    } catch (e) {
      if (!pages || !(IREPS_DOWN_CODES.has(e.code) || e.code === 'SEARCH_FORM')) throw e;
      stopped = notSearched(day, e.code === 'SEARCH_FORM' ? 'the Search Tender form did not open' : e.code === 'TIMEOUT' ? 'IREPS did not answer in time' : 'IREPS could not be reached');
      break;
    }
    pages += got.pages;
    searched += got.read;
    rows.push(...got.rows);
    if (got.problem) problems.push(got.problem);
    if (got.unanswered && i < days.length - 1) {
      stopped = notSearched(days[i + 1], 'as IREPS stopped answering');
      break;
    }
  }
  const incomplete = [problems.length ? `${problems[0]}${problems.length > 1 ? ` (${problems.length - 1} more day(s) not read to the end)` : ''}` : '', stopped].filter(Boolean).join(' ');
  log('Search', `${rows.length} tender(s) of this vendor closing ${fmtDate(from)}..${fmtDate(to)} in ${searched} result row(s) over ${pages} page(s), ${rows.filter((r) => r.links.financialTabulation || r.links.commercialTabulation).length} with a tabulation`);
  if (incomplete) log('Search', `Search Tender not fully read: ${incomplete}`, 'warn');
  return { rows, pages, searched, incomplete };
}

/**
 * One tender of this vendor on IREPS Search Tender: the search of its closing day `day` with its Tender Number
 * (closingDaySearchBody, the panel's optional Tender Number), read as any closing day is (readClosingDay). How a
 * tender whose tabulation IREPS did not show yet is checked again once its closing day is no longer in the dates
 * a run searches (tender-jobs.js, the tabulations waiting list). The search and its answer run under the IREPS form
 * lock (the caller must not hold it). `forms` keeps the form for the next tender (a form with a Struts token is
 * opened again for each search).
 * -> { rows (this vendor's rows closing that day with exactly this number, + pageUrl), problem (the answer was not
 * read in full, as readClosingDay says) }. Like the first day of scanTenderSearch, it throws when IREPS does not
 * answer the search, the session is gone or the form does not open.
 */
export async function searchTenderOnClosingDay(run, tenderNo, day, forms = {}) {
  const got = await withIrepsFormLock(async () => {
    if (!forms.form || forms.form.hasToken) forms.form = await loadForm(run.base);
    return readClosingDay(run, forms.form, day, { tenderNo });
  });
  return { rows: got.rows.filter((r) => tenderEquals(r.tenderNo, tenderNo)), problem: got.problem };
}

/** Download one tabulation from its request (a tender row or a Closed Tenders row): one category result. */
export function downloadTabulation(run, pdfType, rq, { relativeTo = '' } = {}) {
  const t = TABULATIONS[pdfType];
  const r = newCategory(t.category);
  const { ctx } = run;
  const oid = qparam(rq.url, 'tenderOID');
  setId(run, 'tenderOID', oid, 'row_action');
  ctx.discoveredActions[t.key] = [{ method: rq.method, path: pathOf(rq.url) }];
  const acct = qparam(rq.url, 'accountID');
  // IREPS may take a while to build the tabulation PDF: wait for it as for the Negotiation page
  const wait = { what: `${t.label} PDF`, onWait: (msg) => run.onProgress?.(msg) };
  const item = { id: oid || ctx.tenderNo, req: { ...toRequest(rq.url, rq.method), relativeTo: relativeTo || ctx.searchUrl, wait } };
  if (acct && acct !== run.account.irepsAccountId) {
    item.skip = { code: 'ACCOUNT_MISMATCH', message: `Account mismatch: this ${t.label} belongs to account ${acct} but the active account is ${run.account.irepsAccountId}.` };
  }
  // the tabulation is a PDF: one behind a viewer page is followed (trusted), a web page alone is a failure,
  // never printed as if it were the tabulation; every response is logged under "Tabulation"
  return downloadItems(run, r, [item], (it) => ({
    req: it.req, subdir: 'Tabulation', id: it.id, meta: { title: t.label }, trusted: pdfType, logAs: 'Tabulation',
    fileName: (ext) => `${t.file}_${safeSegment(ctx.tenderNo)}${ext}`,
  }));
}

async function tabulation(run, pdfType) {
  const t = TABULATIONS[pdfType];
  let rq = tabulationReq(run.ctx.row.actions, pdfType);
  let relativeTo = '';
  if (!rq) {
    const row = await closedTenderRow(run);
    rq = row?.links[pdfType] || null;
    relativeTo = row?.pageUrl || '';
  }
  log('Tabulation', `${t.label}: ${rq ? 'found' : 'not shown'}`);
  if (!rq) {
    const r = newCategory(t.category);
    r.note = `IREPS shows no ${t.label} for this tender yet (it appears under Closed Tenders once the bids are opened).`;
    return finalize(r);
  }
  return downloadTabulation(run, pdfType, rq, { relativeTo });
}
const financialTabulation = (run) => tabulation(run, 'financialTabulation');
const commercialTabulation = (run) => tabulation(run, 'commercialTabulation');

// ---------------------------------------------------------------- Post Tenders (inbox) lists

function hasMorePages(doc, pageNo) {
  for (const el of doc.querySelectorAll('a,input[type=button],input[type=submit],button,[onclick]')) {
    const t = norm(el.textContent || el.getAttribute('value') || '');
    const oc = el.getAttribute('onclick') || '';
    if (/^(next|>|>>|›|»)$/i.test(t) || /nextpage|gotopage|pageno/i.test(oc)) return true;
    if (t === String(pageNo + 1)) return true;
  }
  return false;
}

/**
 * Negotiation and Counter Offer pages are often very slow to open on IREPS. Their requests get up to
 * fetchSettings.waitMs (3 minutes) instead of the usual 45 seconds, retrying while IREPS cannot be reached.
 */
const WAIT_FOR_PAGE = new Set(['MyNegotiation', 'MyCounterOffer']);
function pageWait(run, status) {
  if (!WAIT_FOR_PAGE.has(status)) return null;
  return { what: `${LETTER_KINDS[status].page} page`, onWait: (msg) => run.onProgress?.(msg) };
}

async function loadInboxForm(run, status, menuLink = 'PostTenders') {
  // Post Tenders lists open on menuLink + status; the Tenders lists (Closed Tenders) also name their listType
  const first = menuLink === 'PostTenders' ? { menuLink, status } : { menuLink, status, listType: status };
  for (const method of ['POST', 'GET']) {
    const g = await irepsFetch(run.base, INBOX_PATH, { method, form: first, wait: pageWait(run, status) });
    assertSession(g);
    if (g.status !== 200) continue;
    const gdoc = parseHtml(g.text());
    const f = findForm(gdoc, (x) => x.querySelector('[name=tenderNo]'));
    if (f) return { defaults: formParams(f), action: f.getAttribute('action') || INBOX_PATH, scripts: inlineScripts(gdoc), pageUrl: g.url };
  }
  // the list pages are still asked for, as before; a page of them DocLink cannot read is reported there (H4)
  log('Inbox', `${status}: the list's search form did not open; asking for the list without it`, 'warn');
  return { defaults: new URLSearchParams(), action: INBOX_PATH, scripts: '', pageUrl: '' };
}

function inboxWindows(defaults, today = new Date()) {
  const sample = defaults.get('startDate') || defaults.get('endDate') || '';
  const wins = [];
  if (defaults.get('startDate') && defaults.get('endDate')) wins.push({ startDate: defaults.get('startDate'), endDate: defaults.get('endDate') });
  for (let i = 0; wins.length < INBOX_WINDOWS; i++) {
    const end = new Date(today.getTime() - i * INBOX_WINDOW_DAYS * 86400000);
    const start = new Date(end.getTime() - INBOX_WINDOW_DAYS * 86400000);
    const w = { startDate: fmtDate(start, sample), endDate: fmtDate(end, sample) };
    if (!wins.some((x) => x.startDate === w.startDate && x.endDate === w.endDate)) wins.push(w);
  }
  return wins;
}

/** All rows for the exact tender in a Post Tenders list, across date windows and result pages. */
function inbox(run, status) {
  // cached as a promise so parallel steps share one scan of the same list
  if (!run.inboxCache.has(status)) {
    run.inboxCache.set(status, scanInboxRows(run, status).catch((e) => { run.inboxCache.delete(status); throw e; }));
  }
  return run.inboxCache.get(status);
}

async function scanInboxRows(run, status) {
  const entry = { status, rows: [], scripts: '', windows: 0, pages: 0 };
  const form = await loadInboxForm(run, status);
  entry.scripts = form.scripts;
  const seenRows = new Set();
  const visited = new Set();
  let prevFirstSig = '';
  let datesIgnored = false;
  let unanswered = false;

  for (const win of inboxWindows(form.defaults)) {
    if (datesIgnored || unanswered) break;
    entry.windows++;
    let prevSig = '';
    for (let pageNo = 1; pageNo <= MAX_INBOX_PAGES; pageNo++) {
      const p = new URLSearchParams(form.defaults);
      p.set('menuLink', 'PostTenders');
      p.set('status', status);
      p.set('tenderNo', run.ctx.tenderNo);
      p.set('startDate', win.startDate);
      p.set('endDate', win.endDate);
      if (!p.get('raStatus')) p.set('raStatus', '-1');
      p.set('pageNo', String(pageNo));
      p.set('listType', status);
      const pageKey = `${win.startDate}|${win.endDate}|${pageNo}`;
      if (visited.has(pageKey)) break;
      visited.add(pageKey);

      const where = `the ${LETTER_KINDS[status].page} list ${win.startDate}..${win.endDate} page ${pageNo}`;
      let res;
      try {
        res = await irepsFetch(run.base, form.action, { method: 'POST', form: p, relativeTo: form.pageUrl || undefined, wait: pageWait(run, status) });
      } catch (e) {
        // after pages were read, a page IREPS does not answer at all ends the scan: the letters read are kept (2.5)
        if (!entry.pages || !IREPS_DOWN_CODES.has(e.code)) throw e;
        entry.incomplete ||= listUnanswered(where, e).message;
        unanswered = true;
        break;
      }
      assertSession(res);
      // a page IREPS fails to give ends this range's pages as before, and is reported (H4): letters on it are missed
      if (res.status !== 200) { entry.incomplete ||= listFailed(where, res.status).message; break; }
      entry.pages++;
      const doc = parseHtml(res.text());
      entry.scripts += '\n' + inlineScripts(doc);
      const leaf = [...doc.querySelectorAll('tr')].filter((tr) => !tr.querySelector('tr') && tr.querySelector('a,[onclick]'));
      // "no rows" is the list's own answer only on IREPS's list page itself
      if (!leaf.length && !isVendorInboxPage(doc)) { entry.incomplete ||= pageNotRecognised(where, doc).message; break; }
      const sig = leaf.map((t) => norm(t.outerHTML)).join('\n'); // markup, so rows that differ only in link params still differ
      if (!leaf.length || sig === prevSig) break;
      if (pageNo === 1) {
        // the same first page for another date range: IREPS ignores the dates, the other ranges would repeat it
        if (sig === prevFirstSig) { datesIgnored = true; log('Inbox', `${status}: same list for ${win.startDate}..${win.endDate}; the other date ranges are skipped`); break; }
        prevFirstSig = sig;
      }
      prevSig = sig;
      let hits = findTenderRows(doc, run.ctx.tenderNo);
      if (!hits.length) hits = findTenderRowsLoose(doc, run.ctx.tenderNo);
      const unitCol = listColumn(doc, UNIT_HEADER_RE); // -1 on a page without that header: the row's railway is then ''
      for (const tr of hits) {
        const actions = elementActions(tr);
        const k = actions.map((a) => a.urls.join(',') + a.onclick).join('|');
        if (seenRows.has(k)) continue;
        seenRows.add(k);
        const railway = unitCol >= 0 ? railwayOf(rowCells(tr)[unitCol]?.textContent) : '';
        entry.rows.push({ actions, html: tr.outerHTML, text: norm(tr.textContent), railway });
      }
      if (!hasMorePages(doc, pageNo)) break;
      if (pageNo === MAX_INBOX_PAGES) entry.incomplete ||= listCut(`the ${LETTER_KINDS[status].page} list ${win.startDate}..${win.endDate}`, MAX_INBOX_PAGES).message;
    }
  }
  // railways reuse tender numbers: only this tender's railway's letters (6.2), and the ids only from them
  entry.rows = ownRailwayRows(run, entry.rows, `the ${LETTER_KINDS[status].page} list`);
  for (const row of entry.rows) for (const a of row.actions) for (const u of a.urls) noteIds(run, u, 'inbox');
  log('Inbox', `${status}: ${entry.rows.length} matching row(s) over ${entry.windows} date window(s), ${entry.pages} page(s)${entry.incomplete ? `; not read to the end: ${entry.incomplete}` : ''}`);
  return entry;
}

/**
 * Of a tender's rows in an IREPS list ({ railway: railwayOf its "Dept/Rly. Unit", '' when the list has no such
 * column }), the ones of the tender's own railway (6.2): railways reuse tender numbers (10263703 is a N F RLY and an
 * EAST CENTRAL RLY tender). Only when the rows name more than one railway and one of them is the run's
 * (ctx.railwayUnit) are the others left out; with one railway, no unit column or no row of the run's railway, every
 * row is kept as before (a row without a railway is always kept).
 */
function ownRailwayRows(run, rows, what) {
  const want = railwayOf(run.ctx.railwayUnit);
  const railways = new Set(rows.map((r) => r.railway).filter(Boolean));
  if (!want || railways.size < 2 || !railways.has(want)) return rows;
  const kept = rows.filter((r) => !r.railway || r.railway === want);
  log('Tender', `${what}: tender ${run.ctx.tenderNo} is listed for ${railways.size} railways; only the ${want} row(s) are taken (${rows.length - kept.length} left out)`);
  return kept;
}

/** Published-letter requests (method taken from how the page issues them). */
function letterItems(entry, pathRe, idParam, accept = () => true) {
  const items = [];
  for (const row of entry.rows) {
    for (const rq of allReqs(row.actions)) {
      if (!pathRe.test(pathOf(rq.url)) || !accept(rq)) continue;
      items.push({ id: qparam(rq.url, idParam) || `${items.length + 1}`, rq, url: rq.url, text: row.text, date: LETTER_STAMP_RE.exec(row.text)?.[1] || '' });
    }
  }
  return items;
}

/** How each Post Tenders list exposes its published-letter action. */
export const LETTER_SPECS = {
  MyNegotiation: { key: 'negotiation', re: /publishIndiNegotiationLetter\.do/i, idParam: 'negoLetterId', accept: (x) => /ViewPublishedLetter/i.test(qparam(x.url, 'opValue')) },
  MyCounterOffer: { key: 'counterOffer', re: /publishCounterOfferLetter\.do/i, idParam: 'letterId', accept: (x) => /ViewPublishedLetter/i.test(qparam(x.url, 'Action')) },
  MyAdvanceAcceptanceLetter: { key: 'loa', re: /publishLOALetter\.do/i, idParam: 'letterId', accept: (x) => /ViewPublishedLetter/i.test(qparam(x.url, 'Action')) },
};

/** "10/09/2026 17:40 (224222)" - the letter's published date/time and id, as shown in the Post Tenders rows. */
const LETTER_STAMP_RE = /(\d{2}\/\d{2}\/\d{4})\s+\d{1,2}:\d{2}\s*\((\d+)\)/;

/** The header of the Post Tenders lists' first column: "DAHOD / WESTERN RLY" (department / railway). */
const UNIT_HEADER_RE = /^Dept\/Rly\.?\s*Unit$/i;
/** The same column in the Tender Related Correspondence list, headed "Dept/Rly" (captured list, pending-list.html). */
const RLY_HEADER_RE = /^Dept\/Rly\.?(?:\s*Unit)?$/i;

const rowCells = (tr) => [...tr.children].filter((c) => /^t[dh]$/i.test(c.tagName));

/** The column whose header cell reads `re`, counted in its row's own cells; -1 when the page has no such header. */
export function listColumn(doc, re) {
  for (const tr of doc.querySelectorAll('tr')) {
    if (tr.querySelector('tr')) continue;
    const at = rowCells(tr).findIndex((c) => re.test(norm(c.textContent)));
    if (at >= 0) return at;
  }
  return -1;
}

const stampDay = (s) => { const [d, m, y] = s.split('/').map(Number); return new Date(y, m - 1, d); };

/**
 * Read a Post Tenders list with the tender number left blank. IREPS ignores startDate/endDate on these
 * lists (its own page hides the date range for them): every request returns the whole list, newest
 * Letter Date first (Negotiation: live bids first, then lapsed ones newest first). So the list is read
 * once, with the form's own dates, and each row's own Letter Date is what the date-based jobs use.
 *   stopBefore  the earliest wanted Letter Date: paging stops after OLD_PAGES_TO_STOP pages in a row
 *               whose letters are all older (every later page is older still)
 *   windows     [fromDays,toDays] relative to today, for a caller that wants several; a window whose
 *               first page repeats the previous window's is skipped with the rest (dates ignored)
 *   -> { entries: [{ tenderNo, id, date, unit, rq, url }], scripts, unparsed, incomplete }
 *   unit: the row's "Dept/Rly. Unit" ("DAHOD / WESTERN RLY"), '' when the page has no such column
 *   unparsed: rows with a letter but no readable date / tender; incomplete: why the list was not read to its
 *   end (a page IREPS failed to give, or one with no rows that is not the list): the letters read are kept (H4).
 *   So is a later page IREPS does not answer at all, which ends the scan (2.5), and the page limit while IREPS
 *   shows more pages (10.1); the first page not answered fails the scan, as before.
 */
export async function scanPostTenderList(run, status, { windows = null, stopBefore = null } = {}) {
  const spec = LETTER_SPECS[status];
  const form = await loadInboxForm(run, status);
  const sample = form.defaults.get('startDate') || '';
  const day = 86400000;
  const now = Date.now();
  const asWin = ([a, b]) => ({ startDate: fmtDate(new Date(now + a * day), sample), endDate: fmtDate(new Date(now + b * day), sample) });
  const wins = windows ? windows.map(asWin)
    : form.defaults.get('startDate') && form.defaults.get('endDate') ? [{ startDate: form.defaults.get('startDate'), endDate: form.defaults.get('endDate') }]
      : [asWin([-90, 0])];
  const from = stopBefore ? fmtDate(stopBefore) : '';
  const entries = [];
  const seen = new Set();
  let unparsed = 0;
  let incomplete = ''; // why the list was not read to its end (an HTTP error, a page that is not the list)
  let scripts = form.scripts;
  let prevFirstSig = '';
  let pagesRead = 0;
  let unanswered = false;
  for (const win of wins) {
    if (unanswered) break;
    let prevSig = '';
    let oldPages = 0;
    let stopped = false;
    for (let pageNo = 1; pageNo <= MAX_LIST_PAGES; pageNo++) {
      const p = new URLSearchParams(form.defaults);
      Object.entries({ menuLink: 'PostTenders', status, tenderNo: '', startDate: win.startDate, endDate: win.endDate, pageNo: String(pageNo), listType: status }).forEach(([k, v]) => p.set(k, v));
      if (!p.get('raStatus')) p.set('raStatus', '-1');
      const where = `the ${LETTER_KINDS[status].page} list page ${pageNo}`;
      let res;
      try {
        res = await irepsFetch(run.base, form.action, { method: 'POST', form: p, wait: pageWait(run, status) });
      } catch (e) {
        if (!pagesRead || !IREPS_DOWN_CODES.has(e.code)) throw e;
        incomplete ||= listUnanswered(where, e).message;
        unanswered = true;
        break;
      }
      assertSession(res);
      // a page IREPS fails to give ends the list as before, and is reported (H4): letters on it are missed
      if (res.status !== 200) { incomplete ||= listFailed(where, res.status).message; break; }
      pagesRead++;
      const doc = parseHtml(res.text());
      scripts += '\n' + inlineScripts(doc);
      const leaf = [...doc.querySelectorAll('tr')].filter((tr) => !tr.querySelector('tr') && tr.querySelector('a,[onclick]'));
      log('Inbox', `${status} ${win.startDate}..${win.endDate} page ${pageNo}: ${leaf.length} row(s), title "${norm(doc.title)}"${leaf.length ? '' : `, text "${norm(doc.body?.textContent).slice(0, 100)}"`}`);
      // "no rows" is the list's own answer only on IREPS's list page itself
      if (!leaf.length && !isVendorInboxPage(doc)) { incomplete ||= pageNotRecognised(where, doc).message; break; }
      const sig = leaf.map((t) => norm(t.outerHTML)).join('\n');
      if (!leaf.length || sig === prevSig) break;
      if (pageNo === 1) {
        if (sig === prevFirstSig) { log('Inbox', `${status}: IREPS returned the same list for ${win.startDate}..${win.endDate}; its dates are ignored, the other ranges are skipped`); stopped = true; break; }
        prevFirstSig = sig;
      }
      prevSig = sig;
      const pageDays = [];
      const unitCol = listColumn(doc, UNIT_HEADER_RE); // -1 on a page without that header: the unit is then ''
      for (const tr of leaf) {
        const letters = allReqs(elementActions(tr)).filter((x) => spec.re.test(pathOf(x.url)) && spec.accept(x));
        if (!letters.length) continue;
        const tenderNo = norm(tr.querySelector('a[title*="NIT" i]')?.textContent) || norm(tr.querySelector('a')?.textContent);
        const stamp = LETTER_STAMP_RE.exec(norm(tr.textContent));
        if (!tenderNo || !stamp) { unparsed++; continue; }
        pageDays.push(stampDay(stamp[1]));
        const unit = unitCol >= 0 ? norm(rowCells(tr)[unitCol]?.textContent) : '';
        for (const rq of letters) {
          const id = qparam(rq.url, spec.idParam) || stamp[2];
          if (seen.has(`${tenderNo}|${id}`)) continue;
          seen.add(`${tenderNo}|${id}`);
          entries.push({ tenderNo, id, date: stamp[1], unit, rq, url: rq.url });
        }
      }
      if (!hasMorePages(doc, pageNo)) break;
      // newest first: once whole pages are older than the From date, the rest of the list is older still
      oldPages = stopBefore && pageDays.length && pageDays.every((d) => d < stopBefore) ? oldPages + 1 : 0;
      if (oldPages >= OLD_PAGES_TO_STOP) {
        log('Inbox', `${status}: pages ${pageNo - OLD_PAGES_TO_STOP + 1}-${pageNo} are all older than ${from}; stopping (the list is newest first)`);
        break;
      }
      if (pageNo === MAX_LIST_PAGES) {
        incomplete ||= listCut(`the ${LETTER_KINDS[status].page} list`, MAX_LIST_PAGES).message;
        log('Inbox', `${status}: stopped at the ${MAX_LIST_PAGES}-page limit; older pages of the list were not read`);
      }
    }
    if (stopped) break;
  }
  log('Inbox', `${status}: ${entries.length} letter(s) listed${unparsed ? `, ${unparsed} row(s) without a readable date/tender` : ''}${incomplete ? `; not read to the end: ${incomplete}` : ''}`);
  return { entries, scripts, unparsed, incomplete };
}

// ---------------------------------------------------------------- E/F/G. Negotiation, Counter offer, LOA letters

function bidderMismatch(run, url) {
  const bidder = qparam(url, 'bidderAccId');
  if (bidder && bidder !== run.account.irepsAccountId) {
    return { code: 'ACCOUNT_MISMATCH', message: `Account mismatch: this letter is for bidder account ${bidder} but the active account is ${run.account.irepsAccountId}.` };
  }
  return null;
}

export const LETTER_KINDS = {
  MyNegotiation: { category: 'NEGOTIATION', tag: 'Negotiation', subdir: 'Negotiation', file: 'Negotiation', page: 'Negotiation' },
  MyCounterOffer: { category: 'COUNTER_OFFER', tag: 'CounterOffer', subdir: 'Counter_Offers', file: 'Counter_Offer', page: 'Counter Offer' },
  MyAdvanceAcceptanceLetter: { category: 'LOA', tag: 'LOA', subdir: 'Advance_Acceptance_LOA', file: 'LOA', page: 'Advance Acceptance Letter' },
};

/**
 * How IREPS's own "View LOA Letter" link opens an LOA (loaLetterViewActivity in the LOA list page's script): it
 * POSTs the "LOA viewed" update (getAjaxData, with ajaxMode and docType), and only when IREPS answers "OK" opens
 * '<prefix>' + url. -> { prefix, path, ajaxMode, docType, ok } read from that live script, or { problem } when
 * any part of it cannot be read. Nothing is filled in from defaults (H6): this update is a write to IREPS, so
 * DocLink sends it only exactly as the page itself would (and the request guard lets only that one through,
 * tender-core.js LOA_VIEWED_UPDATE).
 */
export function readLoaViewScript(scripts = '') {
  const at = scripts.search(/function\s+loaLetterViewActivity\s*\(/i);
  if (at < 0) return { problem: 'the LOA list page has no loaLetterViewActivity script' };
  const fn = scripts.slice(at, at + 2500);
  const path = /getAjaxData\s*=\s*['"]([^'"]+)['"]/.exec(fn)?.[1] || '';
  const ajaxMode = /ajaxMode\s*:\s*["']([^"']+)["']/.exec(fn)?.[1] || '';
  const docType = /docType\s*=\s*["'](\d+)["']/.exec(fn)?.[1] || '';
  const ok = /result\s*==\s*["']([^"']+)["']/.exec(fn)?.[1] || '';
  // the letter opens at '<prefix>' + url, or at url itself
  const opened = /postRequestNewWindow\s*\(\s*['"](\/[\w/]+)['"]\s*\+\s*url\b/.exec(fn);
  const prefix = opened ? opened[1] : /postRequestNewWindow\s*\(\s*url\b/.test(fn) ? '' : null;
  const missing = [!path && 'the update address (getAjaxData)', !ajaxMode && 'its ajaxMode', !docType && 'its docType', !ok && 'the answer it waits for',
    prefix === null && 'how it opens the letter'].filter(Boolean);
  if (missing.length) return { problem: `loaLetterViewActivity does not show ${missing.join(', ')}` };
  return { prefix, path, ajaxMode, docType, ok };
}

/**
 * Download published letters of one Post Tenders list, given the items found in that list
 * (items: { id, rq:{method,url,args}, url, date?, unit? }). `scripts` is the list page's inline JS (for the LOA helper).
 * `unit` (the row's "Dept/Rly. Unit") and `date` (its Letter Date) give an LOA its ECM LOA number and date.
 *   Negotiation: View Negotiation Letters only ("Nego Bid Process" is never requested)
 *   Counter offer: the published letter only, printed; coResponse.do (the response page) and any document attached
 *     to the letter are never requested
 *   LOA: mirrors loaLetterViewActivity - the "LOA viewed" update is POSTed as the page's script does (H6, the one
 *     write DocLink sends: it marks the letter as viewed in IREPS), and the letter is requested only after IREPS
 *     answers "OK". When that script, or the letter id the link passes it, cannot be read, the LOA fails and
 *     nothing is sent.
 */
export async function downloadLetterItems(run, status, items, scripts = '') {
  const kind = LETTER_KINDS[status];
  const r = newCategory(kind.category);
  const { ctx } = run;
  log(kind.tag, `Found ${items.length} matching letters`);

  const isLoa = status === 'MyAdvanceAcceptanceLetter';
  const loaView = isLoa ? readLoaViewScript(scripts) : null;
  const loaFailure = (detail) => ({ code: 'LOA_SCRIPT', message: describeError('TENDER_LOA_SCRIPT_UNREADABLE', { detail }).message });
  if (loaView?.problem) log('LOA', `Not sending the "LOA viewed" update: ${loaView.problem}`, 'warn');
  const prefix = loaView && !loaView.problem ? loaView.prefix : '';
  for (const it of items) noteIds(run, it.url, 'inbox'); // nitOId etc. straight from the live letter action
  ctx.discoveredActions[LETTER_SPECS[status].key] = items.map((i) => ({ method: isLoa ? 'POST' : i.rq.method, path: prefix + pathOf(i.url) }));
  for (const it of items) {
    it.req = { ...toRequest(it.url, isLoa ? 'POST' : it.rq.method, { prefix }), relativeTo: ctx.searchUrl, wait: pageWait(run, status) };
    if (status !== 'MyNegotiation') it.skip = bidderMismatch(run, it.url);
    if (!isLoa || it.skip) continue;
    // the docId IREPS's update gets is the one the row's own loaLetterViewActivity('<url>','<docId>') passes
    it.docId = String(it.rq.args?.[1] ?? '');
    if (loaView.problem) it.skip = loaFailure(loaView.problem);
    else if (!/^\d+$/.test(it.docId)) it.skip = loaFailure(`the View LOA Letter link of letter ${it.id} passes no letter id`);
  }
  // print: IREPS builds every published letter as a web page on each view; Chrome prints it to PDF as Ctrl+P does.
  // The LOA and Counter Offer letters are that page alone (pageOnly): nothing linked or embedded in it (an attached
  // document) is downloaded in place of the letter. One LOA PDF per tender.
  // (A Negotiation letter keeps the generic handling: M19, deferred - the download approach must not change.)
  const pageOnly = isLoa || status === 'MyCounterOffer';
  const single = isLoa && new Set(items.map((i) => i.id)).size === 1;
  return downloadItems(run, r, items, (it) => ({
    req: it.req, subdir: kind.subdir, id: it.id, unit: it.unit || '', meta: { title: `${kind.tag} letter ${it.id}`, docDate: it.date || '' }, allowHtml: true, allowAnyFile: true, print: true, pageOnly, logAs: pageOnly ? kind.tag : '',
    before: isLoa && (async () => {
      const ack = await irepsFetch(run.base, loaView.path, { method: 'POST', form: { ajaxMode: loaView.ajaxMode, docId: it.docId, docType: loaView.docType } });
      assertSession(ack);
      const body = ack.text().trim();
      if (ack.status !== 200 || body !== loaView.ok) {
        log('LOA', `Preliminary request failed (HTTP ${ack.status}, response "${body.slice(0, 40)}")`);
        throw new TenderError('LOA_ACK', `IREPS did not confirm the LOA view update (HTTP ${ack.status}, response "${body.slice(0, 40)}"); the letter was not requested.`);
      }
    }),
    fileName: (ext) => (single ? `${kind.file}_${safeSegment(ctx.tenderNo)}${ext}` : `${kind.file}_${safeSegment(ctx.tenderNo)}_${safeSegment(it.id)}${ext}`),
  }));
}

async function letterCategory(run, status) {
  const entry = await inbox(run, status);
  const sp = LETTER_SPECS[status];
  const r = await downloadLetterItems(run, status, letterItems(entry, sp.re, sp.idParam, sp.accept), entry.scripts);
  return entry.incomplete ? listNotReadToEnd(r, entry.incomplete) : r;
}

/** A category whose list was not read to its end (H4): what was found is kept, and the category says so (PARTIAL / FAILED). */
function listNotReadToEnd(r, message) {
  r.discovered++;
  r.failed++;
  r.files.push({ fileName: '', status: 'FAILED', error: message, code: 'LIST' });
  r.note = r.note || message;
  return finalize(r);
}
const negotiation = (run) => letterCategory(run, 'MyNegotiation');
const counterOffer = (run) => letterCategory(run, 'MyCounterOffer');
const loa = (run) => letterCategory(run, 'MyAdvanceAcceptanceLetter');

// ---------------------------------------------------------------- H. Tender-related correspondence

function pageTenderNo(doc) {
  for (const c of doc.querySelectorAll('td')) {
    if (c.children.length === 0 && /^tender\s*no\.?$/i.test(norm(c.textContent))) {
      const v = norm(c.nextElementSibling?.textContent);
      if (v) return v;
    }
  }
  return '';
}

/** The value a page prints beside its label cell `re` ("Dept/Rly. Unit" on the correspondence page), or ''. */
function pageField(doc, re) {
  for (const c of doc.querySelectorAll('td')) {
    if (c.children.length === 0 && re.test(norm(c.textContent))) {
      const v = norm(c.nextElementSibling?.textContent);
      if (v) return v;
    }
  }
  return '';
}

/** The tender's "Closing Date" as the correspondence page prints it beside the Tender No, or ''. */
export function pageClosingDate(doc) {
  for (const c of doc.querySelectorAll('td')) {
    if (c.children.length === 0 && /^closing\s*date$/i.test(norm(c.textContent))) {
      const v = norm(c.nextElementSibling?.textContent);
      if (v) return v;
    }
  }
  return '';
}

/** nitOid for the correspondence page: inbox rows first, then the correspondence list, then the tender row's oid. */
function ensureNitOid(run) {
  if (run.ids.nitOid) return Promise.resolve(run.ids.nitOid);
  if (!run.nitOidP) run.nitOidP = findNitOid(run).finally(() => { run.nitOidP = null; });
  return run.nitOidP;
}

async function findNitOid(run) {
  // run.nitOidLookupError: why the correspondence list could not be read (an HTTP error, a page that is not it),
  // so that "no nitOid" is reported as a failure, not as "no correspondence" (H4)
  try {
    const res = await irepsFetch(run.base, CORRES_LIST_PATH, { method: 'POST', form: {} });
    assertSession(res);
    if (res.status !== 200) throw listFailed('Tender Related Correspondence', res.status);
    const doc = parseHtml(res.text());
    let rows = findTenderRows(doc, run.ctx.tenderNo);
    if (!rows.length) rows = findTenderRowsLoose(doc, run.ctx.tenderNo);
    // railways reuse tender numbers: when the list names several railways for it, the row of this tender's (6.2)
    const unitCol = listColumn(doc, RLY_HEADER_RE);
    const mine = ownRailwayRows(run, rows.map((tr) => ({ tr, railway: unitCol >= 0 ? railwayOf(rowCells(tr)[unitCol]?.textContent) : '' })), 'Tender Related Correspondence');
    for (const { tr } of mine) for (const a of elementActions(tr)) for (const u of a.urls) noteIds(run, u, 'correspondence_list');
    if (!rows.length && !isCorrespondencePage(doc)) throw pageNotRecognised('Tender Related Correspondence', doc);
  } catch (e) {
    if (e.code === 'SESSION_EXPIRED') throw e;
    run.nitOidLookupError = e.message;
    log('Correspondence', `list lookup failed: ${e.message}`, 'warn');
  }
  if (!run.ids.nitOid) {
    // Last resort: the tender row's own "oid" (Bid Process / payment actions) - the same value the
    // inbox letters carry as nitOId. Logged as lower confidence; the page's Tender No is re-checked below.
    const oid = allReqs(run.ctx.row.actions).map((x) => qparam(x.url, 'oid')).find(Boolean);
    if (oid) setId(run, 'nitOid', oid, 'row_oid');
  }
  return run.ids.nitOid;
}

async function correspondence(run) {
  const r = newCategory('CORRESPONDENCE');
  const { ctx } = run;
  const nitOid = await ensureNitOid(run);
  if (!nitOid) {
    log('Correspondence', 'Found 0 matching letters (no nitOid could be discovered)');
    // "none" only when IREPS's correspondence list was read and does not have the tender
    if (run.nitOidLookupError) return failedCategory('CORRESPONDENCE', run.nitOidLookupError);
    r.note = 'No nitOid could be discovered for this tender, so the correspondence page could not be opened.';
    return finalize(r);
  }
  ctx.discoveredActions.correspondence = [{ method: 'POST', path: CORRES_REPLY_PATH }];
  const res = await irepsFetch(run.base, CORRES_REPLY_PATH, { method: 'POST', form: { nitOid } });
  assertSession(res);
  const doc = parseHtml(res.text());
  const onPage = pageTenderNo(doc);
  if (res.status !== 200) return failedCategory('CORRESPONDENCE', `Correspondence page returned HTTP ${res.status}.`);
  if (onPage && norm(onPage).toLowerCase() !== norm(ctx.tenderNo).toLowerCase()) {
    log('Correspondence', 'nitOid belongs to a different tender; discarded');
    return failedCategory('CORRESPONDENCE', `The correspondence page is for tender ${onPage}, not ${ctx.tenderNo}; nothing was downloaded.`);
  }
  // railways reuse tender numbers (6.2): a page whose "Dept/Rly. Unit" names another railway is another tender's
  const pageRailway = railwayOf(pageField(doc, /^Dept\/Rly\.?\s*Unit$/i));
  const ownRailway = railwayOf(ctx.railwayUnit);
  if (pageRailway && ownRailway && pageRailway !== ownRailway) {
    log('Correspondence', 'nitOid belongs to the same tender number of another railway; discarded');
    return failedCategory('CORRESPONDENCE', `The correspondence page is for tender ${onPage || ctx.tenderNo} of ${pageRailway}, not of ${ownRailway}; nothing was downloaded.`);
  }
  if (!onPage) log('Correspondence', 'Tender No not found on the correspondence page; cannot cross-check');
  // the ECM's tender date: runs that did not search the tender (letters by date) learn it here
  if (!ctx.closingDate) ctx.closingDate = pageClosingDate(doc);

  const scripts = inlineScripts(doc);
  const items = [];
  const seen = new Set();
  for (const el of doc.querySelectorAll('[onclick],a[href]')) {
    const call = parseCalls(`${el.getAttribute('onclick') || ''} ${el.getAttribute('href') || ''}`).find((c) => /^viewPublishedLtr$/i.test(c.fn));
    if (!call) continue;
    const [oid, corresId, letterId] = call.args;
    if (!letterId || seen.has(`${corresId}|${letterId}`)) continue;
    seen.add(`${corresId}|${letterId}`);
    const cells = [...(el.closest('tr')?.children || [])].map((c) => norm(c.textContent)).filter(Boolean);
    const route = inferRoute(scripts, 'viewPublishedLtr', call.args);
    const target = route || { method: 'POST', url: `${CORRES_VIEW_FALLBACK_PATH}?nitOid=${oid}&letterID=${letterId}&corresId=${corresId}` };
    if (!route) log('Correspondence', 'Route not readable from the page; using the documented viewpubIndltr.do route');
    items.push({
      id: letterId, corresId, letterId, nitOid: oid || nitOid, letterNo: cells[0] || '', subject: cells[1] || '',
      letterDate: /dated\s*:?\s*(\d{2}\/\d{2}\/\d{4})/i.exec(cells[0] || '')?.[1] || '',
      req: { ...toRequest(target.url, target.method), relativeTo: res.url },
    });
  }
  // no letters is "none" only on IREPS's own correspondence page (H4)
  if (!items.length && !isCorrespondencePage(doc)) return failedCategory('CORRESPONDENCE', pageNotRecognised(`the correspondence page of tender ${ctx.tenderNo}`, doc).message);
  if (run.dateRange) {
    // the correspondence page has no date filter of its own: apply the selected range to each letter's date
    const keep = items.filter((i) => i.letterDate && run.dateRange.has(i.letterDate));
    log('Correspondence', `${keep.length} of ${items.length} letters are dated in the selected range`);
    items.splice(0, items.length, ...keep);
  }
  log('Correspondence', `Found ${items.length} matching letters`);
  return downloadItems(run, r, items, (it) => ({
    // viewpubIndltr.do only - vendorCorresSubmitReply.do is for replying and is never requested
    req: it.req, subdir: 'Correspondence', id: it.id, meta: { title: it.subject || `Correspondence ${it.letterNo}`, docDate: it.letterDate || '' }, allowHtml: true, allowAnyFile: true, print: true,
    fileName: (ext) => `Correspondence_${safeSegment(ctx.tenderNo)}_${safeSegment(it.letterId)}${ext}`,
  }));
}

// ---------------------------------------------------------------- master flow

const STEPS = [
  ['tenderPdf', 'Downloading Tender document...', tenderPdf],
  ['attachments', 'Downloading Tender attachments...', attachments],
  ['corrigenda', 'Downloading Published Corrigenda...', corrigenda],
  ['myOffer', 'Checking My Offer...', myOffer],
  ['negotiation', 'Checking Negotiation Letters...', negotiation],
  ['counterOffer', 'Checking Counter Offer Letters...', counterOffer],
  ['loa', 'Checking Advance Acceptance / LOA...', loa],
  ['correspondence', 'Checking Tender Correspondence...', correspondence],
  ['financialTabulation', 'Checking Financial Tabulation...', financialTabulation],
  ['commercialTabulation', 'Checking Commercial Tabulation...', commercialTabulation],
];

const TYPE = { tenderPdf: 'TENDER_PDF', attachments: 'ATTACHMENTS', corrigenda: 'CORRIGENDA', myOffer: 'MY_OFFER', negotiation: 'NEGOTIATION', counterOffer: 'COUNTER_OFFER', loa: 'LOA', correspondence: 'CORRESPONDENCE', financialTabulation: 'FINANCIAL_TABULATION', commercialTabulation: 'COMMERCIAL_TABULATION' };

export function summarize(categories) {
  const cats = CATEGORY_KEYS.filter((k) => categories[k]).map((k) => categories[k]);
  return {
    totalDiscovered: cats.reduce((n, c) => n + c.discovered, 0),
    downloaded: cats.reduce((n, c) => n + c.downloaded, 0),
    failed: cats.reduce((n, c) => n + c.failed, 0),
    notAvailable: cats.filter((c) => c.status === 'NOT_AVAILABLE').length,
  };
}

export const publicAccount = (a) => ({ irepsAccountId: a.irepsAccountId, companyName: a.companyName, operatingUnit: a.operatingUnit, verified: !!a.verified });

/**
 * Run the given category steps at the same time: whatever IREPS has ready (NIT, attachments, LOA, counter offer...)
 * downloads straight away, and a slow or empty list (e.g. Negotiation) never holds the others back.
 * The run stops (and says why) if the account changes or the session ends.
 */
export async function runSteps(run, keys, onProgress = () => {}) {
  const categories = {};
  let aborted = null;
  if (run.ecm === undefined) run.ecm = await tenderEcmSink(run.account); // Save to: ECM / S3, or null
  const steps = STEPS.filter(([k]) => keys.includes(k));
  // The ECM's "<T> - NIT" document takes the tender PDF as its main file: when both steps run, the
  // attachments are fetched in parallel as usual but go to the ECM only once the tender PDF step is over.
  let nitPdfDone = null;
  if (run.ecm && keys.includes('tenderPdf') && keys.includes('attachments')) run.nitPdfSaved = new Promise((resolve) => { nitPdfDone = resolve; });
  let started = 0;
  await Promise.all(steps.map(async ([key, msg, fn]) => {
    try {
      if (aborted) {
        categories[key] = failedCategory(TYPE[key], `Skipped: ${aborted.message}`, aborted.code);
        return;
      }
      onProgress(started++ === 0 ? msg : `${msg} (in parallel)`);
      run.onProgress = onProgress;
      try {
        await assertSameAccount(run.account, { base: run.base });
        categories[key] = await fn(run);
      } catch (e) {
        if (e.code === 'SESSION_EXPIRED' || e.code === 'ACCOUNT_CHANGED') aborted = aborted || { code: e.code, message: e.message };
        else log(TYPE[key], `failed: ${e.message}`);
        // the error's own code goes with it (a scheduled run names it); its text is the one any reserved document of
        // the step was reported with (downloadItems), so the run lists that failure once
        categories[key] = failedCategory(TYPE[key], e.message, e.code);
      }
    } finally {
      if (key === 'tenderPdf' && nitPdfDone) nitPdfDone(); // done, failed or skipped: never hold the attachments
    }
  }));
  delete run.nitPdfSaved;
  return { categories, aborted };
}

export function startTenderRun(base, account, found, folderLabel) {
  const tenderContext = {
    tenderNo: found.tenderNo, tenderTitle: found.tenderTitle, railwayUnit: found.railwayUnit, department: found.department, tenderStatus: found.tenderStatus,
    closingDate: found.closingDate || '',
    nitId: null, nitOid: null, tenderOID: null,
    irepsAccountId: account.irepsAccountId, companyName: account.companyName, operatingUnit: account.operatingUnit,
    tenderPdfUrl: null, nitPageUrl: null, attachments: [], corrigenda: [], discoveredActions: {},
    searchUrl: found.searchUrl, row: found.row,
  };
  const saver = createSaver({ accountLabel: folderLabel, tenderNo: found.tenderNo });
  const run = { base, account, ctx: tenderContext, saver, ids: {}, idSource: {}, inboxCache: new Map(), nit: null, ledger: null, ledgerMode: 'record', onlyDate: '', dateRange: null };
  // identifiers present on the exact tender row itself
  for (const a of found.row.actions) for (const u of a.urls) noteIds(run, u, 'row_action');
  return { run, tenderContext, saver };
}

/** `only` limits the run to some categories (default: all), so each document type can be downloaded separately. */
export async function downloadTenderDocuments(rawTenderNo, { onProgress = () => {}, onAccount = () => {}, only = CATEGORY_KEYS } = {}) {
  const tenderNo = norm(rawTenderNo);
  if (!tenderNo) throw new TenderError('INPUT', 'Enter a Tender Number.');
  const { base, account, folderLabel } = await startTenderJob({ onProgress, onAccount });

  onProgress('Finding Tender...');
  const found = await searchTender(base, tenderNo, { onProgress });

  const { run, tenderContext, saver } = startTenderRun(base, account, found, folderLabel);

  const { categories, aborted } = await runSteps(run, only, onProgress);

  tenderContext.nitId = run.ids.nitId || null;
  tenderContext.nitOid = run.ids.nitOid || null;
  tenderContext.tenderOID = run.ids.tenderOID || null;
  const { searchUrl, row, ...ctxPublic } = tenderContext;

  const result = {
    account: publicAccount(account),
    tender: { tenderNo: found.tenderNo, tenderTitle: found.tenderTitle, nitId: tenderContext.nitId, nitOid: tenderContext.nitOid },
    categories,
    exclusions: [...EXCLUSIONS],
    summary: summarize(categories),
    folder: `Downloads/${saver.root}/`,
    aborted,
    context: ctxPublic,
  };

  onProgress('Tender documents download complete.');
  return result;
}

export { SESSION_MSG };

/**
 * ECM upload: the "Save to: ECM / S3" destination of the IC, PO, MA and tender
 * documents ("TSG India Doculink ECM specifications.xlsx", sheet "ECM - Download speci-v1").
 *
 * Instead of handing the PDF to chrome.downloads, DocLink POSTs it to the Recon
 * Engine's ECM gateway, which stores it in the ECM (Nuxeo) folder of the IREPS
 * account's operating unit:
 *
 *   POST {reconBaseUrl}/api/ecm/documents   multipart: kind, file, title, fields (JSON),
 *                                           ireps_account_id, operating_unit
 *
 *   IREPS account 833   -> Hosur - Brakes and Safety (HSR)
 *   IREPS account 60828 -> Rohtak - Brakes and Safety (BRH)
 *
 * The gateway owns the ECM credentials, the folder ids and the metadata names
 * (InvoiceCertificateSchema:*); DocLink sends the document kind and plain field keys.
 * A document already in the ECM (same kind, folder, title, file name and metadata)
 * is not stored twice: the answer says deduplicated.
 *
 * Authentication, settings and host permission are the Recon Engine's (see
 * services/recon-service.js): reconBaseUrl in config.json, the Recon Engine sign-in
 * cookie (DocLink's sign-in page, services/recon-auth.js), and the Recon origin in
 * manifest.json host_permissions.
 *
 * Bill Status, CRN and R-NOTE are not ECM documents: under the same switch they keep
 * going to the Recon Engine (S3).
 *
 * Direct mode (config.json "ecmBackendAws": false, for local testing): the same document
 * goes straight to the ECM (Nuxeo) from DocLink instead (services/ecm-direct.js), with
 * the same folders, metadata, answer and error codes. "ecmBackendAws": true is the
 * gateway described above.
 */

import { logger } from "../utils/logger.js";
import { fetchWithDeadline, DeadlineError } from "../utils/http.js";
import { describeError } from "../utils/messages.js";
import { RECON_CONFIG, loadReconConfig, reconConfigProblem, manifestHostPermissions, apiErrorDetail } from "./recon-service.js";
import { loadEcmConfig, isDirectEcm } from "./ecm-config.js";
import { uploadToNuxeo, findInFolder } from "./ecm-direct.js";
import { matchFields } from "./ecm-catalog.js";

const CHECK_TIMEOUT_MS = 30000;
/**
 * A bill document's PDF through the gateway (Upload Bill): 5 minutes for the answer and the whole file,
 * the gateway reading it from the ECM first (the user's decision, 10 Dec 2026; up to 1.8.4 it had no limit).
 */
export const BILL_DOCUMENT_TIMEOUT_MS = 5 * 60 * 1000;
/** The Web Lock that keeps ECM uploads one at a time across the service worker and every panel. */
const UPLOAD_LOCK = "doclink.ecm.upload";

/** ECM document kinds (InvoiceCertificateSchema:type) DocLink uploads. */
export const ECM_KIND = Object.freeze({
  INSPECTION_CERTIFICATE: "inspectionCertificate",
  PO_COPY: "poCopy",
  MODIFICATION_ADVISE: "modificationAdvise",
  NIT: "nit", //                 Tender (NIT) and its attached documents
  LOI: "loi", //                 Advance Acceptance Letter / LOI (IREPS "LOA")
  NBSP: "nbsp", //               Negotiation Bid Submission Pending
  EXTENSION: "extension", //     Tender extension / qty change (Corrigendum)
  CRP: "crp", //                 Correspondence Reply pending
  COUNTER_OFFER: "co",
  FINANCIAL_TABULATION: "vft", // Financial Tabulation (IREPS and the ECM: "View Financial Tabulation"), "<T> - Financial Tabulation", one per tender
  TENDER_RESULT: "tenderResult", // ECM "Tender Result": unused since 1.8.0 (it held the Financial Tabulation as "<T> - Result"; the PROD ECM has no such type)
  COMMERCIAL_TABULATION: "vct" // Commercial Tabulation (IREPS "View Commercial Tabulation")
});

/** Error codes; each has an entry in utils/messages.js ERROR_CATALOG. */
export const ECM_ERROR = Object.freeze({
  NOT_CONFIGURED: "ECM_NOT_CONFIGURED",
  ACCOUNT_UNKNOWN: "ECM_ACCOUNT_UNKNOWN",
  AUTH_REQUIRED: "ECM_AUTH_REQUIRED",
  REJECTED: "ECM_REJECTED",
  UNAVAILABLE: "ECM_UNAVAILABLE",
  DAMAGED: "ECM_FILE_DAMAGED" // stored, but the ECM cannot serve the file back in full (ecm-direct.js)
});

/**
 * Whether an HTTP status is a passing fault (the ECM or the gateway is busy or briefly down, so
 * another try may work) rather than a definite refusal. One rule for the gateway and the direct ECM.
 */
export const isTransientStatus = (status) => status === 408 || status === 429 || status >= 500;

/** The ECM_* code of a failed answer: a definite 4xx refusal is ECM_REJECTED, a passing fault (or anything odd) ECM_UNAVAILABLE. */
export const ecmErrorCode = (status) => (status >= 400 && status < 500 && !isTransientStatus(status) ? ECM_ERROR.REJECTED : ECM_ERROR.UNAVAILABLE);

/** What happened to one document under "ECM / S3". */
export const ECM_OUTCOME = Object.freeze({
  STORED: "stored",
  ALREADY_STORED: "already_stored",
  FAILED: "failed" // saved locally instead
});

export class EcmError extends Error {
  /**
   * @param {string} code     one of ECM_ERROR
   * @param {{ status?: number|null, detail?: string }} [details]
   */
  constructor(code, details = {}) {
    super(details.detail || code);
    this.name = "EcmError";
    this.code = code;
    this.status = details.status ?? null;
    this.detail = details.detail || "";
  }
}

const ENDPOINT = "/api/ecm/documents";
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/**
 * An IREPS date as YYYY-MM-DD, or "" when it is not a date.
 * Accepts "16/01/2026", "16-01-2026", "16-Jan-2026", "16 Jan 2026", "2026-01-16" (a time after it is ignored).
 */
export function toIsoDate(value) {
  const text = String(value ?? "").trim();
  let y, m, d;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(text);
  if (match) [, y, m, d] = match.map(Number);
  else if ((match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?!\d)/.exec(text))) [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = /^(\d{1,2})[\s/.-]+([A-Za-z]{3})[A-Za-z]*[\s/.,-]+(\d{4})(?!\d)/.exec(text))) [d, m, y] = [Number(match[1]), MONTHS[match[2].toLowerCase()], Number(match[3])];
  else return "";
  const date = new Date(Date.UTC(y, (m || 0) - 1, d));
  if (!m || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return "";
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Fields worth sending: blanks dropped, *_date fields as YYYY-MM-DD (an unreadable optional date is dropped). */
export function ecmFields(fields) {
  const out = {};
  for (const [key, raw] of Object.entries(fields || {})) {
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (value === null || value === undefined || value === "") continue;
    if (key.endsWith("_date")) {
      const iso = toIsoDate(value);
      if (!iso) {
        logger.warn(`ECM upload: ${key} "${value}" is not a date; sent without it`);
        continue;
      }
      out[key] = iso;
    } else {
      out[key] = String(value);
    }
  }
  return out;
}

/**
 * @typedef {Object} EcmAccount
 * @property {string|null} irepsAccountId   IREPS vendor code, e.g. "833" (picks the unit's folder)
 * @property {string|null} operatingUnit    e.g. "HOSUR"; sent too, the gateway checks they agree
 */

/**
 * @typedef {Object} EcmUploadResult
 * @property {string} uid
 * @property {string|null} path
 * @property {string|null} title
 * @property {string|null} site            the gateway's site key, e.g. "hosur"
 * @property {boolean} deduplicated        already in the ECM; nothing new was stored
 */

let uploadQueue = Promise.resolve(); // the tail of the one-at-a-time upload chain

/**
 * Can "download again" replace a copy already in the ECM? Only in direct mode: DocLink then
 * puts the new PDF in that document itself (ecm-direct.js uploadToNuxeo `replace`); the
 * Recon gateway has no such call.
 */
export async function canReplaceInEcm() {
  await loadEcmConfig();
  return isDirectEcm();
}

/** The browser's Web Locks inside the extension (shared by the service worker and every panel), else null. */
function webLocks() {
  const inExtension = typeof location !== "undefined" && location.protocol === "chrome-extension:";
  return inExtension && typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function" ? navigator.locks : null;
}

/**
 * Upload one document to the ECM folder of the account's unit: through the Recon Engine's
 * ECM gateway ("ecmBackendAws": true) or straight to the ECM (false, services/ecm-direct.js).
 *
 * Uploads run one at a time, whatever the caller's download concurrency: in order within a
 * JS context, and under a Web Lock across the service worker and every panel. The ECM re-saves
 * IC / PO / MA PDFs while it creates them, and documents created within milliseconds of each
 * other came out damaged (record and stored file disagree) or with another document's PDF
 * (TEST ECM, 23-30/10/2026); uploads made alone were always intact. One at a time also keeps two
 * panels from creating the same tender's document twice (ecm-direct.js addToTenderDocument).
 * A lock is released when the context that holds it goes away, and every ECM request has a
 * deadline, so a waiting upload cannot wait for ever.
 *
 * @param {{ kind: string, bytes: Uint8Array, filename: string, title?: string, fields?: object,
 *           account: EcmAccount, mimeType?: string }} doc
 * @param {{ fetch?: typeof fetch, hostPermissions?: string[] }} [deps]
 * @returns {Promise<EcmUploadResult>}
 */
export function uploadToEcm(doc, deps = {}) {
  const upload = async () => {
    await loadEcmConfig();
    if (isDirectEcm()) return uploadToNuxeo(doc, deps);
    if (doc.replace && doc.replace.length) logger.warn(`ECM gateway: ${doc.filename} cannot replace the copy already in the ECM; uploaded as usual`);
    return uploadViaGateway(doc, deps);
  };
  const run = uploadQueue.then(() => {
    const locks = webLocks();
    return locks ? locks.request(UPLOAD_LOCK, upload) : upload();
  });
  uploadQueue = run.catch(() => {});
  return run;
}

/**
 * One request to the Recon Engine's ECM gateway with one deadline over its headers and its body
 * (utils/http.js). A request that cannot be made or finished in time -> ECM_UNAVAILABLE.
 * `read` is how the body is read (fetchWithDeadline): JSON, or "arrayBuffer" for a file.
 * @returns {Promise<{ response: Response, body: any }>}
 */
async function gatewayRequest(url, init, timeoutMs, deps, read = "json") {
  try {
    // never through the browser cache, as every direct ECM request (ecm-direct.js send)
    return await fetchWithDeadline(url, { ...init, cache: "no-store" }, { timeoutMs, fetch: deps.fetch, read });
  } catch (error) {
    logger.warn("ECM gateway unreachable", error);
    throw new EcmError(ECM_ERROR.UNAVAILABLE, { detail: error instanceof DeadlineError ? error.message : `could not reach ${new URL(url).origin}` });
  }
}

/**
 * A gateway answer that is not what was asked for, as an EcmError: no Recon sign-in -> ECM_AUTH_REQUIRED,
 * no ECM settings on the gateway -> ECM_NOT_CONFIGURED, else the status's code (ecmErrorCode: the same
 * rule as the direct ECM's), the gateway's reason kept.
 */
function gatewayError(response, body) {
  const status = response.status;
  const detail = apiErrorDetail(body);
  const code = body && body.detail && typeof body.detail === "object" ? body.detail.error : null;
  if (status === 401 || status === 403) return new EcmError(ECM_ERROR.AUTH_REQUIRED, { status, detail });
  if (code === "ECM_NOT_CONFIGURED") return new EcmError(ECM_ERROR.NOT_CONFIGURED, { status, detail: detail || "the Recon Engine has no ECM settings" });
  return new EcmError(ecmErrorCode(status), { status, detail: detail || `HTTP ${status}` });
}

/** POST {reconBaseUrl}/api/ecm/documents (see the top of this file). */
async function uploadViaGateway(doc, deps) {
  await loadReconConfig();
  const baseUrl = RECON_CONFIG.baseUrl;
  const problem = reconConfigProblem(baseUrl, deps.hostPermissions || manifestHostPermissions(), ENDPOINT);
  if (problem) throw new EcmError(ECM_ERROR.NOT_CONFIGURED, { detail: problem });
  if (!Object.values(ECM_KIND).includes(doc.kind)) throw new Error(`Unsupported ECM kind: ${doc.kind}`);
  // grouped kinds (NIT, LOA, Financial Tabulation) too: the gateway files each PDF in the tender's one document
  const account = doc.account || {};
  if (!account.irepsAccountId && !account.operatingUnit) {
    throw new EcmError(ECM_ERROR.ACCOUNT_UNKNOWN, { detail: "the IREPS account could not be verified" });
  }

  const fields = ecmFields(doc.fields);
  const form = new FormData();
  form.append("kind", doc.kind);
  if (account.irepsAccountId) form.append("ireps_account_id", String(account.irepsAccountId));
  if (account.operatingUnit) form.append("operating_unit", String(account.operatingUnit));
  if (doc.title) form.append("title", doc.title);
  form.append("fields", JSON.stringify(fields));
  form.append("file", new Blob([doc.bytes], { type: doc.mimeType || "application/pdf" }), doc.filename);

  logger.info(`Uploading ${doc.filename} to the ECM`, { kind: doc.kind, account: account.irepsAccountId, unit: account.operatingUnit, bytes: doc.bytes.length, fields: Object.keys(fields) });

  // one deadline over the gateway's answer, headers and body
  const { response, body } = await gatewayRequest(`${baseUrl}${ENDPOINT}`, { method: "POST", body: form, credentials: "include" }, RECON_CONFIG.timeoutMs, deps);
  if (!response.ok || !body || !body.uid) throw gatewayError(response, body);

  const result = { uid: body.uid, path: body.path ?? null, title: body.title ?? null, site: body.site ?? null, deduplicated: body.deduplicated === true };
  logger.info(`ECM ${result.deduplicated ? "already had" : "stored"} ${doc.filename}`, { kind: doc.kind, site: result.site, uid: result.uid });
  return result;
}

/**
 * @typedef {Object} EcmCandidate
 * @property {string} ref        the caller's id for it
 * @property {object} fields     plain field keys, as for an upload
 * @property {string} [title]    compared too when given (tender documents: one tender holds several of a kind)
 */

/**
 * Before a run under Save to: ECM / S3: which of these documents are already in the folder
 * their upload would go to (the account's unit, the kind's location). Matched on the field
 * values (dates and the kind's details aside, see matchFields) and the title when given, not
 * on file names: other tools store the same document under other names. Through the gateway
 * or straight to the ECM, like
 * uploadToEcm. Never throws: when the check cannot be made it answers { ok: false } and
 * the documents are downloaded (an upload is still not stored twice).
 *
 * @param {{ kind: string, account: EcmAccount, candidates: EcmCandidate[] }} query
 * @param {{ fetch?: typeof fetch, hostPermissions?: string[] }} [deps]
 * @returns {Promise<{ ok: boolean, found: Map<string, { uid: string, path: string|null, title: string|null }>, code?: string, detail?: string }>}
 */
export async function findInEcm(query, deps = {}) {
  const candidates = (query.candidates || []).map((c) => ({ ref: String(c.ref), fields: matchFields(query.kind, ecmFields(c.fields)), title: c.title || undefined }));
  if (candidates.length === 0) return { ok: true, found: new Map() };
  try {
    await loadEcmConfig();
    const account = query.account || {};
    if (!account.irepsAccountId && !account.operatingUnit) throw new EcmError(ECM_ERROR.ACCOUNT_UNKNOWN, { detail: "the IREPS account could not be verified" });
    const found = isDirectEcm() ? await findInFolder({ kind: query.kind, account, candidates }, deps) : await findViaGateway({ kind: query.kind, account, candidates }, deps);
    logger.info(`ECM check: ${found.size} of ${candidates.length} ${query.kind} document(s) already in the ECM`);
    return { ok: true, found };
  } catch (error) {
    if (!(error instanceof EcmError)) logger.warn("ECM check failed", error);
    else logger.warn(`ECM check not made (${error.code})`, { status: error.status, detail: error.detail });
    return { ok: false, found: new Map(), code: error.code || "UNKNOWN", detail: error.detail || null };
  }
}

/** POST {reconBaseUrl}/api/ecm/documents/exists (the gateway's find_in_folder). */
async function findViaGateway({ kind, account, candidates }, deps) {
  await loadReconConfig();
  const baseUrl = RECON_CONFIG.baseUrl;
  const path = `${ENDPOINT}/exists`;
  const problem = reconConfigProblem(baseUrl, deps.hostPermissions || manifestHostPermissions(), path);
  if (problem) throw new EcmError(ECM_ERROR.NOT_CONFIGURED, { detail: problem });
  const body = { kind, candidates };
  if (account.irepsAccountId) body.ireps_account_id = String(account.irepsAccountId);
  if (account.operatingUnit) body.operating_unit = String(account.operatingUnit);
  const { response, body: answer } = await gatewayRequest(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), credentials: "include" }, CHECK_TIMEOUT_MS, deps);
  if (!response.ok || !answer || !answer.found || typeof answer.found !== "object") throw gatewayError(response, answer);
  return new Map(Object.entries(answer.found).map(([ref, d]) => [ref, { uid: d.uid, path: d.path ?? null, title: d.title ?? null }]));
}

/**
 * Upload to the ECM, and save locally instead when that fails, so nothing is lost.
 *
 * @param {{ kind: string, bytes: Uint8Array, filename: string, title?: string, fields?: object, account: EcmAccount, mimeType?: string }} doc
 * @param {() => Promise<object>} saveLocally   the usual local save (its result is returned as `local`)
 * @param {{ fetch?: typeof fetch, hostPermissions?: string[] }} [deps]
 * @returns {Promise<{ ecm: { status: string, site?: string|null, uid?: string, path?: string|null, code?: string, detail?: string,
 *          replaced?: { oldFile: string|null, oldDamaged: boolean, oldFileReadable: boolean|null, trashed: number } }, local: object|null }>}
 */
export async function saveToEcmOrLocally(doc, saveLocally, deps = {}) {
  try {
    const stored = await uploadToEcm(doc, deps);
    const ecm = { status: stored.deduplicated ? ECM_OUTCOME.ALREADY_STORED : ECM_OUTCOME.STORED, site: stored.site, uid: stored.uid, path: stored.path };
    // download again into the existing document: where the old PDF went (ecm-direct.js replaceInDocument)
    if (stored.replaced) {
      const r = stored.replaced;
      ecm.replaced = { oldFile: r.oldFile || null, oldDamaged: Boolean(r.oldDamaged), oldFileReadable: r.oldFileReadable ?? null, trashed: (r.trashed || []).length };
    }
    return { ecm, local: null };
  } catch (error) {
    if (!(error instanceof EcmError)) throw error;
    logger.warn(`ECM upload failed (${error.code}); saving ${doc.filename} locally`, { status: error.status, detail: error.detail });
    const local = await saveLocally();
    return { ecm: { status: ECM_OUTCOME.FAILED, code: error.code, detail: error.detail || null }, local };
  }
}

const siteName = (site) => `${site.charAt(0).toUpperCase()}${site.slice(1)}`;

/** One line for a document's row, e.g. "Saved to ECM (Hosur)". */
export function describeEcmOutcome(ecm) {
  if (!ecm) return "";
  const site = ecm.site ? ` (${siteName(ecm.site)})` : "";
  if (ecm.status === ECM_OUTCOME.STORED && ecm.replaced) {
    const r = ecm.replaced;
    const old = r.oldFile
      ? `; the old one is kept in it as ${r.oldFile}${r.oldFileReadable === false ? " (but the ECM cannot serve that file in full)" : ""}`
      : r.oldDamaged ? " (the damaged one was removed)" : "";
    const trashed = r.trashed ? `; ${r.trashed === 1 ? "1 other damaged copy" : `${r.trashed} other damaged copies`} moved to the ECM trash` : "";
    return `Saved to ECM${site}: new PDF in the existing document${old}${trashed}`;
  }
  if (ecm.status === ECM_OUTCOME.STORED) return `Saved to ECM${site}`;
  if (ecm.status === ECM_OUTCOME.ALREADY_STORED) return `Already in ECM${site}`;
  if (ecm.status === ECM_OUTCOME.FAILED) return `ECM upload failed, saved locally: ${failureTitle(ecm.code)}${ecm.detail ? ` (${ecm.detail})` : ""}`;
  return "";
}

/** The error's title in the one error catalogue (utils/messages.js), or the code itself when it has none. */
function failureTitle(code) {
  const described = describeError(code);
  return described.code === code ? described.title : String(code);
}

// ---------------------------------------------------------------- bill upload gateway calls

/**
 * Fetch invoice metadata for a receipt through the Recon Engine's gateway.
 * POST /api/ecm/invoice → { result } where result is the raw ECM automation answer;
 * the caller passes it through invoiceRecords() / normaliseInvoice() to normalise it.
 */
export async function gatewayRetrieveInvoice(key, deps = {}) {
  await loadReconConfig();
  const baseUrl = RECON_CONFIG.baseUrl;
  const path = "/api/ecm/invoice";
  const problem = reconConfigProblem(baseUrl, deps.hostPermissions || manifestHostPermissions(), path);
  if (problem) throw new EcmError(ECM_ERROR.NOT_CONFIGURED, { detail: problem });
  const payload = { customer_po: String(key.customerPO), customer_po_sr_no: String(key.customerPOSrNo), invoice_quantity: String(key.invoiceQuantity) };
  const { response, body: answer } = await gatewayRequest(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), credentials: "include" }, RECON_CONFIG.timeoutMs, deps);
  if (!response.ok || !answer || !("result" in answer)) throw gatewayError(response, answer);
  return answer.result;
}

/**
 * Find bill upload documents across all ECM sites through the Recon Engine's gateway.
 * GET /api/ecm/bill-documents?invoice_number=&po_number= → { documents: [{kind, uid, title, filename, others}] }
 * Returns the documents array directly (one entry per bill document kind).
 */
export async function gatewayFindBillDocuments({ invoiceNumber, poNumber }, deps = {}) {
  await loadReconConfig();
  const baseUrl = RECON_CONFIG.baseUrl;
  const params = new URLSearchParams();
  if (invoiceNumber) params.set("invoice_number", String(invoiceNumber));
  if (poNumber) params.set("po_number", String(poNumber));
  const path = `/api/ecm/bill-documents?${params}`;
  const { response, body: answer } = await gatewayRequest(`${baseUrl}${path}`, { credentials: "include" }, RECON_CONFIG.timeoutMs, deps);
  if (!response.ok || !answer || !Array.isArray(answer.documents)) throw gatewayError(response, answer);
  return answer.documents;
}

/**
 * Download one bill document's PDF through the Recon Engine's gateway.
 * GET /api/ecm/documents/{uid}/content → { bytes: Uint8Array, contentType, filename }
 * Read as a file (not JSON) under one deadline over the answer and the whole PDF,
 * BILL_DOCUMENT_TIMEOUT_MS (deps.timeoutMs in tests): a gateway that stalls ends as
 * ECM_UNAVAILABLE ("no complete answer within 300 seconds"), not a hang.
 */
export async function gatewayFetchBillDocument(uid, deps = {}) {
  await loadReconConfig();
  const baseUrl = RECON_CONFIG.baseUrl;
  const url = `${baseUrl}/api/ecm/documents/${encodeURIComponent(uid)}/content`;
  const { response, body } = await gatewayRequest(url, { credentials: "include" }, deps.timeoutMs || BILL_DOCUMENT_TIMEOUT_MS, deps, "arrayBuffer");
  if (!response.ok) throw gatewayError(response, jsonOrNull(body));
  const disposition = response.headers.get("content-disposition") || "";
  const contentType = response.headers.get("content-type") || "application/octet-stream";
  const fnMatch = /filename\*=UTF-8''([^;]+)/i.exec(disposition) || /filename="([^"]+)"/i.exec(disposition);
  const filename = fnMatch ? decodeURIComponent(fnMatch[1]) : uid;
  return { bytes: new Uint8Array(body), contentType, filename };
}

/** An answer read as bytes, as JSON (a gateway error's reason), or null when it is not JSON. */
function jsonOrNull(bytes) {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null; // not JSON: the status code is the reason
  }
}

/**
 * One line for a batch, e.g. "ECM (Hosur): 3 saved, 1 already there, 1 saved locally instead".
 * @param {{ ecm?: object|null }[]} items   document-downloader snapshot items
 * @returns {string}  "" when nothing went to the ECM
 */
export function summariseEcm(items) {
  const outcomes = (items || []).map((i) => i && i.ecm).filter(Boolean);
  if (outcomes.length === 0) return "";
  const count = (status) => outcomes.filter((e) => e.status === status).length;
  const sites = [...new Set(outcomes.filter((e) => e.site).map((e) => siteName(e.site)))];
  const parts = [
    [count(ECM_OUTCOME.STORED), "saved"],
    [count(ECM_OUTCOME.ALREADY_STORED), "already there"],
    [count(ECM_OUTCOME.FAILED), "saved locally instead"]
  ].filter(([n]) => n > 0).map(([n, text]) => `${n} ${text}`);
  return `ECM${sites.length ? ` (${sites.join(", ")})` : ""}: ${parts.join(", ")}`;
}

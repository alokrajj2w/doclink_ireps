/**
 * Service-worker side of the bill upload (services/bill-upload/): one job at a time, its
 * state kept in memory and in chrome.storage.session (so a restarted worker or a reopened
 * panel shows where it stopped), every change broadcast to the panel as BILL_UPLOAD_UPDATE.
 *
 *   BILL_UPLOAD_SEARCH     { poNo }                          -> receipts      (R-NOTE + CRN search)
 *   BILL_UPLOAD_PREPARE    { receiptKey, invoiceMode, manualInvoice, invoiceFile, overrides } -> review
 *                          (invoice from ECM / a picked JSON file / typed, + read-only IREPS calls)
 *   BILL_UPLOAD_REVIEW     { overrides }                     -> review        (re-checked)
 *   BILL_UPLOAD_CREATE     { confirmed, acknowledged }       -> done | item-review | item-blocked   WRITES the draft bill
 *   BILL_UPLOAD_SAVE_ITEM  { acknowledged }                  -> done | item-review | item-blocked   WRITES the item
 *                          (once the item is saved, CREATE and SAVE_ITEM also look up the bill's documents in ECM)
 *   BILL_UPLOAD_FIND_DOCUMENTS {}                            -> the bill's documents in ECM again (read-only)
 *   BILL_UPLOAD_SIGN_UPLOAD { kinds }                        -> the ticked documents, straight from ECM: each signed
 *                          in the IREPS signer and uploaded to the bill   WRITES
 *   BILL_UPLOAD_FORGET     {}                                -> review        (forgets DocLink's record of an earlier bill)
 *   BILL_UPLOAD_CONFIRM_CHECKED { step, at, checked }        -> the user checked the bill in IREPS after a
 *                          write's answer did not arrive; DocLink may send that step again (review 3.1)
 *   BILL_UPLOAD_GET_STATE / BILL_UPLOAD_RESET
 *
 * Each action answers { started: true } at once and finishes in the background; the panel
 * follows BILL_UPLOAD_UPDATE. IREPS bill calls run in the panel's IREPS tab (tab-transport.js).
 */

import { MESSAGE_TYPES, SESSION_KEYS, describeError } from "../utils/messages.js";
import { IrepsError } from "../services/ireps-api.js";
import { logger } from "../utils/logger.js";
import { BILL_ERROR } from "../services/bill-upload/bill-upload-api.js";
import {
  findBillableReceipts,
  invoiceForReceipt,
  prepareBill,
  reviewBill,
  forgetBill,
  createDraftBill,
  saveItem,
  confirmCheckedInIreps,
  withStoredBill,
  unknownOutcome,
  listBillDocuments,
  signAndUploadDocuments
} from "../services/bill-upload/bill-upload-service.js";
import { MAX_INVOICE_FILE_RECORDS } from "../services/bill-upload/invoice-file.js";
import { createBillStore } from "../services/bill-upload/bill-upload-store.js";
import { tabFetch, tabSignPdf, tabSaveFile, assertIrepsTab } from "../services/bill-upload/tab-transport.js";
import { searchRnote } from "../services/rnote/rnote-service.js";
import { searchCrn } from "../services/crn/crn-service.js";
import { holdWorker } from "./keep-alive.js";

/**
 * documents: the bill's documents in ECM for step 5, { billRegNo, rows, problem, at }: rows as
 * listBillDocuments gives them, each with the `result` of its last Sign & upload; rows null and
 * `problem` set when ECM could not be read.
 */
const IDLE = Object.freeze({ step: "idle", busy: false, running: null, message: "", poNo: "", receipts: [], warnings: [], receiptKey: null, invoiceMode: "ecm", invoice: null, context: null, documents: null, error: null });

const FINDING_DOCUMENTS = "Finding the bill's documents in ECM...";

const lower = (text) => text.charAt(0).toLowerCase() + text.slice(1);

/** The bill's numbers: from this run, or DocLink's record of an earlier one. Both are known once the item is saved. */
function billOf(c) {
  const existing = (c && c.existing) || {};
  return { billRegNo: (c && c.billRegNo) || existing.billRegNo || null, dispatchNo: (c && c.dispatchNo) || existing.dispatchNo || null };
}

const itemSaved = (c) => {
  const { billRegNo, dispatchNo } = billOf(c);
  return Boolean(billRegNo && dispatchNo);
};

/** The document list with each document's latest Sign & upload outcome. */
function withResults(list, results) {
  if (!list || !list.rows || !results || !results.length) return list;
  const byKind = new Map(results.map((r) => [r.kind, r]));
  return { ...list, rows: list.rows.map((row) => (byKind.has(row.kind) ? { ...row, result: byKind.get(row.kind) } : row)) };
}

/** What the progress line says while a document is read from ECM, then signed. */
function signUploadMessage({ phase, document, index, total }, billRegNo) {
  const which = `Document ${index + 1} of ${total}`;
  if (phase === "ecm") return `${which}: reading ${document.label} from ECM...`;
  return `${which}: sign ${document.label} in the IREPS signer window (select your DSC, enter the PIN). DocLink then uploads it to bill ${billRegNo}...`;
}

/**
 * What a step that Chrome cut off was doing, and what to check before it is repeated
 * (BILL_INTERRUPTED, review 3.13a): a write may have reached IREPS, a read never wrote anything.
 */
function interruptedDetail(saved) {
  const c = saved.context || {};
  const bill = c.billRegNo || (c.existing && c.existing.billRegNo) || "?";
  const invoice = (c.invoice && c.invoice.invoiceNumber) || (saved.invoice && saved.invoice.invoiceNumber) || "?";
  const po = c.receipt ? ` (PO ${c.receipt.poNo}, PO Sr ${c.receipt.poSr})` : "";
  switch (saved.running) {
    case "create":
      return `creating the draft bill for invoice ${invoice}${po}. IREPS may have created it: look for it on the PO's Bills for Pay tab in IREPS before you create it again`;
    case "item":
      return `saving the item of draft bill ${bill}. IREPS may have saved it: check bill ${bill} in IREPS (the PO's Bills for Pay tab) before you save the item again`;
    case "sign-upload":
      return `signing and uploading the documents of draft bill ${bill}. IREPS may have added the last one: check the bill's documents in IREPS before you upload again`;
    case "search":
      return "searching the R-Notes and CRNs. That step only reads IREPS: search again";
    case "prepare":
      return "preparing the bill. That step only reads IREPS and ECM: prepare it again";
    case "review":
      return "checking your changes. That step only reads IREPS: apply them again";
    case "documents":
      return "finding the bill's documents in ECM. That step only reads ECM: click Look in ECM again";
    default:
      return `${lower(saved.message || "running a bill step")} Check the bill in IREPS (the PO's Bills for Pay tab) before you repeat it`;
  }
}

/** The error's causes, for the log (logger.js redacts them): what the transport really said. */
function causeChain(error) {
  const parts = [];
  for (let e = error && error.cause, i = 0; e && i < 5; e = e.cause, i++) parts.push(`${e.code || e.name || "Error"}: ${e.message || e}`);
  return parts.length ? parts.join(" <- ") : null;
}

/**
 * @param {{ broadcast: (type: string, payload: object) => void, parseSearchPo: (html: string, options: object) => Promise<object>,
 *           onJobEnded?: () => void, ecm?: { findBillDocuments?: Function, fetchBillDocument?: Function } }} deps
 *   onJobEnded: called when each step ends (done or failed), so that a scheduled download that waited for it may run;
 *   ecm: the ECM reads of step 5 (tests inject fakes; by default the configured ECM)
 */
export function createBillUploadJob({ broadcast, parseSearchPo, onJobEnded = () => {}, ecm = {} }) {
  let state = { ...IDLE, updatedAt: Date.now() };
  let restored = false;
  const store = createBillStore();

  async function restore() {
    if (restored) return;
    restored = true;
    try {
      const got = await chrome.storage.session.get(SESSION_KEYS.BILL_UPLOAD_STATE);
      const saved = got && got[SESSION_KEYS.BILL_UPLOAD_STATE];
      // a worker that died mid-step is not busy any more; say which step was cut off (a write may
      // or may not have reached IREPS, so the user checks there before doing it again)
      if (saved && state.step === "idle") {
        state = saved.busy
          ? { ...saved, busy: false, running: null, message: "", error: describeError("BILL_INTERRUPTED", { detail: interruptedDetail(saved) }) }
          : { ...saved, busy: false, running: null };
        // a write that was under way is recorded in the bill store: show its stop at once
        if (state.context && state.context.receipt) state = { ...state, context: await withStoredBill(state.context, { store }) };
      }
    } catch (error) {
      logger.debug("Could not restore the bill upload state", error);
    }
  }

  async function set(patch) {
    state = { ...state, ...patch, updatedAt: Date.now() };
    try {
      await chrome.storage.session.set({ [SESSION_KEYS.BILL_UPLOAD_STATE]: state });
    } catch (error) {
      logger.debug("Could not persist the bill upload state", error);
    }
    broadcast(MESSAGE_TYPES.BILL_UPLOAD_UPDATE, { state: publicState() });
  }

  /** What the panel needs; the IREPS page values (bank details, form literals) stay here. */
  function publicState() {
    const c = state.context;
    return {
      step: state.step,
      busy: state.busy,
      running: state.running || null,
      message: state.message,
      poNo: state.poNo,
      receipts: state.receipts,
      warnings: state.warnings,
      receiptKey: state.receiptKey,
      invoiceMode: state.invoiceMode,
      invoice: state.invoice,
      bill: c
        ? {
            receipt: c.receipt,
            header: c.header ? { review: c.header.review, checks: c.header.checks } : null,
            item: c.item || null,
            billRegNo: c.billRegNo || (c.existing && c.existing.billRegNo) || null,
            dispatchNo: c.dispatchNo || (c.existing && c.existing.dispatchNo) || null,
            existing: c.existing || null,
            // a write whose answer did not arrive: what to check in IREPS and confirm (review 3.1)
            unknown: unknownOutcome(c.existing),
            documentsOnBill: c.documentsOnBill || null,
            forgottenBills: c.forgottenBills || []
          }
        : null,
      documents: state.documents,
      error: state.error,
      updatedAt: state.updatedAt
    };
  }

  function described(error) {
    if (error instanceof IrepsError) return describeError(error.code, { status: error.status, detail: error.detail });
    logger.error("Bill upload failed", error);
    return describeError("UNKNOWN", { detail: (error && error.message) || String(error) });
  }

  /**
   * The bill's documents in ECM for step 5 (read-only). Never fails the step that asks for it: a
   * lookup that fails is shown in step 5 with its reason, and "Look in ECM again" repeats it.
   */
  async function lookUpDocuments(c) {
    const { billRegNo } = billOf(c);
    const at = new Date().toISOString();
    try {
      const rows = await listBillDocuments({ invoice: c.invoice, receipt: c.receipt, inspectionAgency: (c.item && c.item.inspectionAgency) || null }, ecm);
      logger.info(`Bill upload: ${rows.filter((r) => r.uid).length} of the ${rows.length} bill document types found in ECM`, { bill: billRegNo, invoice: c.invoice && c.invoice.invoiceNumber });
      return { billRegNo, rows, problem: null, at };
    } catch (error) {
      const info = described(error);
      logger.warn(`Bill upload: the bill's documents could not be read from ECM: ${info.title}`, { code: error && error.code, detail: error && error.detail, cause: causeChain(error) });
      return { billRegNo, rows: null, problem: info.message, at };
    }
  }

  /** The notice when ECM holds none of the bill's documents: the user attaches them in IREPS. */
  function nothingInEcm(documents, c) {
    if (!documents.rows || documents.rows.some((r) => r.uid)) return null;
    return describeError(BILL_ERROR.NO_DOCUMENTS, { detail: `ECM has none of the bill's documents for invoice ${(c.invoice && c.invoice.invoiceNumber) || "?"} / PO ${c.receipt.poNo}. Attach them in IREPS yourself (see Finish in IREPS).` });
  }

  /** After a successful item save: the bill is shown as done while its documents are looked up in ECM. */
  async function doneWithDocuments(context) {
    await set({ step: "done", context, running: "documents", message: FINDING_DOCUMENTS, documents: null });
    const documents = await lookUpDocuments(context);
    return { step: "done", context, documents, error: nothingInEcm(documents, context) };
  }

  /** Run one step in the background; `work` returns the state patch of its success. */
  function run(step, message, work) {
    if (state.busy) return { started: false, error: describeError(BILL_ERROR.BUSY) };
    const before = state.step;
    holdWorker(async () => {
      await set({ busy: true, running: step, message, error: null });
      try {
        const patch = await work();
        await set({ busy: false, running: null, message: "", ...patch });
      } catch (error) {
        const info = described(error);
        if (!(error instanceof IrepsError)) logger.error(`Bill upload step ${step} failed`, error);
        else logger.warn(`Bill upload step ${step} stopped: ${info.title}`, { code: error.code, detail: error.detail, cause: causeChain(error) });
        // a failure after the draft bill was created keeps that bill on screen; one that changed what
        // is known about the bill (a write whose answer is missing) shows that
        if (error && error.billRegNo && error.context) await set({ busy: false, running: null, message: "", step: "item-error", context: error.context, error: info });
        else if (error && error.context) await set({ busy: false, running: null, message: "", step: before, context: error.context, error: info });
        else await set({ busy: false, running: null, message: "", step: before, error: info });
      } finally {
        try {
          onJobEnded();
        } catch (error) {
          logger.debug("Bill upload: the job-ended hook failed", error);
        }
      }
    });
    return { started: true };
  }

  function irepsDeps(panelTabId) {
    return { fetch: tabFetch(panelTabId), store };
  }

  const searchDeps = {
    searchRnote: (options) => searchRnote(options, { parseHtml: (html, o) => parseSearchPo(html, { ...o, criteria: "RNOTE" }) }),
    searchCrn: (options) => searchCrn(options, { parseHtml: (html, o) => parseSearchPo(html, { ...o, criteria: "CRN" }) })
  };

  const handlers = {
    [MESSAGE_TYPES.BILL_UPLOAD_GET_STATE]: async () => {
      await restore();
      return publicState();
    },

    [MESSAGE_TYPES.BILL_UPLOAD_RESET]: async () => {
      await restore();
      if (state.busy) return { ok: false, error: describeError(BILL_ERROR.BUSY) };
      await set({ ...IDLE });
      return { ok: true };
    },

    [MESSAGE_TYPES.BILL_UPLOAD_SEARCH]: async (msg) => {
      await restore();
      const poNo = typeof msg.poNo === "string" ? msg.poNo.trim() : "";
      return run("search", poNo ? `Searching R-Notes and CRNs of PO ${poNo}...` : "Searching R-Notes and CRNs of the last 180 days...", async () => {
        const found = await findBillableReceipts({ poNo }, searchDeps);
        logger.info(`Bill upload: ${found.receipts.length} receipts (${found.receipts.filter((r) => r.billable).length} billable)`, { poNo });
        return { ...IDLE, step: "receipts", poNo, receipts: found.receipts, warnings: found.warnings };
      });
    },

    [MESSAGE_TYPES.BILL_UPLOAD_PREPARE]: async (msg) => {
      await restore();
      const receipt = state.receipts.find((r) => r.key === msg.receiptKey);
      if (!receipt) return { started: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "That receipt is no longer listed" }) };
      const invoiceMode = ["manual", "file"].includes(msg.invoiceMode) ? msg.invoiceMode : "ecm";
      const file = msg.invoiceFile;
      if (invoiceMode === "file" && !(file && typeof file.name === "string" && Array.isArray(file.records) && file.records.length && file.records.length <= MAX_INVOICE_FILE_RECORDS)) {
        return { started: false, error: describeError(BILL_ERROR.FILE_INVALID, { detail: "Choose the JSON file first" }) };
      }
      return run("prepare", invoiceMode === "ecm" ? "Finding the invoice in ECM and reading the bill page in IREPS..." : "Reading the bill page in IREPS...", async () => {
        await assertIrepsTab(msg.panelTabId);
        const invoice = await invoiceForReceipt({ receipt, mode: invoiceMode, fields: msg.manualInvoice || {}, file: invoiceMode === "file" ? { name: file.name, records: file.records } : null });
        if (invoiceMode === "file") logger.info("Bill upload: invoice from JSON file", { file: file.name, invoice: invoice.invoiceNumber, po: receipt.poNo, poSr: receipt.poSr });
        const context = await prepareBill({ receipt, invoice, overrides: msg.overrides || {} }, irepsDeps(msg.panelTabId));
        // a bill DocLink created earlier for this receipt, with its item saved: its documents can still be uploaded
        let documents = null;
        if (itemSaved(context)) {
          await set({ message: FINDING_DOCUMENTS });
          documents = await lookUpDocuments(context);
        }
        return { step: "review", receiptKey: receipt.key, invoiceMode, invoice, context, documents };
      });
    },

    [MESSAGE_TYPES.BILL_UPLOAD_REVIEW]: async (msg) => {
      await restore();
      if (!state.context || state.step !== "review") return { started: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "Prepare the bill first" }) };
      return run("review", "Checking your changes...", async () => {
        await assertIrepsTab(msg.panelTabId);
        return { step: "review", context: await reviewBill(state.context, msg.overrides || {}, irepsDeps(msg.panelTabId)) };
      });
    },

    // "Start fresh": DocLink already created a bill for this receipt (an earlier try) and the
    // user wants to create a new one. Only DocLink's record is dropped; IREPS is not touched,
    // so the old bill's number stays on screen (bill.forgottenBills) for the user to delete it there.
    [MESSAGE_TYPES.BILL_UPLOAD_FORGET]: async () => {
      await restore();
      if (state.busy) return { ok: false, error: describeError(BILL_ERROR.BUSY) };
      if (!state.context || state.step !== "review") return { ok: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "Prepare the bill first" }) };
      let context;
      try {
        ({ context } = await forgetBill(state.context, { store }));
      } catch (error) {
        // a header whose creation IREPS has not confirmed is cleared only by "I checked in IREPS"
        if (error && error.context) await set({ context: error.context });
        return { ok: false, error: described(error) };
      }
      await set({ step: "review", context, documents: null, error: null });
      return { ok: true };
    },

    // After a write whose answer did not arrive: the user checked the bill in IREPS and confirms it,
    // so DocLink may send that step again. Only DocLink's record changes; IREPS is not touched.
    [MESSAGE_TYPES.BILL_UPLOAD_CONFIRM_CHECKED]: async (msg) => {
      await restore();
      if (state.busy) return { ok: false, error: describeError(BILL_ERROR.BUSY) };
      if (!state.context || !state.context.receipt) return { ok: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "Prepare the bill first" }) };
      if (msg.checked !== true) return { ok: false, error: describeError(BILL_ERROR.CHECKS_FAILED, { detail: "tick that you checked the bill in IREPS first" }) };
      try {
        const context = await confirmCheckedInIreps(state.context, { step: msg.step, at: msg.at }, { store });
        await set({ context, error: null });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: described(error) };
      }
    },

    [MESSAGE_TYPES.BILL_UPLOAD_CREATE]: async (msg) => {
      await restore();
      if (!state.context || state.step !== "review") return { started: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "Prepare the bill first" }) };
      if (msg.confirmed !== true) return { started: false, error: describeError(BILL_ERROR.CHECKS_FAILED, { detail: "confirm that the values are right first" }) };
      return run("create", "Creating the draft bill in IREPS...", async () => {
        await assertIrepsTab(msg.panelTabId);
        const { outcome, context } = await createDraftBill(state.context, { acknowledged: msg.acknowledged === true }, irepsDeps(msg.panelTabId));
        return outcome === "item-saved" ? doneWithDocuments(context) : { step: outcome, context };
      });
    },

    [MESSAGE_TYPES.BILL_UPLOAD_SAVE_ITEM]: async (msg) => {
      await restore();
      if (!state.context || !state.context.billRegNo || !["item-review", "item-error"].includes(state.step)) {
        return { started: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "There is no saved bill header waiting for its item" }) };
      }
      return run("item", "Saving the bill item in IREPS...", async () => {
        await assertIrepsTab(msg.panelTabId);
        const { outcome, context } = await saveItem(state.context, { acknowledged: msg.acknowledged === true }, irepsDeps(msg.panelTabId));
        return outcome === "item-saved" ? doneWithDocuments(context) : { step: outcome, context };
      });
    },

    // Step 5 again, when the lookup after the item save failed (ECM not reachable) or ECM has received
    // a document since. Reads ECM only; nothing is downloaded or saved locally.
    [MESSAGE_TYPES.BILL_UPLOAD_FIND_DOCUMENTS]: async () => {
      await restore();
      const c = state.context;
      if (!itemSaved(c)) return { started: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "The bill's documents are looked up once its item is saved" }) };
      const step = state.step;
      return run("documents", FINDING_DOCUMENTS, async () => {
        const documents = await lookUpDocuments(c);
        return { step, documents, error: nothingInEcm(documents, c) };
      });
    },

    // The ticked documents onto the draft bill, straight from ECM, one after the other: each signed by
    // the user in the IREPS signer, stored and registered in IREPS (bill-upload-service.js
    // signAndUploadDocuments, bill-document-upload.js).
    [MESSAGE_TYPES.BILL_UPLOAD_SIGN_UPLOAD]: async (msg) => {
      await restore();
      const c = state.context;
      const { billRegNo, dispatchNo } = billOf(c);
      if (!c || !billRegNo || !dispatchNo) {
        return { started: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "Documents can be added once the bill item is saved (IREPS needs the dispatch no.)" }) };
      }
      const list = state.documents;
      if (!list || !list.rows || list.billRegNo !== billRegNo) {
        return { started: false, error: describeError(BILL_ERROR.NOT_PREPARED, { detail: "DocLink has not found this bill's documents in ECM yet: click Look in ECM again" }) };
      }
      const kinds = new Set(Array.isArray(msg.kinds) ? msg.kinds.filter((k) => typeof k === "string") : []);
      const chosen = list.rows.filter((row) => row.uid && kinds.has(row.kind));
      if (!chosen.length) return { started: false, error: describeError(BILL_ERROR.DOC_INVALID, { detail: "Tick at least one document that is in ECM" }) };
      const step = state.step;
      return run("sign-upload", signUploadMessage({ phase: "ecm", document: chosen[0], index: 0, total: chosen.length }, billRegNo), async () => {
        await assertIrepsTab(msg.panelTabId);
        const bill = { billRegNo, dispatchNo, vendorCode: c.form.literals.vendorCode, thumbprint: c.form.certThumbprint, spmBillRegNo: c.form.literals.spmBillRegNo };
        const deps = {
          store,
          fetch: tabFetch(msg.panelTabId),
          signPdf: tabSignPdf(msg.panelTabId),
          saveFile: tabSaveFile(msg.panelTabId),
          fetchBillDocument: ecm.fetchBillDocument,
          // each document's outcome shows as soon as it is known, so a later failure keeps the ones before it
          onProgress: (event) => set({ message: event.phase === "done" ? state.message : signUploadMessage(event, billRegNo), documents: withResults(state.documents, event.results) })
        };
        try {
          const out = await signAndUploadDocuments(state.context, { bill, documents: chosen }, deps);
          const count = (status) => out.results.filter((r) => r.status === status).length;
          logger.info(`Bill upload: ${count("uploaded")} of ${chosen.length} documents uploaded to bill ${billRegNo}`, { skipped: count("skipped") });
          return { step, context: out.context, documents: withResults(state.documents, out.results) };
        } catch (error) {
          if (error && error.results) await set({ documents: withResults(state.documents, error.results) });
          throw error;
        }
      });
    }
  };
  // not a message handler (non-enumerable, so `...billUploadJob` leaves it out): the scheduler
  // starts no scheduled download while a bill step is running
  Object.defineProperty(handlers, "isBusy", { value: () => state.busy === true });
  return handlers;
}

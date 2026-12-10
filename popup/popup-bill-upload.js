/**
 * Bill upload view of the DocLink panel ("Upload Bill to IREPS"): a thin view over the
 * service worker's bill upload job (background/bill-upload-job.js). Every button sends one
 * BILL_UPLOAD_* request; the job answers { started } and reports progress and results as
 * BILL_UPLOAD_UPDATE with its whole public state, which render() draws:
 *
 *   1. Receipt   PO number -> R-NOTE / CRN receipts, billable ones selectable
 *   2. Invoice   from ECM, from a JSON file the user picks (invoice-file.js), or typed by hand
 *   3. Header    every value with its source, editable where DocLink can only derive it,
 *                the checks; "Create draft bill" only with no errors, warnings read and the
 *                values confirmed
 *   4. Bill      bill reg no., the item values and checks; "Save item details" when the item
 *                waits for the user
 *   5. Sign & upload  once the item is saved: the bill's documents in ECM, ticked; "Sign & upload
 *                to IREPS" takes each ticked one straight from ECM, the user signs it in the IREPS
 *                signer, and DocLink adds it to the bill (nothing is saved on this computer);
 *                then the steps left in IREPS
 *
 * When IREPS's answer to a write did not arrive, the step it belongs to shows what to check in
 * IREPS and stays stopped until the user confirms they checked (BILL_UPLOAD_CONFIRM_CHECKED).
 *
 * Built with textContent only; nothing from IREPS or ECM is inserted as HTML.
 */

import { MESSAGE_TYPES, describeError } from "../utils/messages.js";
import { parseInvoiceFile, invoiceFromFile, receiptInvoiceKey, MAX_INVOICE_FILE_BYTES } from "../services/bill-upload/invoice-file.js";

const $ = (id) => document.getElementById(id);

let ctx = null;
let state = null;
const el = {};

function bindElements() {
  Object.assign(el, {
    view: $("view-upload"),
    btnOpen: $("btn-upload"),
    btnBack: $("btn-bill-back"),
    po: $("bill-po"),
    btnSearch: $("btn-bill-search"),
    receipts: $("bill-receipts"),
    receiptWarnings: $("bill-receipt-warnings"),
    stepInvoice: $("bill-step-invoice"),
    modeRadios: Array.from(document.querySelectorAll('input[name="bill-invoice-mode"]')),
    manual: $("bill-manual"),
    fileBox: $("bill-file"),
    fileInput: $("bill-file-input"),
    fileStatus: $("bill-file-status"),
    invNumber: $("bill-inv-number"),
    invDate: $("bill-inv-date"),
    invAmount: $("bill-inv-amount"),
    invQty: $("bill-inv-qty"),
    invHsn: $("bill-inv-hsn"),
    invDivision: $("bill-inv-division"),
    invPlace: $("bill-inv-place"),
    btnPrepare: $("btn-bill-prepare"),
    stepReview: $("bill-step-review"),
    review: $("bill-review"),
    btnApply: $("btn-bill-apply"),
    forget: $("bill-forget"),
    forgetText: $("bill-forget-text"),
    forgetConfirm: $("bill-forget-confirm"),
    btnForget: $("btn-bill-forget"),
    checks: $("bill-checks"),
    ackRow: $("bill-ack-row"),
    ack: $("bill-ack"),
    confirm: $("bill-confirm"),
    btnCreate: $("btn-bill-create"),
    stepResult: $("bill-step-result"),
    result: $("bill-result"),
    resultTitle: $("bill-result-title"),
    resultText: $("bill-result-text"),
    itemReview: $("bill-item-review"),
    itemChecks: $("bill-item-checks"),
    itemAckRow: $("bill-item-ack-row"),
    itemAck: $("bill-item-ack"),
    btnSaveItem: $("btn-bill-save-item"),
    stepDocs: $("bill-step-docs"),
    docsHint: $("bill-docs-hint"),
    docs: $("bill-docs"),
    btnDocsAgain: $("btn-bill-docs-again"),
    btnSignUpload: $("btn-bill-sign-upload"),
    signHint: $("bill-sign-hint"),
    onIrepsTitle: $("bill-on-ireps-title"),
    onIreps: $("bill-on-ireps"),
    next: $("bill-next"),
    nextSteps: $("bill-next-steps"),
    progress: $("bill-progress"),
    progressMessage: $("bill-progress-message"),
    error: $("bill-error"),
    errorTitle: $("bill-error-title"),
    errorMessage: $("bill-error-message"),
    btnOpenIreps: $("btn-bill-open-ireps"),
    btnReset: $("btn-bill-reset")
  });
  buildUnknownBox();
}

/**
 * The "check IREPS first" box (review 3.1): what DocLink sent, why its answer is missing, what to
 * check in IREPS, and the confirmation that lets the step be sent again. Built here (textContent
 * only) and moved next to the step it stops.
 */
function buildUnknownBox() {
  const box = node("div", "bill-forget");
  box.hidden = true;
  const text = node("p", "bill-check bill-check-error");
  const label = node("label", "bill-confirm");
  const confirm = node("input");
  confirm.type = "checkbox";
  const confirmText = node("span");
  label.append(confirm, confirmText);
  const button = node("button", "btn btn-secondary");
  button.type = "button";
  button.disabled = true;
  box.append(text, label, button);
  confirm.addEventListener("change", () => {
    button.disabled = !state || state.busy || !confirm.checked;
  });
  button.addEventListener("click", confirmChecked);
  Object.assign(el, { unknown: box, unknownText: text, unknownConfirm: confirm, unknownConfirmText: confirmText, btnUnknown: button });
}

/** The receipt the user picked (radio), kept across re-renders. */
let selectedKey = null;
/** The receipt the typed invoice fields belong to: another receipt starts with empty fields (review 3.4). */
let manualFor = null;
/** The last draft bill shown: once a bill is created, the typed invoice fields are emptied. */
let shownBillRegNo = null;
/** The unconfirmed write the box shows ("step|at"), so its tick is cleared when another one appears. */
let shownUnknown = null;
/** The picked invoice file, { name, records }; kept for the next receipt after "Start over". */
let loadedFile = null;
let fileProblem = null;
/** The user's ticks in step 5 (document kind -> ticked), for the bill in `ticksFor`. */
let docTicks = new Map();
let ticksFor = null;

async function request(type, payload = {}) {
  const panelTabId = await ctx.currentPanelTabId();
  const response = await ctx.send(type, panelTabId === null ? payload : { ...payload, panelTabId });
  if (!response) {
    renderError(describeError("NO_BACKGROUND_RESPONSE", { detail: "no answer" }));
    return null;
  }
  if (response.started === false || response.ok === false) renderError(response.error);
  return response;
}

/* -------------------------------------------------------------------------- */
/* Rendering helpers                                                          */
/* -------------------------------------------------------------------------- */

function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function setBusy(button, busy) {
  button.classList.toggle("is-busy", busy);
}

function renderError(error) {
  if (!error) {
    el.error.hidden = true;
    return;
  }
  const described = error.title ? error : describeError(error.code || "UNKNOWN", error);
  el.errorTitle.textContent = described.title;
  el.errorMessage.textContent = described.message;
  el.error.classList.toggle("is-notice", described.notice === true);
  el.btnOpenIreps.hidden = described.connection !== "login";
  el.error.hidden = false;
  if (described.connection) ctx.setConnectionForError(described);
}

function renderChecks(list, checks) {
  list.replaceChildren();
  for (const c of checks || []) list.append(node("li", `bill-check bill-check-${c.level}`, `${c.level === "error" ? "Stop: " : "Check: "}${c.text}`));
  list.hidden = !(checks && checks.length);
}

/** One review row; editable rows get a select / input carrying data-key. */
function reviewRow(row, editable) {
  const dt = node("dt", null, row.label);
  const dd = node("dd");
  if (editable && row.editable === "select") {
    const select = node("select", "bill-edit");
    select.dataset.key = row.key;
    select.append(new Option("Choose...", ""));
    const current = row.raw !== undefined ? row.raw : row.value;
    for (const o of row.options || []) {
      const option = new Option(row.key === "stateOfSupply" ? `${o.value} ${o.label}` : o.label, o.value);
      if (o.value === current) option.selected = true;
      select.append(option);
    }
    select.dataset.initial = current || "";
    dd.append(select);
  } else if (editable && row.editable === "text") {
    const input = node("input", "bill-edit");
    input.type = "text";
    input.value = row.value || "";
    input.dataset.key = row.key;
    input.dataset.initial = row.value || "";
    if (row.maxLength) input.maxLength = row.maxLength;
    dd.append(input);
  } else {
    dd.append(node("span", "bill-value", row.value || "-"));
  }
  dd.append(node("span", "bill-source", row.source));
  return [dt, dd];
}

function renderReview(dl, rows, editable) {
  dl.replaceChildren();
  for (const row of rows || []) dl.append(...reviewRow(row, editable));
  dl.hidden = !(rows && rows.length);
}

function overridesFromForm() {
  const out = {};
  for (const input of el.review.querySelectorAll(".bill-edit")) {
    if (input.value !== input.dataset.initial) out[input.dataset.key] = input.value;
  }
  return out;
}

const RECEIPT_LABEL = { RNOTE: "R-Note", CRN: "CRN" };

function renderReceipts(s) {
  el.receipts.replaceChildren();
  for (const r of s.receipts) {
    const li = node("li", `bill-item${r.billable ? "" : " is-disabled"}`);
    const label = node("label");
    const radio = node("input");
    radio.type = "radio";
    radio.name = "bill-receipt";
    radio.value = r.key;
    radio.disabled = !r.billable || s.busy || s.step !== "receipts";
    radio.checked = r.key === (s.receiptKey || selectedKey);
    radio.addEventListener("change", () => {
      selectedKey = r.key;
      // an invoice typed for one receipt is never sent for another (review 3.4)
      if (manualFor !== null && manualFor !== r.key) clearManualInvoice();
      el.stepInvoice.hidden = false;
      renderFileStatus();
    });
    label.append(radio, node("span", "bill-item-title", `${RECEIPT_LABEL[r.source] || r.source} ${r.receiptNo || "-"} · PO ${r.poNo} / Sr. ${r.poSr}`));
    label.append(node("span", "bill-item-detail", [r.qtyText, r.receiptDate, r.roNo && r.roNo !== r.receiptNo ? `RO ${r.roNo}` : null, r.railway].filter(Boolean).join(" - ")));
    if (r.reason) label.append(node("span", "bill-item-note", r.reason));
    li.append(label);
    el.receipts.append(li);
  }
  el.receipts.hidden = s.receipts.length === 0;
  el.receiptWarnings.textContent = (s.warnings || []).join(" ");
  el.receiptWarnings.hidden = !(s.warnings && s.warnings.length);
}

/** How much the bill needs a document (documentNeed in bill-upload-service.js). */
const NEED_TEXT = { required: "needed", conditional: "needed for some inspections", optional: "if applicable", "not-needed": "not needed for this inspection" };
const NEED_NOTE = { conditional: " (if the inspection needs it)", optional: " (if applicable)" };
/** What a row of step 5 says about its document (documentState). */
const DOC_STATE = { "on-bill": "on the bill", ready: "in ECM", missing: "not in ECM", failed: "not uploaded", skipped: "not uploaded" };

/** IREPS's own upload of the receipt, on every bill once its item is saved. */
const SYSTEM_UPLOAD = /SYSTEM UPLOAD/i;
const sameText = (a, b) => String(a || "").replace(/\s+/g, " ").trim().toUpperCase() === String(b || "").replace(/\s+/g, " ").trim().toUpperCase();
const isNeeded = (row) => row.need === "required" || row.need === "conditional";

/** The write whose answer did not arrive ({ step, at, text, confirm, button }), or null. */
const unknownOf = (s) => (s && s.bill && s.bill.unknown) || null;

/** Step 5 and "Finish in IREPS" show once the item is saved: IREPS takes documents only then (it needs the dispatch no.). */
const itemSavedIn = (s) => Boolean(s && s.bill && s.bill.billRegNo && s.bill.dispatchNo);

/** The bill's documents in ECM ({ billRegNo, rows, problem }), when the list is this bill's. */
function documentsOf(s) {
  const list = s && s.documents;
  return list && s.bill && list.billRegNo === s.bill.billRegNo ? list : null;
}

/**
 * What is on the bill now, without IREPS's own receipt upload: IREPS's list from its last answer and
 * what DocLink added (its record, kept when the browser was closed). The same lists as
 * descriptionsOnBill in bill-upload-service.js, which never sends a document that is on the bill.
 * @returns {string[]} the descriptions (a file name when IREPS gave none)
 */
function onBillNow(bill) {
  const out = [];
  for (const d of [...(bill.documentsOnBill || []), ...((bill.existing && bill.existing.documents) || [])]) {
    const text = d.description || d.fileName;
    if (text && !SYSTEM_UPLOAD.test(text) && !out.some((t) => sameText(t, text))) out.push(text);
  }
  return out;
}

/** "on-bill" | "ready" (in ECM) | "missing" (not in ECM) | "failed" | "skipped" (the last Sign & upload's outcome) */
function documentState(row, onBill) {
  // uploaded in this run: IREPS's new list reaches the panel only when the run ends
  if ((row.result && row.result.status === "uploaded") || onBill.some((t) => sameText(t, row.fileDesc))) return "on-bill";
  if (!row.uid) return "missing";
  if (row.result && row.result.status !== "uploaded") return row.result.status;
  return "ready";
}

const canTick = (state) => state !== "on-bill" && state !== "missing";

/** The user's tick, else ticked unless this inspection does not need the document or IREPS could not take its file. */
function isTicked(row, onBill) {
  const st = documentState(row, onBill);
  if (!canTick(st)) return false;
  if (docTicks.has(row.kind)) return docTicks.get(row.kind);
  return row.need !== "not-needed" && st !== "skipped";
}

/** The ticked documents' kinds, in the list's order. */
function tickedKinds(s) {
  const list = documentsOf(s);
  if (!list || !list.rows) return [];
  const onBill = onBillNow(s.bill);
  return list.rows.filter((row) => isTicked(row, onBill)).map((row) => row.kind);
}

function updateSignButton() {
  const s = state;
  const n = tickedKinds(s).length;
  el.btnSignUpload.disabled = !s || s.busy || Boolean(unknownOf(s)) || n === 0;
  el.signHint.textContent = n
    ? `The IREPS signer opens for each of the ${n} ticked document${n === 1 ? "" : "s"}: select your DSC and enter the PIN each time. Keep the IREPS tab open on its page until DocLink is done.`
    : "Tick the documents to add to the bill.";
}

/** One document of step 5: its tick, what it is in IREPS, and why it cannot be uploaded when it cannot. */
function documentRow(row, onBill, s) {
  const st = documentState(row, onBill);
  const look = st === "missing" && !isNeeded(row) ? "absent" : st;
  const li = node("li", `bill-item bill-doc-${look}${canTick(st) ? "" : " is-disabled"}`);
  const label = node("label");
  const box = node("input");
  box.type = "checkbox";
  box.value = row.kind;
  box.checked = isTicked(row, onBill);
  box.disabled = !canTick(st) || s.busy || Boolean(unknownOf(s));
  box.addEventListener("change", () => {
    docTicks.set(row.kind, box.checked);
    updateSignButton();
  });
  label.append(box, node("span", "bill-item-title", `${row.label} - ${DOC_STATE[st]}`));
  label.append(node("span", "bill-item-detail", `Description in IREPS: ${row.fileDesc} (${NEED_TEXT[row.need] || row.need})`));
  let note = null;
  if (st === "failed" || st === "skipped") note = row.result.note;
  else if (st === "missing" && isNeeded(row)) note = "Attach it in IREPS yourself (see Finish in IREPS).";
  else if (canTick(st) && row.others) note = `${row.others} older ${row.label} document${row.others === 1 ? " is" : "s are"} in ECM; DocLink takes the newest.`;
  if (note) label.append(node("span", "bill-item-note", note));
  li.append(label);
  return li;
}

/** Step 5: the bill's documents in ECM with their ticks, Sign & upload, and what IREPS lists on the bill. */
function renderDocuments(s) {
  const bill = s.bill;
  if (ticksFor !== bill.billRegNo) {
    docTicks = new Map();
    ticksFor = bill.billRegNo;
  }
  const list = documentsOf(s);
  const rows = (list && list.rows) || [];
  const onBill = onBillNow(bill);
  el.docs.replaceChildren(...rows.map((row) => documentRow(row, onBill, s)));
  el.docs.hidden = rows.length === 0;

  if (s.busy && s.running === "documents") el.docsHint.textContent = "Finding the bill's documents in ECM...";
  else if (list && list.problem) el.docsHint.textContent = `DocLink could not read the bill's documents from ECM: ${list.problem}`;
  else if (!list) el.docsHint.textContent = "DocLink has not looked for this bill's documents in ECM yet.";
  else el.docsHint.textContent = `DocLink takes the ticked documents from ECM and adds them to draft bill ${bill.billRegNo} (dispatch no. ${bill.dispatchNo}). Nothing is saved on this computer.`;
  // ECM again: when it could not be read, or a needed document was not in it
  const neededMissing = rows.some((row) => documentState(row, onBill) === "missing" && isNeeded(row));
  el.btnDocsAgain.hidden = s.busy || Boolean(list && list.rows && !neededMissing);
  el.btnDocsAgain.textContent = list ? "Look in ECM again" : "Find the bill's documents in ECM";

  const open = rows.filter((row) => canTick(documentState(row, onBill)));
  const uploading = Boolean(s.busy && s.running === "sign-upload");
  el.btnSignUpload.hidden = open.length === 0;
  // while it runs, the progress line says which document the signer is waiting for
  el.signHint.hidden = open.length === 0 || uploading;
  setBusy(el.btnSignUpload, uploading);
  updateSignButton();

  // what IREPS lists on the bill: its answer to the item save or to the last upload
  const docs = bill.documentsOnBill || [];
  el.onIreps.replaceChildren();
  for (const d of docs) {
    const li = node("li", "bill-item");
    li.append(node("span", "bill-item-title", `${d.description || "-"}: ${d.fileName}`));
    li.append(node("span", "bill-item-detail", [d.uploadedAt, d.uploadedBy].filter(Boolean).join(" - ")));
    el.onIreps.append(li);
  }
  // IREPS's new list arrives with the run's end: until then the rows above say what was added
  el.onIreps.hidden = docs.length === 0 || uploading;
  el.onIrepsTitle.hidden = el.onIreps.hidden;
  el.onIrepsTitle.textContent = `On bill ${bill.billRegNo} in IREPS now:`;
}

const receiptSearchIn = (r) => (r.source === "CRN" ? "PO Search > Consignment Receipt Note (CRN)" : "PO Search > Receipt Note (R-NOTE)");

/**
 * The "Finish in IREPS" steps, built from the documents' actual states (review L13): what is on the
 * bill already (the receipt IREPS attached, every document DocLink uploaded) is not asked for again,
 * and a document the bill may need that is not on it (not uploaded yet, refused, or not in ECM) is
 * named with its description, so the user can attach it in IREPS. Pure (no DOM), exported for the tests.
 * @param {object} s  the job's public state (bill-upload-job.js publicState), item saved
 * @returns {string[]}
 */
export function finishSteps(s) {
  const bill = s.bill;
  const r = bill.receipt;
  const steps = [`In IREPS open ${receiptSearchIn(r)} for PO ${r.poNo} and click bill ${bill.billRegNo} (View / Sign & Submit Draft Supplier Bill), or open it from the PO's Bills for Pay tab.`];
  const onBill = onBillNow(bill);
  if (onBill.length) steps.push(`Already on the bill, so don't attach ${onBill.length === 1 ? "it" : "them"} again: ${onBill.join(", ")}.`);
  const list = documentsOf(s);
  if (!list || !list.rows) {
    steps.push(`${onBill.length ? "Attach every other document the bill needs" : "Attach each document the bill needs"}: type its description, click Select File, pick the file and sign it with your DSC.`);
  } else {
    const open = list.rows.filter((d) => d.need !== "not-needed" && documentState(d, onBill) !== "on-bill");
    // an ECM file IREPS cannot take (not a PDF, 8 MB or more) is skipped by every upload: it needs the user's own copy
    const unusable = (d) => documentState(d, onBill) === "skipped";
    const inEcm = open.filter((d) => d.uid && !unusable(d));
    const ownCopy = open.filter((d) => (!d.uid && isNeeded(d)) || unusable(d));
    if (inEcm.length) {
      const them = inEcm.length === 1 ? "it" : "them";
      // the list above shows each one's description
      steps.push(`Not on the bill yet: ${inEcm.map((d) => `${d.label}${NEED_NOTE[d.need] || ""}`).join("; ")}. Upload ${them} with Sign & upload to IREPS above, or attach ${them} in IREPS yourself with the description shown above.`);
    }
    if (ownCopy.length) {
      const named = (d) => `${d.label}${NEED_NOTE[d.need] || ""}, description "${d.fileDesc}"`;
      steps.push(`Attach your own copy of what DocLink cannot take from ECM (type the description, click Select File, pick the file and sign it with your DSC): ${ownCopy.map(named).join("; ")}.`);
    }
    if (!inEcm.length && !ownCopy.length) steps.push("Every document DocLink found in ECM is on the bill already.");
  }
  steps.push("Click Generate Preview and check every value against the invoice.");
  steps.push("Click Sign & Submit Bill, select your DSC and enter the PIN.");
  for (const b of bill.forgottenBills || []) {
    steps.push(`Draft bill ${b.billRegNo}, which DocLink forgot when you chose Start fresh, is still in IREPS: delete it from the PO's Bills for Pay tab if you no longer need it.`);
  }
  return steps;
}

function renderNextSteps(s) {
  const done = itemSavedIn(s);
  // while ECM is read or documents are uploaded the list changes: the progress line comes right after step 5
  el.next.hidden = !done || Boolean(s.busy);
  if (el.next.hidden) return;
  el.nextSteps.replaceChildren(...finishSteps(s).map((t) => node("li", null, t)));
}

/**
 * The "Start fresh" box (review M26). Before: what forgetting the earlier bill means. After: that
 * the forgotten draft is still in IREPS and where to find it, since DocLink no longer tracks it.
 * Pure (no DOM), exported for the tests.
 * @param {object|null} bill  the job's public bill state
 * @returns {{ text: string, offer: boolean }|null}  offer: show the confirmation and the button
 */
export function startFreshText(bill) {
  if (!bill || !bill.receipt) return null;
  const r = bill.receipt;
  const findIt = `find it on the PO's Bills for Pay tab (or under ${receiptSearchIn(r)} for PO ${r.poNo}) and delete it there if you no longer need it`;
  // a header whose creation IREPS has not confirmed has no number: the "check IREPS first" box handles it
  if (bill.existing && bill.existing.billRegNo) {
    const no = bill.existing.billRegNo;
    return {
      offer: true,
      text: `An earlier try already created draft bill ${no} in IREPS for this receipt. To start again, DocLink can forget that bill and let you create a new one. Bill ${no} stays in IREPS, because DocLink never deletes a bill: ${findIt}.`
    };
  }
  const forgotten = (bill.forgottenBills || []).map((b) => b.billRegNo);
  if (!forgotten.length) return null;
  return {
    offer: false,
    text: `DocLink forgot draft bill ${forgotten.join(", ")}, so you can create a new bill for this receipt. The old draft is still in IREPS: ${findIt}.`
  };
}

function updateCreateButton() {
  const s = state;
  if (!s || !s.bill || !s.bill.header) return;
  const checks = s.bill.header.checks || [];
  const errors = checks.some((c) => c.level === "error");
  const warnings = checks.some((c) => c.level === "warning");
  const edited = Object.keys(overridesFromForm()).length > 0;
  el.btnApply.hidden = !edited;
  el.btnCreate.disabled = s.busy || s.step !== "review" || errors || edited || !el.confirm.checked || (warnings && !el.ack.checked);
}

function updateItemButton() {
  const s = state;
  const checks = (s && s.bill && s.bill.item && s.bill.item.checks) || [];
  const warnings = checks.some((c) => c.level === "warning");
  el.btnSaveItem.disabled = !s || s.busy || Boolean(unknownOf(s)) || (warnings && !el.itemAck.checked);
}

/** Next to the step it stops: the header's Create, the item's Save, the documents' Sign & upload. */
function unknownAnchor(u) {
  if (u.step === "document" && !el.stepDocs.hidden) return el.btnSignUpload;
  if (u.step !== "header" && !el.stepResult.hidden) return el.itemAckRow;
  if (!el.stepReview.hidden) return el.ackRow;
  return el.progress;
}

function renderUnknown(s, failed) {
  const u = unknownOf(s);
  el.unknown.hidden = !u;
  if (!u) {
    shownUnknown = null;
    el.unknownConfirm.checked = false;
    return;
  }
  const anchor = unknownAnchor(u);
  if (el.unknown.nextSibling !== anchor) anchor.parentElement.insertBefore(el.unknown, anchor);
  const id = `${u.step}|${u.at}`;
  if (shownUnknown !== id || failed) el.unknownConfirm.checked = false;
  shownUnknown = id;
  el.unknownText.textContent = u.text;
  el.unknownConfirmText.textContent = u.confirm;
  el.btnUnknown.textContent = u.button;
  el.unknownConfirm.disabled = s.busy;
  el.btnUnknown.disabled = s.busy || !el.unknownConfirm.checked;
}

function clearManualInvoice() {
  for (const input of [el.invNumber, el.invDate, el.invAmount, el.invQty, el.invHsn, el.invPlace]) input.value = "";
  el.invDivision.value = "";
  manualFor = null;
}

/* -------------------------------------------------------------------------- */
/* render(state)                                                              */
/* -------------------------------------------------------------------------- */

function render(s) {
  if (!s) return;
  const previousStep = state && state.step;
  // a step that just failed: every tick is given again for what is shown now (review 3.1)
  const failed = Boolean(state && state.busy && !s.busy && s.error);
  state = s;
  const steps = ["receipts", "review", "item-review", "item-blocked", "item-error", "done"];
  const at = (name) => steps.indexOf(s.step) >= steps.indexOf(name) && s.step !== "idle";

  // 1. receipts
  if (s.poNo && document.activeElement !== el.po) el.po.value = s.poNo;
  setBusy(el.btnSearch, s.busy && s.step === "idle");
  el.btnSearch.disabled = s.busy || at("review");
  renderReceipts(s);

  // 2. invoice
  if (s.step === "idle") selectedKey = null;
  el.stepInvoice.hidden = !(s.step === "receipts" ? selectedKey : at("review"));
  for (const r of el.modeRadios) r.disabled = s.busy || s.step !== "receipts";
  showModeFields();
  el.fileInput.disabled = s.busy || s.step !== "receipts";
  renderFileStatus();
  el.btnPrepare.disabled = s.busy || s.step !== "receipts";
  setBusy(el.btnPrepare, s.busy && s.step === "receipts");

  // 3. review
  const bill = s.bill;
  // once a draft bill exists, the invoice typed for it is not offered for the next one (review 3.4)
  const billRegNoShown = (bill && bill.billRegNo) || null;
  if (billRegNoShown && billRegNoShown !== shownBillRegNo) clearManualInvoice();
  shownBillRegNo = billRegNoShown;
  el.stepReview.hidden = !(bill && bill.header);
  if (bill && bill.header) {
    renderReview(el.review, bill.header.review, s.step === "review" && !s.busy);
    renderChecks(el.checks, bill.header.checks);
    el.ackRow.hidden = !bill.header.checks.some((c) => c.level === "warning") || s.step !== "review";
    if (previousStep !== "review" || s.step !== "review" || failed) {
      el.confirm.checked = false;
      el.ack.checked = false;
    }
    el.confirm.disabled = s.step !== "review" || s.busy;
    el.btnCreate.hidden = s.step !== "review";
    el.confirm.parentElement.hidden = s.step !== "review";
    setBusy(el.btnCreate, s.busy && s.step === "review");
    updateCreateButton();
  }

  // 3b. an earlier try already created a bill for this receipt -> offer to start fresh; once
  // forgotten, the box says where that bill is in IREPS
  const fresh = s.step === "review" ? startFreshText(bill) : null;
  el.forget.hidden = !fresh;
  if (fresh) {
    el.forgetText.textContent = fresh.text;
    el.forgetConfirm.parentElement.hidden = !fresh.offer;
    el.btnForget.hidden = !fresh.offer;
    if (previousStep !== "review" || !fresh.offer || failed) el.forgetConfirm.checked = false;
    el.forgetConfirm.disabled = s.busy;
    el.btnForget.disabled = s.busy || !el.forgetConfirm.checked;
  } else {
    el.forgetConfirm.checked = false;
  }

  // 4. bill in IREPS
  const billRegNo = bill && bill.billRegNo;
  const showResult = Boolean(billRegNo) && at("item-review");
  el.stepResult.hidden = !showResult;
  if (showResult) {
    const item = bill.item;
    el.result.className = `result ${s.step === "done" ? "result-success" : "result-error is-notice"}`;
    if (s.step === "done") {
      el.resultTitle.textContent = `Draft bill ${billRegNo} created in IREPS`;
      el.resultText.textContent = `Header and item are saved${bill.dispatchNo ? ` (dispatch no. ${bill.dispatchNo})` : ""}. IREPS attached the receipt itself. The bill is NOT submitted yet: sign and upload its documents below, then submit it in IREPS.`;
    } else if (s.step === "item-review") {
      el.resultTitle.textContent = `Draft bill ${billRegNo} created - item not saved yet`;
      el.resultText.textContent = "Check the item values and warnings below, then save the item.";
    } else if (s.step === "item-blocked") {
      el.resultTitle.textContent = `Draft bill ${billRegNo} created - item NOT saved`;
      el.resultText.textContent = "A check below stops DocLink from saving the item. Fill the item in IREPS yourself (open the draft bill), or delete the draft from the PO's Bills for Pay.";
    } else if (unknownOf(s) && unknownOf(s).step === "item") {
      el.resultTitle.textContent = `Draft bill ${billRegNo} created - item not confirmed`;
      el.resultText.textContent = "DocLink sent the item, but IREPS's answer did not arrive, so DocLink does not know whether IREPS saved it. Check the bill in IREPS before you save the item again (see below).";
    } else {
      el.resultTitle.textContent = `Draft bill ${billRegNo} created - item NOT saved`;
      el.resultText.textContent = "Saving the item failed (see the message below). You can try again, or finish the item in IREPS.";
    }
    renderReview(el.itemReview, item ? item.review : [], false);
    renderChecks(el.itemChecks, item ? item.checks : []);
    const canSave = s.step === "item-review" || s.step === "item-error";
    el.btnSaveItem.hidden = !canSave;
    el.itemAckRow.hidden = !(canSave && item && item.checks.some((c) => c.level === "warning"));
    if (previousStep !== s.step || failed) el.itemAck.checked = false;
    setBusy(el.btnSaveItem, s.busy && canSave);
    updateItemButton();
  }

  // 5. sign & upload the bill's documents from ECM, once the item is saved
  el.stepDocs.hidden = !itemSavedIn(s);
  if (!el.stepDocs.hidden) renderDocuments(s);
  renderNextSteps(s);
  renderUnknown(s, failed);

  // progress / error
  el.progress.hidden = !s.busy;
  el.progressMessage.textContent = s.message || "";
  renderError(s.error);
  el.btnReset.disabled = s.busy;
  if (s.busy) ctx.setConnection("connected", "Connected");
}

function currentInvoiceMode() {
  const checked = el.modeRadios.find((r) => r.checked);
  return checked ? checked.value : "ecm";
}

function showModeFields() {
  const mode = currentInvoiceMode();
  el.manual.hidden = mode !== "manual";
  el.fileBox.hidden = mode !== "file";
}

/** What the picked file holds, and which of its invoices the selected receipt would use. */
function renderFileStatus() {
  if (fileProblem) {
    el.fileStatus.textContent = fileProblem;
    return;
  }
  if (!loadedFile) {
    el.fileStatus.textContent = "Choose the file with the invoices. It is read here, when you pick it; nothing is sent to IREPS before Prepare.";
    return;
  }
  const count = `Loaded ${loadedFile.name} (${loadedFile.loadedAt}): ${loadedFile.records.length} invoice${loadedFile.records.length === 1 ? "" : "s"}. Edited it? Choose it again.`;
  const key = (state && state.receiptKey) || selectedKey;
  const receipt = key && state ? state.receipts.find((r) => r.key === key) : null;
  if (!receipt) {
    el.fileStatus.textContent = `${count} Choose a receipt to see its invoice.`;
    return;
  }
  try {
    const invoice = invoiceFromFile(loadedFile, receiptInvoiceKey(receipt));
    el.fileStatus.textContent = `${count} This receipt: invoice ${invoice.invoiceNumber}${invoice.amount !== undefined ? `, amount ${invoice.amount}` : ""}.`;
  } catch (error) {
    el.fileStatus.textContent = `${count} ${(error && error.detail) || (error && error.message) || "No invoice for this receipt"}.`;
  }
}

async function loadInvoiceFile() {
  const file = el.fileInput.files && el.fileInput.files[0];
  if (file) {
    // a cancelled picker leaves the loaded file as it was
    loadedFile = null;
    fileProblem = null;
    try {
      if (file.size > MAX_INVOICE_FILE_BYTES) throw new Error(`${file.name} is larger than 1 MB`);
      loadedFile = { ...parseInvoiceFile(await file.text(), file.name), loadedAt: new Date().toLocaleTimeString() };
    } catch (error) {
      fileProblem = (error && error.detail) || (error && error.message) || "The file could not be read";
    }
    // Chrome fires no "change" when the same file is picked again, so an edited file would
    // never be re-read: clear the input (the status line names the loaded file instead).
    el.fileInput.value = "";
  }
  renderFileStatus();
}

/* -------------------------------------------------------------------------- */
/* Actions                                                                    */
/* -------------------------------------------------------------------------- */

async function search() {
  renderError(null);
  selectedKey = null;
  await request(MESSAGE_TYPES.BILL_UPLOAD_SEARCH, { poNo: el.po.value.trim() });
}

function manualInvoiceFields() {
  const date = el.invDate.value; // yyyy-mm-dd
  return {
    invoiceNumber: el.invNumber.value.trim(),
    invoiceDate: date,
    amount: el.invAmount.value.replace(/,/g, "").trim(),
    quantity: el.invQty.value.trim(),
    hsn: el.invHsn.value.trim(),
    division: el.invDivision.value,
    supplyPlace: el.invPlace.value.trim()
  };
}

async function prepare() {
  renderError(null);
  const radio = el.receipts.querySelector('input[name="bill-receipt"]:checked');
  const receiptKey = radio ? radio.value : selectedKey;
  if (!receiptKey) {
    renderError(describeError("BILL_NOT_PREPARED", { detail: "Choose a receipt first" }));
    return;
  }
  const invoiceMode = currentInvoiceMode();
  if (invoiceMode === "file" && !loadedFile) {
    renderError(describeError("BILL_FILE_INVALID", { detail: fileProblem || "Choose the JSON file first" }));
    return;
  }
  if (invoiceMode === "manual") manualFor = receiptKey;
  await request(MESSAGE_TYPES.BILL_UPLOAD_PREPARE, {
    receiptKey,
    invoiceMode,
    manualInvoice: invoiceMode === "manual" ? manualInvoiceFields() : null,
    invoiceFile: invoiceMode === "file" ? loadedFile : null
  });
}

async function applyChanges() {
  renderError(null);
  await request(MESSAGE_TYPES.BILL_UPLOAD_REVIEW, { overrides: overridesFromForm() });
}

async function create() {
  renderError(null);
  await request(MESSAGE_TYPES.BILL_UPLOAD_CREATE, { confirmed: el.confirm.checked, acknowledged: el.ack.checked });
}

async function saveItemDetails() {
  renderError(null);
  await request(MESSAGE_TYPES.BILL_UPLOAD_SAVE_ITEM, { acknowledged: el.itemAck.checked });
}

async function findDocuments() {
  renderError(null);
  await request(MESSAGE_TYPES.BILL_UPLOAD_FIND_DOCUMENTS);
}

/** The ticked documents, straight from ECM onto the bill: the IREPS signer opens for each one. */
async function signAndUpload() {
  renderError(null);
  const kinds = tickedKinds(state);
  if (!kinds.length) return;
  await request(MESSAGE_TYPES.BILL_UPLOAD_SIGN_UPLOAD, { kinds });
}

async function forget() {
  renderError(null);
  const response = await request(MESSAGE_TYPES.BILL_UPLOAD_FORGET);
  if (response && response.ok !== false) {
    el.forgetConfirm.checked = false;
    render(await ctx.send(MESSAGE_TYPES.BILL_UPLOAD_GET_STATE));
  }
}

/** The user checked the bill in IREPS after a write's answer did not arrive (review 3.1). */
async function confirmChecked() {
  renderError(null);
  const u = unknownOf(state);
  if (!u) return;
  const response = await request(MESSAGE_TYPES.BILL_UPLOAD_CONFIRM_CHECKED, { step: u.step, at: u.at, checked: el.unknownConfirm.checked });
  if (response && response.ok !== false) {
    el.unknownConfirm.checked = false;
    render(await ctx.send(MESSAGE_TYPES.BILL_UPLOAD_GET_STATE));
  }
}

async function reset() {
  renderError(null);
  selectedKey = null;
  el.po.value = "";
  const response = await request(MESSAGE_TYPES.BILL_UPLOAD_RESET);
  if (response && response.ok !== false) render(await ctx.send(MESSAGE_TYPES.BILL_UPLOAD_GET_STATE));
}

/* -------------------------------------------------------------------------- */
/* Public                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * @param {{ send: Function, showView: Function, setConnection: Function, setConnectionForError: Function, currentPanelTabId: () => Promise<number|null> }} context
 */
export function initBillUpload(context) {
  ctx = context;
  bindElements();
  el.btnOpen.addEventListener("click", async () => {
    ctx.showView("upload");
    render(await ctx.send(MESSAGE_TYPES.BILL_UPLOAD_GET_STATE));
  });
  el.btnBack.addEventListener("click", () => ctx.showView("main"));
  el.btnSearch.addEventListener("click", search);
  el.po.addEventListener("keydown", (event) => {
    if (event.key === "Enter") search();
  });
  for (const r of el.modeRadios) r.addEventListener("change", showModeFields);
  // the typed invoice belongs to the receipt chosen while it was typed
  el.manual.addEventListener("input", () => {
    manualFor = selectedKey || (state && state.receiptKey) || manualFor;
  });
  el.fileInput.addEventListener("change", loadInvoiceFile);
  el.btnPrepare.addEventListener("click", prepare);
  el.review.addEventListener("input", updateCreateButton);
  el.review.addEventListener("change", updateCreateButton);
  el.btnApply.addEventListener("click", applyChanges);
  el.forgetConfirm.addEventListener("change", () => {
    el.btnForget.disabled = !state || state.busy || !el.forgetConfirm.checked;
  });
  el.btnForget.addEventListener("click", forget);
  el.confirm.addEventListener("change", updateCreateButton);
  el.ack.addEventListener("change", updateCreateButton);
  el.btnCreate.addEventListener("click", create);
  el.itemAck.addEventListener("change", updateItemButton);
  el.btnSaveItem.addEventListener("click", saveItemDetails);
  el.btnDocsAgain.addEventListener("click", findDocuments);
  el.btnSignUpload.addEventListener("click", signAndUpload);
  el.btnOpenIreps.addEventListener("click", () => ctx.send(MESSAGE_TYPES.OPEN_IREPS));
  el.btnReset.addEventListener("click", reset);
}

/** Broadcasts from the service worker; true when handled. */
export function handleBillUploadMessage(message) {
  if (message.type !== MESSAGE_TYPES.BILL_UPLOAD_UPDATE) return false;
  render(message.state);
  return true;
}

/** On panel open: show a bill upload that is running or waiting for the user. */
export async function restoreBillUpload() {
  const s = await ctx.send(MESSAGE_TYPES.BILL_UPLOAD_GET_STATE);
  if (!s || s.step === undefined) return false;
  render(s);
  if (s.busy || ["review", "item-review", "item-error"].includes(s.step)) {
    ctx.showView("upload");
    return true;
  }
  return false;
}

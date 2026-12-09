/**
 * Runs DocLink's real bill upload code against the mock IREPS screens and prints, for every test
 * receipt, what IREPS received against what was expected:
 *
 *   node test/mock/bill-flow-check.mjs
 *
 * It starts its own mock on another port, so a mock you have open is not affected. The code under
 * test is services/bill-upload/ (invoiceForReceipt, prepareBill, createDraftBill) with the invoices
 * from the mock, the way the service worker runs it. A receipt stopped before the write is also
 * offered to createDraftBill, which must refuse it. The expected values come from the mock's field
 * check, which doesn't use DocLink's code.
 *
 * First, a lost answer (review 3.1): the mock saves a draft bill and then answers HTTP 503. DocLink
 * must report that IREPS may have saved it, refuse a second Create without sending anything, and
 * the mock must hold exactly one draft. The mock is reset before the receipts above run.
 *
 * Then step 5 for every bill whose item was saved: the bill's documents in the mock's ECM
 * (listBillDocuments) and the ones the panel ticks by default, signed and uploaded straight from
 * ECM (signAndUploadDocuments). The mock has no signer, so this script answers for it with the
 * unsigned PDF; save.php gets the multipart form the IREPS tab sends (background/bill-tab-request.js).
 * Every document must end up on the mock's bill, with its IREPS description.
 *
 * Not covered here, because they need a browser: the R-NOTE / CRN search parsers, the side panel,
 * sending from the IREPS tab and the real signer. TESTING.md C9 covers those by hand.
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { invoiceForReceipt, prepareBill, createDraftBill, receiptKey, listBillDocuments, signAndUploadDocuments } from "../../services/bill-upload/bill-upload-service.js";
import { findBillDocuments } from "../../services/bill-upload/ecm-invoice.js";
import { BILL_ERROR } from "../../services/bill-upload/bill-upload-api.js";
import { createBillStore, memoryStorageArea } from "../../services/bill-upload/bill-upload-store.js";
import { loadIrepsConfig } from "../../services/ireps-api.js";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.BILL_CHECK_PORT || 8799);
const BASE = `http://localhost:${PORT}`;
const TODAY = new Date(Date.UTC(2026, 10, 6));

/** The receipts, as DocLink's search would give them, and what each test expects. */
const CASES = [
  { name: "Normal stock bill (IGST, TPI)", source: "RNOTE", rly: "11", poKey: "1000001", poNo: "11260000100001", roNo: "48300000001", receiptNo: "4800000001", qty: 87, expect: "item-saved" },
  { name: "Long place of supply (CONSG)", source: "RNOTE", rly: "05", poKey: "1000004", poNo: "05260000100004", roNo: "44000000004", receiptNo: "4400000004", qty: 15, expect: "item-saved", warnings: true },
  { name: "Same-state bill (CGST + SGST)", source: "RNOTE", rly: "06", poKey: "1000005", poNo: "06260000100005", roNo: "33300000005", receiptNo: "3300000005", qty: 20, expect: "item-saved" },
  { name: "Non-stock bill through a CRN", source: "CRN", rly: "12", poKey: "1000006", poNo: "12260000100006", roNo: "013809-26-20009", receiptNo: "013809-26-20009", qty: 100, expect: "item-saved" },
  { name: "Invoice amount does not match", source: "RNOTE", rly: "13", poKey: "1000007", poNo: "13260000100007", roNo: "77700000007", receiptNo: "7700000007", qty: 10, expect: "stopped-before-write" },
  { name: "Bad HSN code", source: "RNOTE", rly: "04", poKey: "1000008", poNo: "04260000100008", roNo: "88800000008", receiptNo: "8800000008", qty: 5, expect: "stopped-before-write" }
];

function startMock() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(here, "mock-ireps-server.mjs")], { env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "inherit"] });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`the mock exited early (code ${code})`)));
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("listening")) resolve(child);
    });
  });
}

async function login() {
  const response = await fetch(`${BASE}/login`, { method: "POST", redirect: "manual" });
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

function receiptOf(c) {
  const receipt = { source: c.source, poNo: c.poNo, poSr: "001", receiptNo: c.receiptNo, roNo: c.roNo, qty: c.qty, billClaim: { rly: c.rly, poKey: c.poKey }, billable: true, reason: null };
  return { ...receipt, key: receiptKey(receipt) };
}

async function runCase(c, cookie, invoices, store) {
  const deps = { fetch: (url, init = {}) => fetch(url, { ...init, headers: { ...(init.headers || {}), Cookie: cookie } }), store, today: TODAY };
  const receipt = receiptOf(c);
  let invoice;
  try {
    invoice = await invoiceForReceipt({ receipt, mode: "file", file: { name: "mock-invoices.json", records: invoices } });
  } catch (error) {
    // the invoice itself is refused before IREPS is read (missing field, bad HSN code)
    if (error && error.code === BILL_ERROR.INVOICE_INVALID) return { outcome: "stopped-before-write", detail: error.detail };
    throw error;
  }
  const context = await prepareBill({ receipt, invoice }, deps);
  const errors = context.header.checks.filter((x) => x.level === "error");
  const acknowledged = errors.length > 0 || Boolean(c.warnings);
  let result;
  try {
    // with errors, DocLink's own guard must refuse the write as well, not only this script
    result = await createDraftBill(context, { acknowledged }, deps);
  } catch (error) {
    if (errors.length && error && error.code === BILL_ERROR.CHECKS_FAILED) return { outcome: "stopped-before-write", detail: errors.map((x) => x.text).join(" ") };
    throw error;
  }
  const detail = result.outcome === "item-blocked" ? result.context.item.checks.filter((x) => x.level === "error").map((x) => x.text).join(" ") : "";
  return { outcome: result.outcome, billRegNo: result.context.billRegNo, detail, context: result.context, deps };
}

/* ------------------------------------------------------------- step 5: documents */

const MOCK_ECM_TOKEN = "mock-ecm-token";
/** What the simulated signer answers with: the bill page's own value is not in the mock's page. */
const MOCK_THUMBPRINT = "0000000000000000000000000000000000000000";

/** The mock ECM's NXQL search, the way ecm-direct.js searchEcm answers (its entries). */
async function mockSearchEcm(nxql) {
  const response = await fetch(`${BASE}/nuxeo/api/v1/search/lang/NXQL/execute?query=${encodeURIComponent(nxql)}`, { headers: { Authorization: `Bearer ${MOCK_ECM_TOKEN}` } });
  return (await response.json()).entries;
}

async function mockFetchBillDocument(uid) {
  const response = await fetch(`${BASE}/nuxeo/api/v1/id/${encodeURIComponent(uid)}/@blob/file:content`, { headers: { Authorization: `Bearer ${MOCK_ECM_TOKEN}` } });
  return { bytes: new Uint8Array(await response.arrayBuffer()) };
}

/** The signer's answer for the PDF it was handed. No DSC: the PDF comes back with a comment line instead of a signature. */
function simulatedSigner(frames) {
  const message = frames.join("").replace(/completed$/, "");
  const tbs = (/(?:^|\n)tbs=([^\n]*)/.exec(message) || [])[1] || "";
  const pdf = Buffer.from(tbs, "base64");
  const signed = Buffer.concat([pdf, Buffer.from(`\n%DocLink bill-flow-check: simulated signature, no DSC ${"-".repeat(800)}\n`)]);
  return `signature= ${signed.toString("base64")}\nCommon name=MOCK SIGNER\nThumbprint= ${MOCK_THUMBPRINT}\nKeyusage= x\nTotalPages= 1\nSignedByteLength= ${signed.length}\nOriginalByteLength= ${pdf.length}\nFileName=\ncompleted`;
}

/** save.php with the form the IREPS tab sends (background/bill-tab-request.js saveFile). */
function mockSaveFile(cookie) {
  return async ({ relativeDir, pdfName, pdfContent }) => {
    const form = new FormData();
    for (const [k, v] of [["app_name", "ireps"], ["request_from", ""], ["relative_dir", relativeDir], ["isBid", "N"], ["upfilename", "upFile"], ["savename", ""], ["docSize", ""], ["pdfContent", pdfContent], ["pdfName", pdfName]]) form.append(k, v);
    form.append("upFile", new Blob([], { type: "application/octet-stream" }), "");
    const response = await fetch(`${BASE}/cgi-bin/save.php`, { method: "POST", body: form, headers: { Cookie: cookie } });
    return response.text();
  };
}

/**
 * Step 5 on a bill whose item was saved: the documents the panel ticks by default (in ECM and needed by
 * this inspection, or if applicable) must all end up on the mock's bill. Returns the problems found.
 */
async function runDocuments(run, cookie, print) {
  const problems = [];
  const { context } = run;
  const rows = await listBillDocuments({ invoice: context.invoice, receipt: context.receipt, inspectionAgency: context.item && context.item.inspectionAgency }, {
    findBillDocuments: (key) => findBillDocuments(key, { searchEcm: mockSearchEcm })
  });
  const ticked = rows.filter((r) => r.uid && r.need !== "not-needed");
  const bill = { billRegNo: context.billRegNo, dispatchNo: context.dispatchNo, vendorCode: context.form.literals.vendorCode, thumbprint: MOCK_THUMBPRINT, spmBillRegNo: context.form.literals.spmBillRegNo };
  const out = await signAndUploadDocuments(context, { bill, documents: ticked }, {
    ...run.deps,
    signPdf: async (frames) => simulatedSigner(frames),
    saveFile: mockSaveFile(cookie),
    fetchBillDocument: mockFetchBillDocument
  });
  const notUploaded = out.results.filter((r) => r.status !== "uploaded");
  for (const r of notUploaded) problems.push(`${r.code} was ${r.status}: ${r.note}`);
  const onBill = (out.context.documentsOnBill || []).map((d) => d.description);
  for (const d of ticked) if (!onBill.includes(d.fileDesc)) problems.push(`${d.label} ("${d.fileDesc}") is not on the mock's bill`);
  if (!ticked.length) problems.push("the mock ECM gave no document for this bill");
  print(`  Documents: ${out.results.length - notUploaded.length} of ${ticked.length} from ECM uploaded (${ticked.map((d) => d.code).join(", ") || "none"}); IREPS lists ${onBill.length} on the bill ${problems.length ? "(NOT as expected)" : "(as expected)"}`);
  for (const p of problems) print(`  PROBLEM  ${p}`);
  return problems;
}

/** Code of what a promise rejects with ("resolved" when it does not). */
async function codeOf(promise) {
  try {
    await promise;
    return { code: "resolved" };
  } catch (error) {
    return { code: (error && error.code) || String(error), error };
  }
}

/**
 * The header is saved but its answer is lost (the mock answers HTTP 503 after saving it): DocLink
 * reports the outcome as unknown and sends no second header. Returns the problems found.
 */
async function runLostAnswer(c, cookie, invoices, print) {
  const problems = [];
  let lose = true;
  let headersSent = 0;
  const deps = {
    fetch: (url, init = {}) => {
      const extra = {};
      if (String(url).endsWith("/saveBillHeader.do")) {
        headersSent++;
        if (lose) extra["X-Mock-Lose-Answer"] = "503";
      }
      return fetch(url, { ...init, headers: { ...(init.headers || {}), ...extra, Cookie: cookie } });
    },
    store: createBillStore(memoryStorageArea()),
    today: TODAY
  };
  const receipt = receiptOf(c);
  const invoice = await invoiceForReceipt({ receipt, mode: "file", file: { name: "mock-invoices.json", records: invoices } });
  const context = await prepareBill({ receipt, invoice }, deps);
  const first = await codeOf(createDraftBill(context, { acknowledged: true }, deps));
  if (first.code !== BILL_ERROR.OUTCOME_UNKNOWN) problems.push(`the lost answer: expected ${BILL_ERROR.OUTCOME_UNKNOWN}, got ${first.code}`);
  lose = false;
  const second = await codeOf(createDraftBill((first.error && first.error.context) || context, { acknowledged: true }, deps));
  if (second.code !== BILL_ERROR.OUTCOME_UNKNOWN) problems.push(`a second Create: expected ${BILL_ERROR.OUTCOME_UNKNOWN}, got ${second.code}`);
  if (headersSent !== 1) problems.push(`saveBillHeader.do was sent ${headersSent} times`);
  const draft = async (regNo) => (await fetch(`${BASE}/mock/bill/check.json?billRegNo=${regNo}`)).status === 200;
  const drafts = [await draft(3900001), await draft(3900002)];
  if (!drafts[0] || drafts[1]) problems.push(`the mock holds ${drafts.filter(Boolean).length} draft bill(s), expected exactly 1`);
  print(`  DocLink: ${first.code}, then ${second.code} for a second Create ${problems.length ? "(NOT as expected)" : "(as expected)"}`);
  print(`  IREPS:   ${drafts[0] ? "1 draft bill (3900001)" : "no draft bill"}${drafts[1] ? " and a second one (3900002)" : ""}, saveBillHeader.do sent ${headersSent} time(s)`);
  if (first.error && first.error.detail) print(`  Reason:  ${first.error.detail}`);
  for (const p of problems) print(`  PROBLEM  ${p}`);
  return problems;
}

async function main() {
  // only this script's report, unless asked for DocLink's own log (BILL_CHECK_LOG=1)
  const print = console.log.bind(console);
  if (!process.env.BILL_CHECK_LOG) {
    for (const method of ["log", "info", "debug", "warn"]) console[method] = () => {};
  }
  // a config answer pointing DocLink's IREPS client at this mock
  globalThis.chrome = { runtime: { getURL: () => `data:application/json,${encodeURIComponent(JSON.stringify({ baseUrl: BASE }))}` } };
  await loadIrepsConfig({ force: true });

  const mock = await startMock();
  mock.removeAllListeners("exit");
  let failures = 0;
  try {
    const cookie = await login();
    const invoices = (await (await fetch(`${BASE}/mock/bill/invoices.json`)).json()).invoices;
    print(`\nAnswer lost after the header was saved (PO ${CASES[0].poNo}, the mock answers HTTP 503)`);
    try {
      failures += (await runLostAnswer(CASES[0], cookie, invoices, print)).length;
    } catch (error) {
      failures++;
      print(`  DocLink: error ${(error && (error.detail || error.message)) || String(error)} (EXPECTED ${BILL_ERROR.OUTCOME_UNKNOWN})`);
    }
    // the receipts below start from an empty mock
    await fetch(`${BASE}/mock/bill/reset`, { method: "POST", redirect: "manual" });
    const store = createBillStore(memoryStorageArea());
    for (const c of CASES) {
      print(`\n${c.name} (PO ${c.poNo})`);
      let run;
      try {
        run = await runCase(c, cookie, invoices, store);
      } catch (error) {
        run = { outcome: "error", detail: (error && (error.detail || error.message)) || String(error) };
      }
      const asExpected = run.outcome === c.expect;
      if (!asExpected) failures++;
      print(`  DocLink: ${run.outcome}${run.billRegNo ? `, bill ${run.billRegNo}` : ""} ${asExpected ? "(as expected)" : `(EXPECTED ${c.expect})`}`);
      if (run.detail) print(`  Reason:  ${run.detail}`);
      if (!run.billRegNo) continue;
      const check = await (await fetch(`${BASE}/mock/bill/check.json?billRegNo=${run.billRegNo}`)).json();
      const lines = [...check.header, ...check.item];
      print(`  Fields:  ${check.summary.passed} of ${check.summary.checked} match${check.summary.noReference ? `, ${check.summary.noReference} with nothing to compare` : ""}`);
      for (const x of lines.filter((l) => l.result === "fail")) {
        failures++;
        print(`  DIFFERENT  ${x.label} (${x.field}): received "${x.received}", expected "${x.expected}"`);
      }
      if (run.outcome !== "item-saved") continue;
      try {
        failures += (await runDocuments(run, cookie, print)).length;
      } catch (error) {
        failures++;
        print(`  Documents: error ${(error && (error.detail || error.message)) || String(error)} (EXPECTED every document on the bill)`);
      }
    }
  } finally {
    mock.kill();
  }
  print(failures ? `\nFAILED: ${failures} problem(s).` : "\nPASSED: every receipt behaved as expected and every field matched.");
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

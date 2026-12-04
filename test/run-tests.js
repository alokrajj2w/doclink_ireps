/**
 * Browser-side tests for the IREPS form extractor, request builder, bill
 * parser, session detection, Bill Status flow (with a fake fetch), sanitiser
 * and PDF generator. No extension APIs are used, so this runs in a plain tab.
 */

import { parseBillStatus, parseBillBlock, matchFieldKey, normalizeIrepsValue, validateBillStatusRecords, BILL_FIELDS } from "../services/bill-parser.js";
import { validateIrepsSession, isIrepsLoginPage, isIrepsBillStatusPage, isNoRecordsPage, hasBillStatusForm } from "../services/session-service.js";
import { extractBillStatusForm, extractStrutsToken, extractRailwayZones, extractSearchRanges, parseTagAttributes, publicFormInfo } from "../services/ireps-form.js";
import {
  buildBillStatusRequest,
  validateDateRange,
  describeBillStatusRequest,
  describeBillStatusFilter,
  requestIreps,
  loadBillStatusPage,
  BILL_SEARCH_RANGE,
  BILL_SEARCH_MODE,
  BILL_STATUS_FORM_FIELDS,
  IREPS_ERROR,
  IrepsError,
  IREPS_CONFIG,
  loadIrepsConfig
} from "../services/ireps-api.js";
import { fetchBillStatus } from "../services/bill-status-service.js";
import { buildBillStatusExport, billStatusTable } from "../services/bill-status-export.js";
import { isHeaderRow, isMarkupHeaderRow } from "../services/search-po/search-po-table.js";
import { XLSX_MIME_TYPE } from "../utils/xlsx-writer.js";
import { generateBillStatusPdf, __internals as pdfInternals } from "../services/pdf-service.js";
import { sanitiseFragment, escapeHtml } from "../utils/sanitizer.js";
import { buildBillStatusFilename, buildBillStatusExportFilename, buildBillStatusExportDownloadPath } from "../utils/filename.js";
import { redact } from "../utils/logger.js";
import { describeError } from "../utils/messages.js";
import { readConfigFiles } from "../utils/config.js";
import { downloadBytes, DownloadError } from "../services/download-service.js";
import { applyDownloadLogConfig, isDownloadLogEnabled } from "../services/download-log.js";
import { applyEcmConfig, ECM_CONFIG } from "../services/ecm-config.js";
import { runCrnTests } from "./crn-tests.js";
import { runRnoteTests } from "./rnote-tests.js";
import { runMaTests } from "./ma-tests.js";
import { runPoTests } from "./po-tests.js";
import { runIcTests } from "./ic-tests.js";
import { runBatchTests } from "./batch-tests.js";
import { runReconTests } from "./recon-tests.js";
import { runEcmTests } from "./ecm-tests.js";
import { runEcmDirectTests } from "./ecm-direct-tests.js";
import { runDownloadLogTests } from "./download-log-tests.js";
import { runExportSaveTests } from "./export-save-tests.js";
import { runReconAuthTests } from "./recon-auth-tests.js";
import { runBillUploadTests } from "./bill-upload-tests.js";
import { runSchedulerTests } from "./scheduler-tests.js";
import { runSanitizerTests } from "./sanitizer-tests.js";
import { compileMatchPatterns, compileMatchPattern, classifyTabUrl, TAB_SCOPE } from "../utils/url-scope.js";

const results = [];
const list = document.getElementById("results");

/** A test that has not settled after this long fails, so one hanging test can't stop the summary. */
const TEST_TIMEOUT_MS = 10000;

/**
 * run-tests.html?only=ecm,ecm-direct runs only those suites ("core" = the tests in this file;
 * the others are named where they are called below). npm test -- browser --only=ecm,ecm-direct
 */
const ONLY = new Set((new URLSearchParams(location.search).get("only") || "").split(",").map((s) => s.trim()).filter(Boolean));
let currentSuite = "core";

function test(name, fn) {
  if (ONLY.size && !ONLY.has(currentSuite)) return Promise.resolve();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${TEST_TIMEOUT_MS} ms`)), TEST_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve().then(fn), timeout])
    .then(() => results.push({ name, ok: true }))
    .catch((error) => results.push({ name, ok: false, error: error && error.stack ? error.stack : String(error) }))
    .finally(() => clearTimeout(timer));
}

function assert(cond, message) {
  if (!cond) throw new Error(message || "assertion failed");
}
function eq(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message || "values differ"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function rejects(promise, code, message) {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof IrepsError, `${message || "expected IrepsError"}: got ${error && error.stack}`);
    eq(error.code, code, message || "error code");
    return error;
  }
  throw new Error(`${message || "expected rejection"}: promise resolved`);
}

async function fixture(name) {
  const res = await fetch(new URL(`./fixtures/${name}`, import.meta.url));
  return res.text();
}

const FAKE_TOKEN = "FAKE-TOKEN-0123456789abcdef0123456789abcdef";

function bigFixture(count) {
  const rows = [];
  for (let i = 1; i <= count; i++) {
    rows.push(`<tr><td>${i}</td><td>NR/STORES/2026/${String(i).padStart(4, "0")}</td><td>01/01/2026</td><td>INV-${i}</td><td>02/02/2026</td>
      <td>NR</td><td>PARTY ${i}</td><td>V-${i}</td><td>CO6/${i}</td><td>03/03/2026</td><td>${i % 3 === 0 ? "Returned" : "Passed"}</td>
      <td>${i},000.00</td><td>${i},000.00</td><td>0.00</td><td>${i},000.00</td><td>CO7/${i}</td><td>04/04/2026</td><td>05/05/2026</td>
      <td>FA&amp;CAO/NR</td><td>${i % 5 === 0 ? "Recovery line ".repeat(40) : ""}</td><td>${i % 7 === 0 ? "Reason ".repeat(60) : ""}</td></tr>`);
  }
  return `<html><body><h3>Bill Status</h3><table>
    <tr><th>S.No</th><th>Contract No</th><th>Contract Date</th><th>Bill No</th><th>Bill Date</th><th>Zone</th><th>Party Name</th><th>Party Code</th>
    <th>CO6 No</th><th>CO6 Date</th><th>Status</th><th>Bill Amt</th><th>Passed Amt</th><th>Deducted Amt</th><th>Net Amt</th><th>CO7 No</th><th>CO7 Date</th>
    <th>Payment Advice Date</th><th>Accounting Unit</th><th>Recovery Details</th><th>Reason For Return</th></tr>${rows.join("")}</table></body></html>`;
}

/**
 * Fake IREPS: answers the empty POST with `page` (a fresh token per call)
 * and the search POST via `onSearch(body, tokenIssued)`.
 */
function fakeIreps({ page, onSearch }) {
  const calls = [];
  let issued = 0;
  const respond = (html, init = {}) => new Response(html, { status: init.status ?? 200, headers: { "content-type": "text/html; charset=utf-8" } });
  const fetchImpl = async (url, init) => {
    const body = init.body ?? null;
    calls.push({ url: String(url), method: init.method, body, credentials: init.credentials, headers: init.headers });
    if (init.method === "POST" && body === "") {
      issued++;
      return respond(page.replace(FAKE_TOKEN, `TOKEN-${issued}`));
    }
    return onSearch(body, `TOKEN-${issued}`, respond, calls.length);
  };
  return { fetchImpl, calls };
}

const parseHtml = (html, options) => parseBillStatus(html, options);

/* ------------------------------------------------------------- parser (legacy) */

await test("label matching handles punctuation, units and synonyms", () => {
  eq(matchFieldKey("Contract No."), "contractNo");
  eq(matchFieldKey("Contract No "), "contractNo");
  eq(matchFieldKey("Bill Amt (Rs.)"), "billAmount");
  eq(matchFieldKey("Bill Number "), "billNumber");
  eq(matchFieldKey("PartyCode"), "partyCode");
  eq(matchFieldKey("Payment Advice Date to Bank"), "paymentAdviceDate");
  eq(matchFieldKey("Accounting Unit(Division)"), "accountingUnit");
  eq(matchFieldKey("CO6 No"), "co6No");
  eq(matchFieldKey("CO7 Date"), "co7Date");
  eq(matchFieldKey("Reason For Return"), "reasonForReturn");
  eq(matchFieldKey("Recovery Details"), "recoveryDetails");
  eq(matchFieldKey("S.No"), null);
  eq(matchFieldKey("View"), null);
});

await test("normalizeIrepsValue: placeholders become null, values stay verbatim", () => {
  eq(normalizeIrepsValue("----"), null);
  eq(normalizeIrepsValue("-"), null);
  eq(normalizeIrepsValue(" NA "), null);
  eq(normalizeIrepsValue("na"), null);
  eq(normalizeIrepsValue("N/A"), null);
  eq(normalizeIrepsValue(""), null);
  eq(normalizeIrepsValue(null), null);
  eq(normalizeIrepsValue(" 2968191.9 "), "2968191.9");
  eq(normalizeIrepsValue("PAYMENT MADE"), "PAYMENT MADE");
  eq(normalizeIrepsValue("NAGPUR DIVISION"), "NAGPUR DIVISION");
});

await test("legacy single-table layout still parses (two-row header, colspan, rowspan)", async () => {
  const html = await fixture("bill-status-sample.html");
  const result = parseBillStatus(html, { now: new Date(2026, 8, 15, 12, 30, 42) });
  eq(result.recordCount, 3, "record count");
  eq(result.structure, "table");
  eq(result.blockCount, 0);
  eq(result.filter, "Northern Railway, Last 90 Days");
  const [b1, b2, b3] = result.bills;
  eq(b1.contractNo, "NR/STORES/2026/0451");
  eq(b1.billNumber, "INV-2026-118");
  eq(b1.partyName, "JOULES TO WATTS BUSINESS SOLUTIONS PVT LTD");
  eq(b1.status, "Passed & Paid");
  eq(b1.paymentAdviceDate, "14/07/2026");
  assert(b1.recoveryDetails.includes("LD @ 0.5%") && b1.recoveryDetails.includes("\n"), "recovery details keep line breaks");
  eq(b1.reasonForReturn, null, "empty cell -> null");
  eq(b2.status, "Returned");
  eq(b2.co7No, null);
  assert(b2.reasonForReturn.startsWith("Inspection certificate not attached"), "long reason preserved");
  eq(b3.billAmount, "₹ 78,500.00", "rupee symbol preserved verbatim");
  eq(b3.passedAmount, null, "nbsp cell -> null");
  assert(!result.printableHtml.includes("<script"), "no script in printable html");
  assert(result.printableHtml.includes("&amp;"), "values are escaped");
});

await test("handles a very large legacy table without losing rows", () => {
  const result = parseBillStatus(bigFixture(600));
  eq(result.recordCount, 600);
  eq(result.bills[599].billNumber, "INV-600");
});

await test("key/value layout fallback", () => {
  const html = `<html><body><h2>Bill Status</h2><table>
    <tr><td>Contract No :</td><td>NR/1</td><td>Bill No :</td><td>B-1</td></tr>
    <tr><td>Bill Date</td><td>01/02/2026</td><td>Status</td><td>Passed</td></tr>
    <tr><td>Net Amt</td><td>500.00</td><td>CO6 No</td><td>C6-1</td></tr>
  </table></body></html>`;
  const result = parseBillStatus(html);
  eq(result.recordCount, 1);
  eq(result.structure, "keyValue");
  eq(result.bills[0].contractNo, "NR/1");
  eq(result.bills[0].co6No, "C6-1");
});

await test("unknown columns are kept as extras (legacy layout)", () => {
  const html = `<table><tr><th>Contract No</th><th>Bill No</th><th>Status</th><th>Net Amt</th><th>Cheque No</th></tr>
    <tr><td>C1</td><td>B1</td><td>Paid</td><td>10</td><td>CHQ-77</td></tr></table>`;
  const result = parseBillStatus(html);
  eq(result.recordCount, 1);
  eq(result.bills[0].extra["Cheque No"], "CHQ-77");
});

/* ------------------------------------------------------ parser (real layout) */

await test("real layout: every table#table_id block becomes one record, no de-duplication", async () => {
  const html = await fixture("bill-status-page.html");
  const result = parseBillStatus(html, { now: new Date(2026, 8, 18, 10, 0, 0), filter: "Last 90 Days, All Zones" });
  eq(result.structure, "blocks");
  eq(result.blockCount, 6, "blocks found");
  eq(result.recordCount, 6, "records (bill 3 and bill 6 share a Bill Number and are both kept)");
  eq(result.skippedCount, 0);
  eq(result.filter, "Last 90 Days, All Zones");
  const numbers = result.bills.map((b) => b.billNumber);
  eq(numbers.filter((n) => n === "9001000103").length, 2, "lifecycle duplicate preserved");
  for (const bill of result.bills) for (const f of BILL_FIELDS) assert(f.key in bill, `missing key ${f.key}`);
  assert(!result.printableHtml.includes("<script"), "no script in printable html");
  assert(!result.printableHtml.includes("FAKE-TOKEN"), "token never reaches the printable html");
});

await test("real layout: REGISTERED bill with ---- and NA placeholders", async () => {
  const html = await fixture("bill-status-page.html");
  const b = parseBillStatus(html).bills[0];
  eq(b.contractNo, "13240000000101");
  eq(b.contractDate, "03/08/2024");
  eq(b.billNumber, "9001000101");
  eq(b.billDate, "16/09/2026", "leading whitespace trimmed");
  eq(b.zone, "ICF");
  eq(b.partyName, "SAMPLE RAIL COMPONENTS PRIVATE LIMITED-UNIT 1", "colspan party name");
  eq(b.partyCode, "MM00:001");
  eq(b.co6No, "13010326020001");
  eq(b.co6Date, "18/09/2026");
  eq(b.status, "REGISTERED");
  eq(b.billAmount, "118000");
  eq(b.passedAmount, "118000");
  eq(b.deductedAmount, "0");
  eq(b.netAmount, "118000");
  eq(b.co7No, null, "---- -> null");
  eq(b.co7Date, null, "---- -> null");
  eq(b.paymentAdviceDate, null, "NA -> null");
  eq(b.accountingUnit, "ICF HEADQUARTER");
  eq(b.reasonForReturn, null);
  eq(b.recoveryDetails, null);
  eq(Object.keys(b.extra).length, 0, "no extras");
});

await test("real layout: RETURNED bill with Reason For Return and '-' bill number", async () => {
  const html = await fixture("bill-status-page.html");
  const b = parseBillStatus(html).bills[1];
  eq(b.status, "RETURNED");
  eq(b.billNumber, null, "'-' -> null");
  eq(b.contractNo, "3702WC25000099");
  eq(b.zone, "SCoR");
  eq(b.netAmount, "2968191.9", "decimal amount verbatim");
  eq(b.co7No, null);
  eq(b.paymentAdviceDate, null);
  eq(b.accountingUnit, "VISHAKHAPATNAM DIVISION");
  eq(b.reasonForReturn, "#VARY IN SCHEDULE B- COST OF MATERIAL PLEASE CHECK");
  eq(b.recoveryDetails, null);
});

await test("real layout: PAYMENT MADE bill with Recovery Details (complete multi-line text)", async () => {
  const html = await fixture("bill-status-page.html");
  const b = parseBillStatus(html).bills[2];
  eq(b.status, "PAYMENT MADE");
  eq(b.billNumber, "9001000103");
  eq(b.co7No, "37020126700003");
  eq(b.co7Date, "11/09/2026");
  eq(b.paymentAdviceDate, "11/09/2026");
  eq(b.deductedAmount, "114210.1");
  eq(b.recoveryDetails, "GST TDS DEDUCTION: 52244.1\nINCOME TAX - CONTR (Company): 61648\nOTHER CHARGES: 318");
  eq(b.reasonForReturn, null);
});

await test("real layout: PASSED bill and PAYMENT MADE bill without recovery section", async () => {
  const html = await fixture("bill-status-page.html");
  const { bills } = parseBillStatus(html);
  eq(bills[3].status, "PASSED");
  eq(bills[3].co7No, "01010326700404");
  eq(bills[3].paymentAdviceDate, null, "NA -> null");
  eq(bills[3].zone, "CR");
  eq(bills[4].status, "PAYMENT MADE");
  eq(bills[4].recoveryDetails, null, "optional section absent -> null");
  eq(bills[4].paymentAdviceDate, "04/07/2026");
  eq(bills[5].status, "REGISTERED");
  eq(bills[5].billNumber, "9001000103");
});

await test("parseBillBlock is label driven: sections in any order, nested tables, label/value pairs", () => {
  const doc = new DOMParser().parseFromString(
    `<table id="table_id">
      <tr><th colspan="2">Recovery Details</th></tr>
      <tr><td colspan="2"><table><tr><td>GST TDS</td><td>10</td></tr><tr><td>TDS</td><td>20</td></tr></table></td></tr>
      <tr><th>Status</th><th>Bill Amt</th><th>CO7 No</th></tr>
      <tr><td>PAYMENT MADE</td><td>1,000</td><td>NA</td></tr>
      <tr><td>Contract No</td><td>: C-1</td><td>Bill Number</td><td>B-1</td></tr>
      <tr><td>Reason For Return: sent back for correction</td></tr>
      <tr><td colspan="3">Showing 1 record</td></tr>
    </table>`,
    "text/html"
  );
  const { bill, warnings } = parseBillBlock(doc.querySelector("table#table_id"), 1);
  eq(bill.recoveryDetails, "GST TDS: 10\nTDS: 20", "nested table -> lines");
  eq(bill.status, "PAYMENT MADE");
  eq(bill.billAmount, "1,000");
  eq(bill.co7No, null);
  eq(bill.contractNo, "C-1");
  eq(bill.billNumber, "B-1");
  eq(bill.reasonForReturn, "sent back for correction");
  eq(warnings.length, 0, `warnings: ${warnings.join(" | ")}`);
});

await test("validation: incomplete block is skipped with a warning, others kept", () => {
  const good = { billNumber: "B-1", contractNo: "C-1", status: "REGISTERED" };
  const noBillNo = { billNumber: null, contractNo: "C-2", status: "RETURNED" };
  const noStatus = { billNumber: "B-3", contractNo: "C-3", status: null };
  const empty = { billNumber: null, contractNo: null, status: null };
  const v = validateBillStatusRecords([good, noBillNo, noStatus, empty]);
  eq(v.validRecords.length, 3);
  eq(v.skippedRecords.length, 1);
  assert(v.warnings.includes("Bill record 2 is missing Bill Number."), v.warnings.join(" | "));
  assert(v.warnings.includes("Bill record 3 is missing Status."), v.warnings.join(" | "));
  assert(v.warnings.some((w) => w.startsWith("Bill record 4 is missing both")), v.warnings.join(" | "));

  const html = `<html><body><form name="vendorPartyCodeForm" action="/epsn/admin/viewBills.do"></form>
    <table id="table_id"><tr><th>Contract No</th><th>Bill Number</th></tr><tr><td>----</td><td>----</td></tr></table>
    <table id="table_id"><tr><th>Contract No</th><th>Bill Number</th></tr><tr><td>C-9</td><td>B-9</td></tr></table></body></html>`;
  const result = parseBillStatus(html);
  eq(result.blockCount, 2);
  eq(result.recordCount, 1);
  eq(result.skippedCount, 1);
  eq(result.bills[0].billNumber, "B-9");
});

/* ------------------------------------------------------------ form extraction */

for (const [label, options] of [
  ["DOM path", {}],
  ["regex path (service worker)", { DOMParser: null }]
]) {
  await test(`form extraction (${label}): token, zones, searchRange controls`, async () => {
    const html = await fixture("bill-status-page.html");
    const form = extractBillStatusForm(html, options);
    eq(form.present, true);
    eq(form.action, "/epsn/admin/viewBills.do");
    eq(form.token, FAKE_TOKEN);
    eq(extractStrutsToken(html, options), FAKE_TOKEN);

    const zones = extractRailwayZones(html, options);
    eq(zones.length, 35, "zone count");
    eq(zones[0].value, "-1");
    eq(zones[0].label, "All");
    eq(zones.find((z) => z.value === "01").label, "CR");
    eq(zones.find((z) => z.value === "13").label, "ICF");
    eq(zones.find((z) => z.value === "37").label, "SCoR");

    const ranges = extractSearchRanges(html, options);
    eq(ranges.map((r) => r.value).join(","), "3,2,1");
    eq(ranges.map((r) => r.label).join("|"), "Railway Zone|Select Date|Last 90 Days");
    eq(form.defaultSearchRange, "1", "Last 90 Days is the default");
    eq(ranges.find((r) => r.value === "1").checked, true);
    eq(ranges.find((r) => r.value === "2").checked, false);

    const pub = publicFormInfo(form);
    assert(!("token" in pub), "public form info has no token");
    assert(!JSON.stringify(pub).includes(FAKE_TOKEN), "token not serialised");
  });

  await test(`form extraction (${label}): missing token -> null, login page -> not present`, async () => {
    const html = (await fixture("bill-status-page.html")).replace(/<input type="hidden" name="org\.apache\.struts\.taglib\.html\.TOKEN"[^>]*>/, "");
    const form = extractBillStatusForm(html, options);
    eq(form.present, true);
    eq(form.token, null);
    eq(form.zones.length, 35, "zones still extracted");
    const login = extractBillStatusForm(await fixture("login-page.html"), options);
    eq(login.present, false);
    eq(login.token, null);
    eq(login.zones.length, 0);
  });
}

await test("tag attribute parser tolerates quotes, no-value attributes and entities", () => {
  const a = parseTagAttributes(`<input type=hidden name='x' value="a&amp;b" checked disabled/>`);
  eq(a.type, "hidden");
  eq(a.name, "x");
  eq(a.value, "a&b");
  assert("checked" in a && "disabled" in a);
});

/* ------------------------------------------------------------ request building */

await test("request building: Last 90 Days + All Zones (default)", () => {
  const req = buildBillStatusRequest({}, "TOK-1");
  eq(req.mode, "last90Days");
  eq(req.searchRange, BILL_SEARCH_RANGE.LAST_90_DAYS);
  eq(req.body, "org.apache.struts.taglib.html.TOKEN=TOK-1&zone=-1&searchRange=1&dateFrom=&dateTo=&submit=Show+Results&searchParam=");
  const params = new URLSearchParams(req.body);
  eq(params.get(BILL_STATUS_FORM_FIELDS.TOKEN), "TOK-1");
  eq(params.get("zone"), "-1");
  eq(params.get("searchRange"), "1");
  eq(params.get("dateFrom"), "");
  eq(params.get("dateTo"), "");
  eq(params.get("submit"), "Show Results");
  eq(params.get("searchParam"), "");
  eq(Array.from(params.keys()).length, 7, "exactly the seven form fields");

  const same = buildBillStatusRequest({ mode: BILL_SEARCH_MODE.LAST_90_DAYS, zone: "-1" }, "TOK-1");
  eq(same.body, req.body);
});

await test("request building: date range and railway zone modes", () => {
  const dr = buildBillStatusRequest({ mode: "dateRange", dateFrom: "01/08/2026", dateTo: "31/08/2026" }, "TOK-2");
  const p = new URLSearchParams(dr.body);
  eq(p.get("searchRange"), "2");
  eq(p.get("dateFrom"), "01/08/2026");
  eq(p.get("dateTo"), "31/08/2026");
  eq(p.get("zone"), "-1");
  eq(p.get("submit"), "Show Results");

  const rz = buildBillStatusRequest({ mode: "railwayZone", zone: "13" }, "TOK-3");
  const q = new URLSearchParams(rz.body);
  eq(q.get("searchRange"), "3");
  eq(q.get("zone"), "13");
  eq(q.get("dateFrom"), "");

  const described = describeBillStatusRequest(dr);
  eq(JSON.stringify(described), JSON.stringify({ mode: "dateRange", zone: "-1", dateFrom: "01/08/2026", dateTo: "31/08/2026" }));
  assert(!JSON.stringify(described).includes("TOK-2"), "description never contains the token");
  eq(describeBillStatusFilter({}), "Last 90 Days, All Zones");
  eq(describeBillStatusFilter({ mode: "railwayZone", zone: "13" }, [{ value: "13", label: "ICF" }]), "Railway Zone: ICF");
  eq(describeBillStatusFilter({ mode: "dateRange", dateFrom: "01/08/2026", dateTo: "31/08/2026" }), "01/08/2026 to 31/08/2026, All Zones");
});

await test("request building: invalid mode is rejected; a missing token is left out of the body", () => {
  let err = null;
  try {
    buildBillStatusRequest({ mode: "everything" }, "T");
  } catch (e) {
    err = e;
  }
  eq(err && err.code, IREPS_ERROR.INVALID_REQUEST);
  for (const token of ["", null, undefined]) {
    const p = new URLSearchParams(buildBillStatusRequest({}, token).body);
    eq(p.has(BILL_STATUS_FORM_FIELDS.TOKEN), false, `no token field for ${JSON.stringify(token)}`);
    eq(p.get(BILL_STATUS_FORM_FIELDS.SEARCH_RANGE), "1");
  }
});

await test("date range validation mirrors IREPS rules (format, order, 180 days)", () => {
  eq(validateDateRange("01/08/2026", "31/08/2026").ok, true);
  eq(validateDateRange("", "31/08/2026").ok, false, "missing from");
  eq(validateDateRange("01/08/2026", "").ok, false, "missing to");
  eq(validateDateRange("1/8/2026", "31/08/2026").ok, false, "not 10 characters");
  eq(validateDateRange("2026-08-01", "2026-08-31").ok, false, "wrong format");
  eq(validateDateRange("31/02/2026", "31/03/2026").ok, false, "impossible date");
  assert(/earlier/.test(validateDateRange("31/08/2026", "01/08/2026").error), "from after to");
  eq(validateDateRange("01/01/2026", "30/06/2026").ok, true, "180 days is allowed");
  assert(/180 days/.test(validateDateRange("01/01/2026", "01/07/2026").error), "181 days rejected");
  let err = null;
  try {
    buildBillStatusRequest({ mode: "dateRange", dateFrom: "31/08/2026", dateTo: "01/08/2026" }, "T");
  } catch (e) {
    err = e;
  }
  eq(err && err.code, IREPS_ERROR.INVALID_REQUEST, "invalid range never builds a request");
});

/* ---------------------------------------------------------- session detection */

await test("session validation: bill page, login page, expired page, redirect, http error", async () => {
  const bill = await fixture("bill-status-page.html");
  const login = await fixture("login-page.html");
  const expired = await fixture("session-expired.html");

  eq(hasBillStatusForm(bill), true);
  eq(isIrepsBillStatusPage(bill), true);
  eq(isIrepsLoginPage(bill), false);
  eq(validateIrepsSession(bill, { ok: true, status: 200 }).authenticated, true);
  eq(validateIrepsSession(bill, { ok: true, status: 200 }).code, "OK");

  eq(isIrepsLoginPage(login), true);
  eq(validateIrepsSession(login, { ok: true, status: 200 }).code, IREPS_ERROR.SESSION_EXPIRED);
  eq(validateIrepsSession(expired, { ok: true, status: 200 }).code, IREPS_ERROR.SESSION_EXPIRED);
  eq(validateIrepsSession(bill, { ok: true, status: 200, redirected: true, url: "https://www.ireps.gov.in/epsn/login.do" }).code, IREPS_ERROR.SESSION_EXPIRED);
  eq(validateIrepsSession(bill, { ok: false, status: 500 }).code, IREPS_ERROR.REQUEST_FAILED);
  eq(validateIrepsSession("<html><body>Hello</body></html>", { ok: true, status: 200 }).code, IREPS_ERROR.INVALID_RESPONSE);
  eq(validateIrepsSession("", { ok: true, status: 200 }).code, IREPS_ERROR.INVALID_RESPONSE);
});

await test("no-records page is authenticated, has zero blocks and a page message", async () => {
  const html = await fixture("no-records.html");
  eq(validateIrepsSession(html, { ok: true, status: 200 }).authenticated, true);
  assert(isNoRecordsPage(html), "no-records marker detected");
  const result = parseBillStatus(html);
  eq(result.recordCount, 0);
  eq(result.blockCount, 0);
  assert(result.pageMessage && result.pageMessage.includes("no records found"), "page message");
});

/* ------------------------------------------------------------ request layer */

await test("requestIreps: POST with empty body sets the form content type and includes credentials", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });
  };
  const res = await loadBillStatusPage({ fetch: fetchImpl });
  eq(res.status, 200);
  eq(seen.length, 1);
  assert(seen[0].url.endsWith("/epsn/admin/viewBills.do"), seen[0].url);
  eq(seen[0].init.method, "POST");
  eq(seen[0].init.body, "");
  eq(seen[0].init.credentials, "include");
  eq(seen[0].init.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert(!("Cookie" in seen[0].init.headers) && !("Origin" in seen[0].init.headers), "browser-controlled headers are not set");
  assert(!("html" in seen[0].init), "no headers leak into the response object");
  assert(!("headers" in res), "response object carries no headers");
});

await test("requestIreps: HTTP 500, network failure and timeout map to IREPS_REQUEST_FAILED", async () => {
  const e1 = await rejects(
    requestIreps({ path: "/epsn/admin/viewBills.do", method: "POST", body: "" }, { fetch: async () => new Response("boom", { status: 500 }) }),
    IREPS_ERROR.REQUEST_FAILED
  );
  eq(e1.status, 500);
  eq(e1.reason, "http");
  const e2 = await rejects(
    requestIreps({ path: "/epsn/admin/viewBills.do" }, {
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      }
    }),
    IREPS_ERROR.REQUEST_FAILED
  );
  eq(e2.reason, "network");
  const e3 = await rejects(
    requestIreps({ path: "/epsn/admin/viewBills.do" }, {
      fetch: async () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
    }),
    IREPS_ERROR.REQUEST_FAILED
  );
  eq(e3.reason, "timeout");
});

await test("requestIreps (4.7): a timeout while IREPS sends the page is 'did not respond in time'; a broken page is 'could not be read'", async () => {
  // fetch() rejects the body read with an AbortError when the request's deadline aborts it mid-page
  const bodyFails = (error) => async () => ({ ok: true, status: 200, statusText: "OK", url: "", redirected: false, headers: new Headers(), text: async () => { throw error; } });
  const late = await rejects(requestIreps({ path: "/epsn/admin/viewBills.do" }, { fetch: bodyFails(new DOMException("The operation was aborted.", "AbortError")) }), IREPS_ERROR.REQUEST_FAILED);
  eq(late.reason, "timeout");
  eq(late.detail, "IREPS did not respond in time");
  eq(late.message, "IREPS did not respond in time");
  const cut = await rejects(requestIreps({ path: "/epsn/admin/viewBills.do" }, { fetch: bodyFails(new TypeError("network error")) }), IREPS_ERROR.REQUEST_FAILED);
  eq(cut.reason, "network");
  eq(cut.detail, "the IREPS response could not be read");
});

/* ------------------------------------------------------- Bill Status flow */

await test("fetchBillStatus: load page -> fresh token -> Show Results -> parsed bills (token never exposed)", async () => {
  const page = await fixture("bill-status-page.html");
  const stages = [];
  const { fetchImpl, calls } = fakeIreps({
    page,
    onSearch: (body, token, respond) => {
      const p = new URLSearchParams(body);
      if (p.get(BILL_STATUS_FORM_FIELDS.TOKEN) !== token) return respond("<html><body><h2>Invalid Token</h2></body></html>");
      return respond(page);
    }
  });
  const result = await fetchBillStatus({ mode: "last90Days", zone: "-1" }, { fetch: fetchImpl, parseHtml, onProgress: (s) => stages.push(s) });

  eq(calls.length, 2, "exactly two requests");
  eq(calls[0].method, "POST");
  eq(calls[0].body, "", "first request has an empty body");
  eq(calls[1].method, "POST");
  eq(calls[1].body, "org.apache.struts.taglib.html.TOKEN=TOKEN-1&zone=-1&searchRange=1&dateFrom=&dateTo=&submit=Show+Results&searchParam=");
  eq(calls[1].headers["Content-Type"], "application/x-www-form-urlencoded");
  eq(stages.join(","), "CHECKING_SESSION,CONNECTED,FETCHING,PROCESSING");

  eq(result.success, true);
  eq(result.recordCount, 6);
  eq(result.bills.length, 6);
  eq(JSON.stringify(result.request), JSON.stringify({ mode: "last90Days", zone: "-1" }));
  eq(result.filter, "Last 90 Days, All Zones");
  eq(result.form.zones.length, 35);
  assert(typeof result.fetchedAt === "string" && !Number.isNaN(Date.parse(result.fetchedAt)), "fetchedAt is ISO");
  assert(!JSON.stringify(result).includes("TOKEN-1"), "result never contains the Struts token");
});

await test("fetchBillStatus: date range and railway zone requests carry the right fields", async () => {
  const page = await fixture("bill-status-page.html");
  const { fetchImpl, calls } = fakeIreps({ page, onSearch: (body, token, respond) => respond(page) });
  await fetchBillStatus({ mode: "dateRange", dateFrom: "01/08/2026", dateTo: "31/08/2026" }, { fetch: fetchImpl, parseHtml });
  let p = new URLSearchParams(calls[1].body);
  eq(p.get("searchRange"), "2");
  eq(p.get("dateFrom"), "01/08/2026");
  eq(p.get("dateTo"), "31/08/2026");
  const r = await fetchBillStatus({ mode: "railwayZone", zone: "13" }, { fetch: fetchImpl, parseHtml });
  p = new URLSearchParams(calls[3].body);
  eq(p.get("searchRange"), "3");
  eq(p.get("zone"), "13");
  eq(r.filter, "Railway Zone: ICF", "zone label resolved from the page");
  await rejects(fetchBillStatus({ mode: "dateRange", dateFrom: "01/01/2026", dateTo: "01/12/2026" }, { fetch: fetchImpl, parseHtml }), IREPS_ERROR.INVALID_REQUEST);
});

await test("fetchBillStatus: login page -> IREPS_SESSION_EXPIRED (no search attempted)", async () => {
  const login = await fixture("login-page.html");
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init);
    return new Response(login, { status: 200, headers: { "content-type": "text/html" } });
  };
  await rejects(fetchBillStatus({}, { fetch: fetchImpl, parseHtml }), IREPS_ERROR.SESSION_EXPIRED);
  eq(calls.length, 1, "stops after the first request");

  const expired = await fixture("session-expired.html");
  await rejects(fetchBillStatus({}, { fetch: async () => new Response(expired, { status: 200 }), parseHtml }), IREPS_ERROR.SESSION_EXPIRED);
});

await test("fetchBillStatus: session expiring between the two requests -> IREPS_SESSION_EXPIRED", async () => {
  const page = await fixture("bill-status-page.html");
  const login = await fixture("login-page.html");
  const { fetchImpl, calls } = fakeIreps({ page, onSearch: (body, token, respond) => respond(login) });
  await rejects(fetchBillStatus({}, { fetch: fetchImpl, parseHtml }), IREPS_ERROR.SESSION_EXPIRED);
  eq(calls.length, 2, "no retry for an expired session");
});

await test("fetchBillStatus: Bill Status page without the token -> search sent without it (no retry)", async () => {
  const page = (await fixture("bill-status-page.html")).replace(/<input type="hidden" name="org\.apache\.struts\.taglib\.html\.TOKEN"[^>]*>/, "");
  const { fetchImpl, calls } = fakeIreps({ page, onSearch: (body, token, respond) => respond(page) });
  const result = await fetchBillStatus({}, { fetch: fetchImpl, parseHtml });
  eq(calls.length, 2, "page, search");
  eq(new URLSearchParams(calls[1].body).has(BILL_STATUS_FORM_FIELDS.TOKEN), false, "no token field");
  eq(result.recordCount, 6);

  // Without a token there is nothing fresh to retry with.
  const always = fakeIreps({ page, onSearch: (body, token, respond) => respond("<html><body><h2>Invalid Token</h2></body></html>") });
  await rejects(fetchBillStatus({}, { fetch: always.fetchImpl, parseHtml }), IREPS_ERROR.INVALID_RESPONSE);
  eq(always.calls.length, 2, "no retry without a token");
});

await test("fetchBillStatus: HTTP 500 -> IREPS_REQUEST_FAILED, no records -> IREPS_NO_RECORDS", async () => {
  await rejects(fetchBillStatus({}, { fetch: async () => new Response("err", { status: 500 }), parseHtml }), IREPS_ERROR.REQUEST_FAILED);
  const page = await fixture("bill-status-page.html");
  const empty = await fixture("no-records.html");
  const { fetchImpl } = fakeIreps({ page, onSearch: (body, token, respond) => respond(empty) });
  await rejects(fetchBillStatus({}, { fetch: fetchImpl, parseHtml }), IREPS_ERROR.NO_RECORDS);
});

await test("fetchBillStatus: unrecognised search response is retried once with a fresh token", async () => {
  const page = await fixture("bill-status-page.html");
  let searches = 0;
  const { fetchImpl, calls } = fakeIreps({
    page,
    onSearch: (body, token, respond) => {
      searches++;
      if (searches === 1) return respond("<html><body><h2>Invalid Token</h2><p>Please try again.</p></body></html>");
      return respond(page);
    }
  });
  const result = await fetchBillStatus({}, { fetch: fetchImpl, parseHtml });
  eq(calls.length, 4, "page, search, page, search");
  assert(calls[3].body.includes("TOKEN=TOKEN-2"), "second attempt uses the new token");
  eq(result.recordCount, 6);

  const always = fakeIreps({ page, onSearch: (body, token, respond) => respond("<html><body><h2>Invalid Token</h2></body></html>") });
  await rejects(fetchBillStatus({}, { fetch: always.fetchImpl, parseHtml }), IREPS_ERROR.INVALID_RESPONSE);
  eq(always.calls.length, 4);
});

await test("fetchBillStatus: blocks present but unreadable -> IREPS_PARSE_FAILED; parser crash -> IREPS_PARSE_FAILED", async () => {
  const page = await fixture("bill-status-page.html");
  const garbage = `<html><body><form name="vendorPartyCodeForm" action="/epsn/admin/viewBills.do"><input type="hidden" name="org.apache.struts.taglib.html.TOKEN" value="x"></form>
    <table id="table_id"><tr><td>nothing</td></tr></table></body></html>`;
  const { fetchImpl } = fakeIreps({ page, onSearch: (body, token, respond) => respond(garbage) });
  await rejects(fetchBillStatus({}, { fetch: fetchImpl, parseHtml }), IREPS_ERROR.PARSE_FAILED);
  const crash = fakeIreps({ page, onSearch: (body, token, respond) => respond(page) });
  await rejects(
    fetchBillStatus({}, {
      fetch: crash.fetchImpl,
      parseHtml: () => {
        throw new Error("boom");
      }
    }),
    IREPS_ERROR.PARSE_FAILED
  );
});

/* --------------------------------------------------------------- messages */

await test("error catalogue maps IREPS codes to user messages", () => {
  const s = describeError(IREPS_ERROR.SESSION_EXPIRED);
  eq(s.loginRequired, true);
  eq(s.title, "IREPS login required");
  eq(s.message, "IREPS session expired. Please log in to IREPS and try again.");
  const r = describeError(IREPS_ERROR.REQUEST_FAILED, { status: 503 });
  assert(r.message.includes("IREPS returned HTTP 503"), r.message);
  eq(describeError(IREPS_ERROR.NO_RECORDS).notice, true);
  eq(describeError(IREPS_ERROR.TOKEN_NOT_FOUND).title, "IREPS form token not found");
  eq(describeError("nonsense").code, "UNKNOWN");
});

/* ---------------------------------------------------------- config.json */

await test("loadIrepsConfig: target mock/real, explicit baseUrl override, custom mock port, config.local.json override, safe fallback on error, cached until forced", async () => {
  const realFetch = globalThis.fetch;
  const realChrome = globalThis.chrome;
  let served = null;
  let servedLocal = null; // config.local.json; null = the file is absent
  globalThis.chrome = { runtime: { getURL: (p) => `file://fake/${p}` } };
  const stub = async (url) => {
    if (String(url).endsWith("config.local.json")) {
      if (!servedLocal) throw new TypeError("Failed to fetch");
      return { ok: true, json: async () => servedLocal };
    }
    return { ok: true, json: async () => served };
  };
  globalThis.fetch = stub;
  try {
    served = { target: "mock" };
    await loadIrepsConfig({ force: true });
    eq(IREPS_CONFIG.baseUrl, "http://localhost:8765");
    eq(IREPS_CONFIG.target, "mock");
    eq(IREPS_CONFIG.portals.real, "https://www.ireps.gov.in", "both portals are known whatever the target");

    served = { target: "real" };
    await loadIrepsConfig({ force: true });
    eq(IREPS_CONFIG.baseUrl, "https://www.ireps.gov.in");
    eq(IREPS_CONFIG.target, "real");
    eq(IREPS_CONFIG.portals.mock, "http://localhost:8765");

    served = { target: "mock", baseUrl: "http://localhost:9999" };
    await loadIrepsConfig({ force: true });
    eq(IREPS_CONFIG.baseUrl, "http://localhost:9999", "an explicit baseUrl always wins over target");
    eq(IREPS_CONFIG.target, "custom");

    served = { target: "mock", mockBaseUrl: "http://localhost:7000" };
    await loadIrepsConfig({ force: true });
    eq(IREPS_CONFIG.baseUrl, "http://localhost:7000");
    eq(IREPS_CONFIG.portals.mock, "http://localhost:7000", "portals follow config.json, not a built-in list");

    served = { target: "real" };
    servedLocal = { target: "mock" };
    await loadIrepsConfig({ force: true });
    eq(IREPS_CONFIG.target, "mock", "config.local.json overrides config.json's target");
    eq(IREPS_CONFIG.baseUrl, "http://localhost:8765");
    servedLocal = null;

    served = { target: "mock", mockBaseUrl: "http://localhost:7000" };
    await loadIrepsConfig({ force: true });
    let fetchCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("config.json")) fetchCalls++;
      throw new Error("network down");
    };
    await loadIrepsConfig({ force: true });
    eq(IREPS_CONFIG.baseUrl, "http://localhost:7000", "a failed config load keeps the previous target, never crashes");
    eq(fetchCalls, 1);

    await loadIrepsConfig();
    eq(fetchCalls, 1, "without force, an already-loaded config is not re-fetched");
  } finally {
    served = { target: "mock" };
    servedLocal = null;
    globalThis.fetch = stub;
    await loadIrepsConfig({ force: true }); // restore the mock default (via the stub) before undoing it, so every other test sees the real default
    globalThis.fetch = realFetch;
    globalThis.chrome = realChrome;
    eq(IREPS_CONFIG.baseUrl, "http://localhost:8765");
  }
});

await test("config (L8): a broken config.local.json is reported and ignored, not silently missing; the files are read once until forced", async () => {
  const realFetch = globalThis.fetch;
  const realChrome = globalThis.chrome;
  const reads = { base: 0, local: 0 };
  let local = "broken";
  globalThis.chrome = { runtime: { getURL: (p) => `file://fake/${p}` } };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("config.local.json")) {
      reads.local++;
      if (local === "missing") throw new TypeError("Failed to fetch");
      if (local === "broken") return new Response('{ "ecm": { "clientSecret": "x" ', { status: 200 });
      return new Response(JSON.stringify(local), { status: 200 });
    }
    reads.base++;
    return new Response(JSON.stringify({ target: "real", downloadLog: { enabled: true } }), { status: 200 });
  };
  try {
    const broken = await readConfigFiles({ force: true });
    eq(broken.local, null, "a broken local file is not applied");
    eq(broken.config.target, "real", "config.json still applies");
    await readConfigFiles();
    await readConfigFiles();
    eq(reads.base, 1, "read once for every loader of the page");
    local = { target: "mock" };
    const again = await readConfigFiles({ force: true });
    eq(reads.base, 2, "force reads again");
    eq(again.config.target, "mock", "config.local.json over config.json");
    local = "missing";
    eq((await readConfigFiles({ force: true })).local, null);
  } finally {
    globalThis.fetch = realFetch;
    globalThis.chrome = realChrome;
    await readConfigFiles({ force: true }); // the test page has no config.json: nothing is kept for later tests
  }
});

await test("config (L8): \"downloadLog\": false turns the log off like { enabled: false }; anything else leaves it on", () => {
  try {
    applyDownloadLogConfig({ downloadLog: false });
    eq(isDownloadLogEnabled(), false);
    applyDownloadLogConfig({ downloadLog: { enabled: "false" } });
    eq(isDownloadLogEnabled(), false);
    applyDownloadLogConfig({ downloadLog: { enabled: false } });
    eq(isDownloadLogEnabled(), false);
    applyDownloadLogConfig({ downloadLog: { enabled: true } });
    eq(isDownloadLogEnabled(), true);
    applyDownloadLogConfig({});
    eq(isDownloadLogEnabled(), true, "on unless turned off (as shipped)");
    applyEcmConfig({ ecm: { env: "prd" } });
    eq(ECM_CONFIG.env, "", "an unknown ecm.env is no ECM environment, never TEST: the direct ECM fails closed (8.7, ecm-tests.js)");
    applyEcmConfig({ ecm: { env: "prod" } });
    eq(ECM_CONFIG.env, "PROD");
  } finally {
    // as the page starts: the log on (no config.json here), the ECM settings at their defaults
    applyDownloadLogConfig({});
    applyEcmConfig({});
  }
});

await test("download (L4): a download Chrome never confirms is a failure, never 'saved'; a confirmed one gives Chrome's file name", async () => {
  const realChrome = globalThis.chrome;
  const item = { id: 41, state: "in_progress", filename: "C:/Users/x/Downloads/DocLink/a (1).xlsx" };
  globalThis.chrome = {
    runtime: {},
    downloads: { download: async () => 41, search: async () => [{ ...item }], onChanged: { addListener: () => {}, removeListener: () => {} } }
  };
  try {
    let thrown = null;
    try {
      await downloadBytes(new Uint8Array([1, 2]), { path: "DocLink/a.xlsx", confirm: { warnAfterMs: 10, giveUpAfterMs: 50 } });
    } catch (error) {
      thrown = error;
    }
    assert(thrown instanceof DownloadError, `an unconfirmed download fails (got ${thrown})`);
    item.state = "complete";
    const done = await downloadBytes(new Uint8Array([1, 2]), { path: "DocLink/a.xlsx", confirm: { warnAfterMs: 10, giveUpAfterMs: 5000 } });
    eq(done.filename, "a (1).xlsx", "the name Chrome actually used");
    eq(done.downloadId, 41);
  } finally {
    globalThis.chrome = realChrome;
  }
});

await test("messages (L3): $& and $1 in a detail are shown as written, not expanded by String.replace", () => {
  const d = describeError("RECON_SIGNIN_UNAVAILABLE", { detail: "a $& b $1 c $$" });
  assert(d.message.includes("a $& b $1 c $$"), d.message);
});

/* ------------------------------------------------------------- utilities */

await test("sanitiser removes scripts, handlers and javascript urls", () => {
  const dirty = `<div onclick="x()"><script>alert(1)</script><a href="javascript:void(0)">a</a><p>ok</p><iframe src="x"></iframe></div>`;
  const clean = sanitiseFragment(dirty);
  assert(!/script|iframe|onclick|javascript:/i.test(clean), `unsafe content survived: ${clean}`);
  assert(clean.includes("<p>ok</p>"), "safe content kept");
  eq(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});

await test("logger redacts cookies, session ids and Struts tokens", () => {
  const out = redact("Cookie: JSESSIONID=ABC123; path=/");
  assert(!out.includes("ABC123"), out);
  const tok = redact("org.apache.struts.taglib.html.TOKEN=deadbeef&zone=-1");
  assert(!tok.includes("deadbeef"), tok);
  const obj = redact({ status: 200, cookie: "JSESSIONID=XYZ", nested: { token: "t", size: 5 } });
  eq(obj.cookie, "[REDACTED]");
  eq(obj.nested.token, "[REDACTED]");
  eq(obj.nested.size, 5);
  const flags = redact({ sessionExpired: true, tokenFound: false, sessionId: "abc", token: 123456 });
  eq(flags.sessionExpired, true, "a boolean flag under a sensitive-looking key stays readable");
  eq(flags.tokenFound, false);
  eq(flags.sessionId, "[REDACTED]");
  eq(flags.token, "[REDACTED]", "numbers are still redacted (a security key can be numeric)");
});

await test("logger (M5): ECM secrets, JSON tokens, API keys and the Struts token field are redacted; document keys stay readable", () => {
  const cases = [
    ["client_id=doclink&client_secret=S3CR3T&grant_type=client_credentials", "S3CR3T"],
    ['{"access_token":"eyJhbGc.x.y","expires_in":300}', "eyJhbGc"],
    ['{"token": "abc123", "ok": true}', "abc123"],
    ['{"clientSecret":"CS-1"}', "CS-1"],
    ["x-api-key: K123", "K123"],
    ["?apikey=ZZ9&x=1", "ZZ9"],
    ['<input type="hidden" name="org.apache.struts.taglib.html.TOKEN" value="deadbeef">', "deadbeef"],
    ["<input value='cafe42' type=hidden name=org.apache.struts.taglib.html.TOKEN>", "cafe42"],
    ["refresh_token=RT1", "RT1"],
    ["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"]
  ];
  for (const [text, secret] of cases) assert(!redact(text).includes(secret), `${text} -> ${redact(text)}`);
  eq(redact('{"expires_in":300}'), '{"expires_in":300}', "harmless JSON untouched");
  eq(redact("the ECM secret is missing"), "the ECM secret is missing", "words in a sentence are not values");
  const obj = redact({ downloadKey: "po:27253922100240", doc_key: "ic:1|2|3", poKey: "6581067", keys: ["po:1"], clientSecret: "x", accessToken: "y", "x-api-key": "z", sessionId: "s", key: "k", code: "IREPS_SESSION_EXPIRED" });
  eq(obj.downloadKey, "po:27253922100240", "a document key is not a secret");
  eq(obj.doc_key, "ic:1|2|3");
  eq(obj.poKey, "6581067");
  eq(obj.keys[0], "po:1");
  eq(obj.code, "IREPS_SESSION_EXPIRED", "an error code stays readable");
  for (const k of ["clientSecret", "accessToken", "x-api-key", "sessionId", "key"]) eq(obj[k], "[REDACTED]", k);
});

await test("logger (8.8): session ids in a string, an OAuth code / state in a URL, escaped quotes and escaped JSON are redacted", () => {
  const cases = [
    ['{"JSESSIONID":"S3SS10N"}', "S3SS10N"],
    ['JSESSIONID: "S3SS10N"', "S3SS10N"],
    ["JSESSIONID='S3SS10N'", "S3SS10N"],
    ["sessionId=S3SS10N&x=1", "S3SS10N"],
    ["session_id: S3SS10N", "S3SS10N"],
    ['{"sessionId":"S3SS10N"}', "S3SS10N"],
    ["https://cglncbgakabfoenpkbaoigpclmgkklcl.chromiumapp.org/okta?code=0AUTHC0DE&state=ST4TE", "0AUTHC0DE"],
    ["https://cglncbgakabfoenpkbaoigpclmgkklcl.chromiumapp.org/okta?code=0AUTHC0DE&state=ST4TE", "ST4TE"],
    ["/api/auth/okta/extension/finish?code=0AUTHC0DE&state=ST4TE", "0AUTHC0DE"],
    ["https://x.test/okta#state=ST4TE&code=0AUTHC0DE", "0AUTHC0DE"],
    ["grant_type=authorization_code&code=0AUTHC0DE&redirect_uri=x", "0AUTHC0DE"],
    ["code=0AUTHC0DE&state=ST4TE", "0AUTHC0DE"],
    ["code=0AUTHC0DE&state=ST4TE", "ST4TE"],
    ["https://idp.test/v1/authorize?client_id=c&state=ST4TE&nonce=N0NCE&code_challenge=CH4LL&code_challenge_method=S256", "N0NCE"],
    ["https://idp.test/v1/authorize?client_id=c&state=ST4TE&nonce=N0NCE&code_challenge=CH4LL&code_challenge_method=S256", "CH4LL"],
    ['{"password":"pa\\"SSW0RD"}', "SSW0RD"],
    ['password: "pa SSW0RD"', "SSW0RD"],
    ['{\\"access_token\\":\\"eyJ0K3N\\",\\"expires_in\\":300}', "eyJ0K3N"],
    ['{\\"password\\":\\"pa\\\\\\"SSW0RD\\"}', "SSW0RD"],
    ['the answer: {"error":"x","password":"SSW0RD', "SSW0RD"],
    ['{"security_token": 135790}', "135790"]
  ];
  for (const [text, secret] of cases) assert(!redact(text).includes(secret), `${text} -> ${redact(text)}`);
  eq(redact('{\\"access_token\\":\\"eyJ0K3N\\",\\"expires_in\\":300}'), '{\\"access_token\\":\\"[REDACTED]\\",\\"expires_in\\":300}', "only the escaped value goes");
  eq(redact('{"password":"pa\\"SSW0RD","user":"u1"}'), '{"password":"[REDACTED]","user":"u1"}', "up to the value's own closing quote");
  for (const text of ["error_code=X&zipcode=560001&statecode=KA", '{"code":"IREPS_SESSION_EXPIRED","state":"running"}', "failed with code: IREPS_SESSION_EXPIRED", '{"sessionExpired":true,"tokenFound":false}', "IREPS session expired"]) {
    eq(redact(text), text, `left readable: ${text}`);
  }
});

await test("filename format", () => {
  eq(buildBillStatusFilename(new Date(2026, 8, 15, 12, 30, 42)), "IREPS_Bill_Status_2026-09-15_12-30-42.pdf");
  eq(buildBillStatusExportFilename(new Date(2026, 8, 15, 12, 30, 42)), "IREPS_Bill_Status_2026-09-15_12-30-42.xlsx");
  eq(buildBillStatusExportDownloadPath(new Date(2026, 8, 15, 12, 30, 42)), "DocLink/IREPS/IREPS_Bill_Status_2026-09-15_12-30-42.xlsx");
});

await test("Bill Status export: Excel workbook, one row per bill in BILL_FIELDS order, values verbatim", async () => {
  const result = parseBillStatus(await fixture("bill-status-page.html"), { filter: "Last 90 Days, All Zones" });
  const file = buildBillStatusExport({ ...result, fetchedAt: "2026-09-15T07:00:42.000Z" });
  eq(file.extension, "xlsx");
  eq(file.mimeType, XLSX_MIME_TYPE);
  eq(file.recordCount, result.recordCount);
  eq(file.columnCount, BILL_FIELDS.length);
  const text = new TextDecoder().decode(file.bytes);
  assert(text.startsWith("PK"), "zip container");
  assert(text.includes('name="Bill Status"') && text.includes('name="Info"'), "Bill Status + Info sheets");
  assert(text.includes("/epsn/admin/viewBills.do"), "source recorded on the Info sheet");

  const { headers, rows } = billStatusTable(result.bills);
  eq(headers.join("|"), BILL_FIELDS.map((f) => f.label).join("|"));
  eq(rows.length, result.recordCount);
  BILL_FIELDS.forEach((f, i) => eq(rows[0][i], result.bills[0][f.key] ?? null, f.key));
  let err = null;
  try {
    buildBillStatusExport({});
  } catch (e) {
    err = e;
  }
  assert(err, "invalid result rejected");
});

await test("table rows: header detection ignores empty cells; only <th> / <thead> rows are skipped as repeated headers", () => {
  const doc = new DOMParser().parseFromString(
    `<table><thead><tr><td>PO No.</td><td>CRN No.</td><td>Rly</td><td></td></tr></thead>
       <tbody><tr><td>PO No.</td><td>CRN No.</td><td>Rly</td><td>x</td></tr><tr><th>a</th><th>b</th></tr></tbody></table>`,
    "text/html"
  );
  const [head, lookalike, repeated] = Array.from(doc.querySelectorAll("tr"));
  const match = (label) => (["pono", "crnno", "rly"].includes(String(label).toLowerCase().replace(/[^a-z]/g, "")) ? "k" : null);
  eq(isHeaderRow(head, match), true, "3 of 3 non-empty cells match");
  eq(isMarkupHeaderRow(head), true, "row in <thead>");
  eq(isMarkupHeaderRow(lookalike), false, "data row that looks like labels is kept");
  eq(isMarkupHeaderRow(repeated), true, "all-<th> row");
});

/* ------------------------------------------------- side panel URL scope */

await test("url-scope: DocLink runs only on the config.json target portal; other tabs get the gate", async () => {
  const manifest = await (await fetch("../manifest.json")).json();
  const perms = manifest.host_permissions;
  const portals = { mock: "http://localhost:8765", real: "https://www.ireps.gov.in" };
  const mock = { baseUrl: portals.mock, target: "mock", portals };
  const real = { baseUrl: portals.real, target: "real", portals };
  const scope = (url, config) => classifyTabUrl(url, config, perms).scope;

  eq(scope("http://localhost:8765/", mock), TAB_SCOPE.ACTIVE_PORTAL, "mock portal root");
  eq(scope("http://localhost:8765/epsn/admin/viewBills.do?x=1", mock), TAB_SCOPE.ACTIVE_PORTAL, "mock portal page");
  eq(scope("https://www.ireps.gov.in/epsn/home/showHome.do", real), TAB_SCOPE.ACTIVE_PORTAL, "real portal");

  const other = classifyTabUrl("https://www.ireps.gov.in/epsn/home/showHome.do", mock, perms);
  eq(other.scope, TAB_SCOPE.OTHER_PORTAL, "real portal tab while target is mock: requests would go to localhost");
  eq(other.otherPortal, "real");
  eq(other.portalUrl, portals.mock, "the gate offers the configured portal");
  eq(scope("http://localhost:8765/", real), TAB_SCOPE.OTHER_PORTAL, "mock tab while target is real");

  const otherHost = classifyTabUrl("https://ireps.gov.in/epsn/home/showHome.do", real, perms);
  eq(otherHost.scope, TAB_SCOPE.PORTAL_OTHER_HOST, "IREPS without www: the same login, but DocLink calls www only");
  eq(otherHost.tabHost, "ireps.gov.in");
  eq(otherHost.portalUrl, portals.real, "the gate opens the configured portal");
  eq(scope("http://ireps.gov.in/", real), TAB_SCOPE.NOT_IREPS, "another scheme");
  eq(scope("https://evilireps.gov.in/", real), TAB_SCOPE.NOT_IREPS);

  for (const url of ["https://www.google.com/", "chrome://newtab/", "http://localhost:8766/", "https://localhost:8765/", "http://ireps.gov.in/", "about:blank", "", undefined, "not a url"]) {
    eq(scope(url, mock), TAB_SCOPE.NOT_IREPS, `not IREPS: ${url}`);
  }

  const custom = { baseUrl: "http://localhost:9999", target: "custom", portals };
  eq(scope("http://localhost:9999/", custom), TAB_SCOPE.MISCONFIGURED, "a config origin the manifest does not allow is reported, never silently used");
  eq(scope("https://www.google.com/", custom), TAB_SCOPE.MISCONFIGURED);
  eq(classifyTabUrl("http://localhost:9999/", custom, [...perms, "http://localhost:9999/*"]).scope, TAB_SCOPE.ACTIVE_PORTAL, "allowed once host_permissions include it");
});

await test("url-scope: match pattern grammar (scheme wildcard, host wildcard, ports, <all_urls>, invalid)", () => {
  const any = compileMatchPatterns(["*://*.example.com/*"]);
  eq(any("https://example.com/"), true, "the domain itself");
  eq(any("http://a.b.example.com/"), true, "subdomains");
  eq(any("https://example.com:8443/"), true, "any port when the pattern names none");
  eq(any("https://notexample.com/"), false);
  eq(any("ftp://example.com/"), false, "* scheme means http or https only");
  eq(compileMatchPatterns(["<all_urls>"])("https://anything.test/"), true);
  eq(compileMatchPatterns(["<all_urls>"])("chrome://extensions"), false);
  eq(compileMatchPatterns(["*://*/*"])("http://x.y/"), true);
  eq(compileMatchPatterns(["http://LOCALHOST:8765/*"])("http://localhost:8765/"), true, "host is case-insensitive");
  eq(compileMatchPatterns([])("http://localhost:8765/"), false, "no permissions, no panel");
  eq(compileMatchPattern("localhost:8765"), null, "scheme required");
  eq(compileMatchPattern("http://*foo.com/*"), null, "partial host wildcard");
  eq(compileMatchPattern("http://foo.com"), null, "path required");
  eq(compileMatchPattern(42), null);
});

/* ------------------------------------------------------------------- PDF */

await test("PDF: text wrapping never exceeds width and long words are broken", () => {
  const { wrapText, textWidth, FONTS } = pdfInternals;
  const lines = wrapText("word ".repeat(80) + "x".repeat(400), FONTS.regular, 8.6, 200);
  for (const line of lines) assert(textWidth(line, FONTS.regular, 8.6) <= 200.01, `line too wide: ${line}`);
  assert(lines.length > 5, "wrapped into multiple lines");
});

await test("PDF generation: valid structure, all records present, selectable text", async () => {
  const result = parseBillStatus(bigFixture(120), { now: new Date(2026, 8, 15, 12, 30, 42) });
  const pdf = await generateBillStatusPdf(result, { compress: false });
  const text = new TextDecoder("latin1").decode(pdf.bytes);
  assert(text.startsWith("%PDF-1.4"), "pdf header");
  assert(text.trimEnd().endsWith("%%EOF"), "pdf trailer");
  assert(pdf.pageCount > 20, `expected many pages, got ${pdf.pageCount}`);
  eq((text.match(/\/Type \/Page\b/g) || []).length, pdf.pageCount, "page objects");
  assert(text.includes("(INV-1)") && text.includes("(INV-120)"), "first and last bill present");
  assert(text.includes(`Page ${pdf.pageCount} of ${pdf.pageCount}`), "footer page numbers");
  const xrefPos = text.lastIndexOf("\nxref\n") + 1;
  const startxref = parseInt(text.slice(text.lastIndexOf("startxref") + 9).trim(), 10);
  eq(startxref, xrefPos, "startxref offset");
  const entries = text.slice(xrefPos).split("\n").slice(2).filter((l) => / n $/.test(l) || / n$/.test(l));
  entries.forEach((entry, i) => {
    const offset = parseInt(entry.slice(0, 10), 10);
    assert(text.slice(offset, offset + 12).startsWith(`${i + 1} 0 obj`), `xref entry ${i + 1} wrong (offset ${offset})`);
  });
});

await test("PDF generation from the real layout fixture includes every bill and the recovery lines", async () => {
  const html = await fixture("bill-status-page.html");
  const result = parseBillStatus(html, { filter: "Last 90 Days, All Zones" });
  const pdf = await generateBillStatusPdf(result, { compress: false });
  const text = new TextDecoder("latin1").decode(pdf.bytes);
  assert(text.includes("(13240000000101)"), "first contract present");
  assert(text.includes("(GST TDS DEDUCTION: 52244.1)"), "recovery line present");
  assert(text.includes("(#VARY IN SCHEDULE B- COST OF MATERIAL PLEASE CHECK)"), "reason present");
  assert(text.includes("Last 90 Days, All Zones"), "filter present");
  assert(!text.includes("FAKE-TOKEN"), "token never reaches the PDF");
});

await test("PDF generation: compressed output and empty result", async () => {
  const result = parseBillStatus("<html><body><h3>Bill Status</h3><p>No records found</p></body></html>");
  const pdf = await generateBillStatusPdf(result);
  eq(pdf.pageCount, 1);
  const text = new TextDecoder("latin1").decode(pdf.bytes);
  assert(text.includes("/FlateDecode"), "compressed streams used when CompressionStream exists");
});

await test("PDF generation: long recovery details wrap and cards split across pages", async () => {
  const html = `<table><tr><th>Contract No</th><th>Bill No</th><th>Status</th><th>Net Amt</th><th>Recovery Details</th></tr>
    <tr><td>C1</td><td>B1</td><td>Returned</td><td>10</td><td>${"Very long recovery detail line number N with amount 1,234.56. ".repeat(200)}</td></tr></table>`;
  const result = parseBillStatus(html);
  const pdf = await generateBillStatusPdf(result, { compress: false });
  const text = new TextDecoder("latin1").decode(pdf.bytes);
  assert(pdf.pageCount >= 2, `expected the card to split, got ${pdf.pageCount} page(s)`);
  assert(text.includes("\\(continued\\)"), "continued header present");
});

/* ------------------------------------------------------------------- CRN */

currentSuite = "crn";
await runCrnTests({ test, assert, eq, rejects, fixture, FAKE_TOKEN });
currentSuite = "rnote";
await runRnoteTests({ test, assert, eq, rejects, fixture, FAKE_TOKEN });
currentSuite = "ma";
await runMaTests({ test, assert, eq, rejects, fixture, FAKE_TOKEN });
currentSuite = "po";
await runPoTests({ test, assert, eq, rejects, fixture, FAKE_TOKEN });
currentSuite = "ic";
await runIcTests({ test, assert, eq, rejects, fixture, FAKE_TOKEN });
currentSuite = "recon";
await runReconTests({ test, assert, eq });
currentSuite = "ecm";
await runEcmTests({ test, assert, eq });
currentSuite = "ecm-direct";
await runEcmDirectTests({ test, assert, eq });
currentSuite = "download-log";
await runDownloadLogTests({ test, assert, eq });
currentSuite = "export-save";
await runExportSaveTests({ test, assert, eq });
currentSuite = "recon-auth";
await runReconAuthTests({ test, assert, eq });
currentSuite = "batch";
await runBatchTests({ test, assert, eq, rejects, fixture, FAKE_TOKEN });
currentSuite = "bill-upload";
await runBillUploadTests({ test, assert, eq, rejects, fixture });
currentSuite = "sanitizer";
await runSanitizerTests({ test, assert, eq });
currentSuite = "scheduler";
await runSchedulerTests({ test, assert, eq });

/* ---------------------------------------------------------------- report */

for (const r of results) {
  const li = document.createElement("li");
  li.className = r.ok ? "pass" : "fail";
  li.textContent = `${r.ok ? "PASS" : "FAIL"} ${r.name}${r.ok ? "" : `\n${r.error}`}`;
  list.append(li);
}
const failed = results.filter((r) => !r.ok).length;
document.getElementById("summary").textContent = `DOCLINK_TESTS ${results.length - failed}/${results.length} passed${failed ? ` (${failed} FAILED)` : ""}`;
document.body.dataset.done = "1";

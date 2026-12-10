# DocLink: Testing Guide

This guide explains how to test the DocLink Chrome extension step by step.
You do **not** need access to the real IREPS portal for Parts A to C; a local
mock portal is included. Part D covers the real portal once access is
available.

Folder used throughout: the repository folder (the one with `manifest.json`).
Every command below runs from there, in PowerShell, Git Bash, macOS or Linux.

Requirements: Google Chrome 116 or newer, Node.js 22.22+ or 24.15+.

---

## Part A: Automated tests (no browser setup)

Open a terminal in the repository folder and run:

```bash
npm install          # once: the test and build tools (devDependencies)
npm test             # every suite; the exit code is 0 only when everything passed
npm run lint         # ESLint
```

Expected output (the counts grow with the suites):

```
DOCLINK_TESTS <n>/<n> passed
NODE_TESTS <n>/<n> passed
BILL_FLOW_CHECK passed: ...
```

`npm test -- browser`, `npm test -- node` and `npm test -- bill` run one part;
`npm test -- browser --only=po,ic` only some browser suites. Chrome is found
at its usual install path (set `CHROME_PATH` otherwise). `npm run verify` runs
lint, every test and the production build; run it before every pull request.

These tests cover the real `viewBills.do` flow with a fake IREPS (empty POST →
token → Show Results → parsed bills, session expired, token missing, HTTP 500,
no records, token retry), form extraction (TOKEN, 35 zones, searchRange
controls, DOM and regex paths), request building (Last 90 Days, date range,
railway zone, 180-day validation), the block parser (REGISTERED / RETURNED /
PASSED / PAYMENT MADE, Reason For Return, Recovery Details, `----` and `NA`,
repeated `table#table_id`, no de-duplication, validation warnings), the legacy
table parser, session detection, the HTML sanitiser, log redaction, filename
format and the PDF writer.

The CRN tests (`test/crn-tests.js`) cover the shared `searchPO.do` flow with a fake
IREPS (`searchParam=showPage` → token → CRN "Show Results" with the exact
captured body including the duplicate `searchCriteria`, session expired,
token missing, HTTP 500, fresh-token retry, no CRNs, IREPS error message),
PO Search form extraction (TOKEN, 41 railways, searchCriteria options,
searchRange labels, DOM and regex paths), request building (PO number / date
range / railway / page size validation, page-link requests), the CRN parser
(Fresh Supply, Warranty Replacement, Warranty & Re-inspection, Not For
Payment / Signed / Paid / CO6 Number Allotted, rows with and without bill
details, `/MMIS/CONS/` vs `/MMIS/CRC/WAR/` vs `/sbill/` links, header order
independence, rows without a CRN number), pagination (25 CRNs over 3
server-side pages), the ZIP and .xlsx writers (package parts, well-formed
XML, escaping, frozen header, auto-filter), the CSV writer and the CRN export
(column set, verbatim values, Info sheet, complete paginated result).

The R-NOTE tests (`test/rnote-tests.js`) cover the same shared flow with
`searchCriteria=RNOTE` (endpoint, POST, fresh token, railway / date / PO /
pageNo / recordsPerPage preserved, unsupported criteria rejected), the
layout-agnostic R-NOTE parser on the assumed fixture (typed fields,
`rawColumns`, links, document link taken from the row - never the CRN path,
unrelated links ignored, missing link handled, columns in any order, the CRN
table not mistaken for an R-NOTE table and vice versa), login-page
detection, the R-NOTE error codes, pagination (25 R-NOTEs over 3 pages) and
the R-NOTE export (page columns + link columns, xlsx sheet "R-NOTE", csv).

To look at a sample PDF produced by the PDF engine:

```bash
node test/make-sample-pdf.mjs DocLink-sample.pdf
```

Then open `DocLink-sample.pdf` in any PDF viewer.

---

## Part B: Load the extension in Chrome

1. Open Chrome and go to `chrome://extensions`.
2. Turn on **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select the repository folder (the one with `manifest.json`).
5. DocLink appears in the list with no errors.
6. Click the puzzle-piece icon in the toolbar and **pin** DocLink.

Whenever you change a file or switch targets (Part C), click the **reload**
icon on the DocLink card in `chrome://extensions`.

---

## Part C: Full workflow test with the mock IREPS portal

The mock portal serves the same page path as IREPS
(`/epsn/admin/viewBills.do`), answers the empty POST with the Bill Status
form and a fresh fake Struts token, validates the "Show Results" POST exactly
like the real form (all seven fields, single-use token, date rules), simulates
the security-key login by issuing the same `JSESSIONID` (+ F5 `TS01b82797`)
cookies the real portal sets (random values, remembered server-side; a cookie it
did not issue, or one expired via `/mock/session/expire`, gets the login page
like the real portal), and can be switched to different
scenarios from its home page.

### C1. Start the mock portal

Terminal 1 (leave it running):

```bash
node test/mock/mock-ireps-server.mjs
```

You should see:

```
[mock-ireps] listening on http://localhost:8765  (scenario: auto)
```

### C2. Point DocLink at the mock portal

Open `config.json` (in the repository folder) in any text editor
and make sure it reads:

```json
{
  "target": "mock",
  ...
}
```

That is the only file that ever needs to change to switch targets - no
terminal command is required. (If you have a terminal handy, `node
test/mock/switch-target.mjs mock` does the same one-line edit.)

Then go to `chrome://extensions` and click **reload** on DocLink.

Both `http://localhost:8765/*` and `https://www.ireps.gov.in/*` are declared
in `manifest.json`, so `config.json` is genuinely the only thing that
changes - manifest.json is never touched by switching targets. (This is the
repository copy. A production build, `npm run build`, keeps only the real
portal, so it cannot be pointed at the mock; `npm run build -- --allow-mock`
makes a build that can.)

### C2b. Test: DocLink belongs to its tab and only runs on the configured portal

Each tab has its own DocLink panel. Chrome hides it when you switch to
another tab and shows it again, exactly as you left it, when you come back.
Its tools appear only while that tab is on the portal `config.json` targets
(here the mock portal, `http://localhost:8765`). Nothing is sent to IREPS
from any other page.

1. On the mock portal tab, click the DocLink icon. The normal DocLink screen
   appears with a session check (Connected or Login Required).
2. Switch to another tab (e.g. Google). DocLink disappears.
3. Switch back to the mock portal tab. DocLink is back, unchanged.
4. Start a download, switch away and back: its progress or result is still
   there (the download keeps running while the panel is hidden).
5. Close DocLink on the mock tab, switch away and back: it stays closed.
6. On a non-IREPS tab, click the DocLink icon. It shows **Go to IREPS and
   log in**; **Open IREPS** loads the configured portal in that same tab and
   DocLink switches to its normal screen.
7. Open `https://www.ireps.gov.in/` in a tab while the target is `mock` and
   open DocLink there: it says **This tab is the real IREPS portal** and
   explains how to switch target.
8. Optional: set `"baseUrl": "http://localhost:9999"` in `config.json` and
   reload DocLink. DocLink shows **DocLink configuration error**, because
   that origin is not in `manifest.json` host_permissions. Remove the line
   and reload again.

### C3. Test: logged out (Acceptance Test 2)

1. Open a new tab at http://localhost:8765/, which shows the IREPS-style login page
   (User Id / Password are decorative; the real portal uses a security key).
2. Click the DocLink toolbar icon.
3. Header should show **IREPS ● Login Required**.
4. Click **Download Bill Status**.

Expected:

- The popup shows **IREPS Login Required** with the four instructions.
- No PDF is created in `Downloads/DocLink/IREPS/`.
- Clicking **Open IREPS** opens the mock home page in a new tab.

### C4. Test: logged in, successful download (Acceptance Test 1)

1. On the mock login page click **Login with security key (simulated)**.
   The Bidder Home Page opens (IREPS look: header, left menu with **View Bills
   Status** and **View & Manage Contracts**) with a green "Logged in" notice. The browser now
   holds a `JSESSIONID` cookie shaped like the real portal's; DocLink never
   reads it, Chrome attaches it to every DocLink request.
2. Open DocLink. Header shows **IREPS ● Connected**.
3. Click **Download Bill Status**.

Expected:

- Stages appear in order: Checking IREPS session → Retrieving Bill Status →
  Processing bills → Generating PDF → Downloading.
- Popup shows **✓ Bill Status downloaded successfully**, "Records found: 6",
  "Search: Last 90 Days, All Zones" and the filename, e.g.
  `IREPS_Bill_Status_2026-09-15_14-05-12.pdf`.
- The mock terminal shows two requests: `POST viewBills.do page` followed by
  `POST viewBills.do search … zone=-1 searchRange=1`.
- Footer shows "Last Bill Status download" time and "Status: Downloaded successfully".
- The PDF exists in `Downloads/DocLink/IREPS/`. **Show in folder** opens it.

Open the PDF and check:

| Check | Expected |
|---|---|
| Heading | "IREPS BILL STATUS" with Source / Retrieved / Filter "Last 90 Days, All Zones" / Records 6 |
| Bill #1 (REGISTERED) | CO7 No, CO7 Date and Payment Advice Date show "-" (IREPS printed `----` / `NA`) (Acceptance Test 6) |
| Bill #2 (RETURNED) | Bill Number "-", Reason for Return "#VARY IN SCHEDULE B- …" |
| Bill #3 (PAYMENT MADE) | CO7 filled, Recovery Details on three lines (GST TDS DEDUCTION / INCOME TAX / OTHER CHARGES) (Acceptance Test 7) |
| Bill #3 and Bill #6 | Same Bill Number 9001000103 with different statuses: both present, nothing de-duplicated |
| Text | Selectable and searchable (Cmd+F for "13010326020001") |

### C4b. Test: search options

Open **Search options** in the popup (above the Download button).

| Option | Expected |
|---|---|
| Railway Zone = ICF (list comes from the IREPS page, 35 entries) | Mock log shows `zone=13 searchRange=3`; PDF filter "Railway Zone: ICF" |
| Custom date range, From 01/08/2026 To 31/08/2026 | Mock log shows `searchRange=2 dateFrom=01/08/2026 dateTo=31/08/2026` |
| Custom date range, longer than 180 days | Popup shows **Invalid search options** before any request is sent |
| Open the Railway Zone list (Chrome 135 or later) | The list opens in DocLink's style: white rounded panel, the chosen zone in teal, a pale teal row under the mouse. Chrome 116-134 shows its own list |

### C5. Test: download twice (Acceptance Test 8)

Click **Download Bill Status** again.

Expected: a second PDF with a different timestamp. The first file is not
overwritten. (Two downloads within the same second get " (1)" appended.)

### C6. Test: other scenarios (Acceptance Tests 3, 4, 5)

Open the mock control panel at http://localhost:8765/mock/ (also linked from the
foot of every mock page), click a scenario link, then open DocLink and click
**Download Bill Status** (or **Try again**).

| Scenario link | Expected popup result | PDF created? |
|---|---|---|
| `large` | "Records found: 300". PDF contains Bill #1 … Bill #300 with no truncation (Test 5) | Yes |
| `expired` | **IREPS login required** view (Test 3) | No |
| `login` | **IREPS login required** view | No |
| `redirect-login` | **IREPS login required** view (302 to the login page) | No |
| `no-records` | **No Bill Records Found** notice | No |
| `token-missing` | **IREPS form token not found** | No |
| `token-invalid` | **Unable to recognise the IREPS response** (DocLink retried once with a fresh token; mock log shows two rejected searches) | No |
| `http500` | **Unable to retrieve Bill Status**: "…(IREPS returned HTTP 500)…". Button is usable again (Test 4) | No |
| `slow` | Progress stays on "Retrieving Bill Status…" about 6 seconds, then completes | Yes |
| `legacy` | Old single-table layout still downloads (3 records) | Yes |
| `auto` | Back to normal cookie-driven behaviour | - |
| `/mock/session/expire` (link on the home page) | Session timed out server-side while the browser still holds the cookie: **IREPS login required** view; log in again on the mock to continue | No |

Network failure: stop the mock server with **Ctrl+C** in Terminal 1, then
click Download. Expected: **Unable to retrieve Bill Status**: "…(IREPS could
not be reached). Check your network connection and try again." Restart the
server afterwards.

### C7. Test: popup closed during a download

1. Set scenario `slow`, click **Download Bill Status**, then click anywhere
   outside the popup to close it.
2. Wait 15 seconds (two slow requests) and open the popup again.

Expected: the popup shows **✓ Bill Status downloaded successfully** and the
PDF was saved even though the popup was closed.

### C8. Test: printable preview

After any successful download, click **Open printable preview**.

Expected: a new tab with the same bills rendered as cards. **Download PDF**
saves another copy; **Print / Save as PDF** opens Chrome's print dialog.

### C9. Test: Upload Bill to IREPS (bill upload) with the mock portal

The mock answers the supplier bill calls (`/epsn/ct/*`) and the ECM calls of the
bill upload (`test/mock/mock-bill-upload.mjs`), and serves the bill screens of
`BILL SUBMISSION-Screen shot of IREPS.docx` (`test/mock/mock-bill-screens.mjs`,
`test/mock/bill-entry-page.html`), so the whole flow runs without creating a real
draft bill. Start at the test hub, **http://localhost:8765/mock/bill/**: it lists
the test receipts and what each one tests, and has the reset.

**DocLink does not type into the IREPS boxes.** It posts the values to the same
endpoints. To see where each value landed, open the bill's **field check**
(`/mock/bill/check?billRegNo=`) or **Open bill** on the PO's *Bills for Pay* tab,
which shows the saved values in the boxes, in green. The field check works out
what it expects from the mock's own data, not with DocLink's code.

To run DocLink's bill code against all the test receipts without a browser:

```
node test/mock/bill-flow-check.mjs
```

That doesn't cover the search parsers, the panel or sending from the tab, so the
steps below still matter. Reopening a draft through **Open bill** is a mock
assumption: how the portal does it has not been captured (`upload.md` section 11).

To use the mock ECM as well, add to `config.local.json` (and reload DocLink):

```json
{ "ecm": { "domain": "http://localhost:8765", "clientId": "mock", "clientSecret": "mock" } }
```

Remove it again afterwards: IC / PO / MA "Save to ECM" needs the real ECM.

1. Logged in on the mock, scenario `auto`. Open DocLink and click
   **Bill** on the *Upload* card. The values for the steps below, plus a
   matching invoice PDF, are in `test/mock/sample_upload.json` and
   `test/mock/sample.pdf`.
2. PO Number `11260000100001`, **Find R-Notes / CRNs**. Expected: R-Note
   4800000001 (87 Set, RO 48300000001) selectable; with the PO left blank
   the R-NOTE rows and the mock's CRN rows appear, and only the receipts on the
   test hub can be selected - e.g. 0600000002 shows "Rnote Not Published",
   1000000003 "IREPS already shows bill 3999001", the other CRNs "Paid" /
   "Signed" / ...
3. Select 4800000001, keep **Find it in ECM**, click **Prepare bill**.
   Expected (mock terminal): `fetchPODetails`, `populatePayAuthList`,
   `populatePOSrList`, `getAjaxData`, `populateROList`, `populateRODetails`
   and `[mock-ecm] RetrieveInvoiceData` - no `saveBillHeader`. The header
   shows invoice 1331000901, 812656.56, supplier GSTIN 33AAGCS8525B1ZL
   (source "ECM division WABHSR"), state of supply 37 Andhra Pradesh, place
   DLS/VSKP, no checks.
4. Change *Place of supply*: **Create draft bill** is disabled until you click
   **Apply my changes and check again**.
5. Tick the confirmation, click **Create draft bill in IREPS**. Expected:
   "Draft bill 3900001 created in IREPS", dispatch no. 4900001, item values
   688692.00 + 123964.56 = 812656.56, IGST 18 %, inspection agency TPI.
   The mock terminal shows `draft bill 3900001 created` and `item saved`.
6. Step **5. Sign & upload to IREPS** appears by itself once the item is
   saved. There is no **Get documents from ECM** button, no file to pick and
   no description to type. Expected:
   - mock terminal: `[mock-ecm] NXQL 1331000901: ...` and
     `[mock-ecm] NXQL 11260000100001: ...`; nothing new in `Downloads`;
   - Invoice, GC/WC, Modvat, WTC, IC and PO copy "in ECM" and ticked, each
     with "Description in IREPS: ..."; E-Declaration and DP/MA "not in ECM",
     without a tick;
   - under the button: "The IREPS signer opens for each of the 6 ticked
     documents: select your DSC and enter the PIN each time. ...".

   **Sign & upload to IREPS** on the mock stops at the Invoice with "The IREPS
   bill page did not show your registered DSC (certThumbprint)", and nothing
   is registered: the mock's bill page has no DSC and the mock has no signer.
   Signing needs live IREPS with the IREPS signer running;
   `bill-flow-check.mjs` signs with a simulated signer. *Finish in IREPS* lists
   the remaining manual steps, with the documents not on the bill yet.
7. **Start over**, search the same PO again: R-Note 4800000001 is now greyed
   out with "IREPS already shows bill 3900001". To test it again, follow *Start
   again* on the test hub: **Delete all mock bills** alone is not enough, because
   DocLink keeps its own record of the bills it created. For one receipt, delete the
   mock bills, Prepare it again, then tick *I want to create a new bill for this
   receipt* and click **Start fresh for this receipt**. The box then reads
   "DocLink forgot draft bill 3900001, so you can create a new bill for this
   receipt. The old draft is still in IREPS: find it on the PO's Bills for Pay
   tab ...", and once the new bill's item is saved, *Finish in IREPS* ends with a
   reminder to delete draft bill 3900001.
8. PO `05260000100004` (R-Note 4400000004): the place of supply
   "Coaching Depot/Guwahati" is cut to 20 characters - a warning that must be
   ticked as read before **Create** is enabled; IGST to Assam, CONSG, and
   E-Declaration instead of IC among the documents.
9. **From a JSON file** instead of ECM: pick `test/mock/sample_upload.json`.
   With R-Note 4800000001 selected the line under the picker reads
   "sample_upload.json: 1 invoice. This receipt: invoice 1331000901, amount
   812656.56"; with 4400000004 it says the file has no invoice for that
   receipt and lists what it holds. **Prepare bill** for 4800000001 shows the
   same header as step 3, with "JSON file sample_upload.json" as the source of
   the invoice values, and no `RetrieveInvoiceData` in the mock terminal. A
   file that is not JSON, or has no `invoices`, is refused when picked. An
   invoice with `"salesInvoiceDate": 20261030` stops Prepare with 'Invoice
   date "20261030" is a number, but not a date in milliseconds...'.
10. **Enter it by hand** instead of ECM: leave the HSN empty and click
   **Prepare bill** - "Invoice details incomplete". An HSN such as "12" is
   refused the same way at Prepare ("must be 4 to 8 digits"), and the mock
   terminal shows no IREPS call for it. With every field filled
   the flow is the same as with ECM. The test hub's receipt with a bad HSN
   code in the ECM (PO `04260000100008`) stops at Prepare too; in
   `bill-flow-check.mjs` it is the "Bad HSN code" case, ending
   `stopped-before-write`.
11. **A lost answer.** With R-Note 4800000001 billable again (*Start again* on
    the test hub, step 7):
    1. Prepare R-Note 4800000001.
    2. Set the mock scenario to `http500`.
    3. Tick the confirmation and click **Create draft bill in IREPS**.
    4. Expected:
       - "Check IREPS before you go on ... invoice 1331000901 (PO
         11260000100001, PO Sr 001) ... HTTP 500";
       - **Create** stays disabled;
       - the red box asks "I checked the PO's Bills for Pay in IREPS: there is
         no draft bill for invoice 1331000901".
    5. Set the scenario back to `auto` and Prepare again: the stop remains.
    6. Tick the box and click **Allow creating the bill again**: **Create**
       works.

### C9a. Test: R-NOTE downloads still work with the captured layout

The mock's R-NOTE results now use the captured layout (`rnote-results-real.html`),
see C9c.

### C9b. CRN download with the mock portal

The mock also serves the CRN workflow: `POST /epsn/searchPO.do` with
`searchParam=showPage` returns the PO Search page with a fresh token, and the
CRN search (`searchCriteria=CRN`) is validated exactly like the real form
(all fields, duplicate `searchCriteria`, single-use token) and answered with
the CRN result table.

1. Make sure the mock shows "Logged in" and scenario `auto`.
2. Open DocLink. The *Download IREPS CRN* card looks like the Bill Status
   card: a collapsed **Search options** line reading "Last 180 Days, All
   Railways · Excel". Expand it: Range (Last 180 Days / Date range / PO
   number), Railway and File format. The Railway list is filled from the mock's
   PO Search page the first time options are opened (All railways, Banaras Locomotive
   Works, … 41 entries), and the R-NOTE card gets the same list.
3. Click **Download CRN** in the card (defaults: All railways, Last 180 Days, Excel).
   Progress and any error appear inside the CRN card.

Expected:

- Steps run through: Checking IREPS session → Searching CRNs → Reading CRN
  records → Building the export file → Downloading, then
  **✓ CRN export downloaded successfully**, "CRN records exported: 8 (Excel
  (.xlsx))", "Search: Last 180 Days, All Railways" and the filename, e.g.
  `IREPS_CRN_2026-09-21_12-30-42.xlsx`.
- Mock terminal: `POST searchPO.do page` followed by
  `POST searchPO.do search  criteria=CRN| rly=-1 searchRange=1 pageNo=1 recordsPerPage=20`.
- The file is in `Downloads/DocLink/IREPS/CRN/`; **Show in folder** opens it.

Open the workbook and check:

| Check | Expected |
|---|---|
| Sheet "CRN" | Bold, frozen header row with a filter; 8 data rows; 26 columns from `#` to `Return Reason` (no link columns, like the portal's export) |
| Row 1 | RR-PR-WC-1001-25-26-01, Warranty Replacement, Claim No. 013801-26-10001, CR, CRN No. 013801-26-20001, Not For Payment |
| Row 3 | Fresh Supply, Signed, Bill Reg No. 9001000203, Claim Amount 125000.8 (text, exactly as printed) |
| Row 6 | Challan No. empty (IREPS printed `nil`), Return Reason "# PO Modification Required. Kindly attach M.A. for DP extension." |
| Sheet "Info" | Source, Retrieved, Filter, Records 8, Result pages fetched 1, a warning for row 8 |

4. Search options → File format = CSV (.csv) → **Download CRN**: a `.csv`
   with the same 26 columns and 8 rows (UTF-8, opens in Excel).
5. Search options: Railway = Central Railway → mock log `rly=01`, 2 records.
   PO Number `LR-SCR-2026-0003` → `searchRange=3`, 1 record. From/To dates
   inside 180 days → `searchRange=2`. A range over 180 days is rejected in
   the popup before any request.

| Scenario link | Then | Expected |
|---|---|---|
| `crn-paged` | Download CRN | Mock log shows the search followed by two page-link POSTs (`pageNo=2`, `pageNo=3`, no token); "CRN records exported: 47 across 3 result pages"; the workbook has 47 rows |
| `crn-large` | Download CRN | 300 rows in the workbook, `#` runs 1…300 |
| `no-records` | Download CRN | **No CRNs Found** notice; no file |
| `expired` / `login` | Download CRN | **IREPS login required** view; no request beyond the first |
| `token-missing` | Download CRN | **IREPS form token not found** |
| `token-invalid` | Download CRN | **Unable to recognise the CRN results** (two rejected searches in the mock log = one retry) |
| `http500` | Download CRN | **Unable to open IREPS PO Search** (IREPS returned HTTP 500) |
| `slow` | Download CRN | Progress stays on "Searching CRNs…" about 12 seconds, then completes |
| Logged out (click Logout on the mock) | Download CRN | **IREPS login required**; no file |

6. Close the panel during a `slow` **Download CRN** and reopen it: the CRN
   card shows the progress again, and the file is saved even though the
   panel was closed.
7. Date range without dates, or PO number without a number, then Download:
   the card shows **Invalid search options** with the reason; nothing is sent.
8. Click **Download CRN** and immediately **Download R-NOTE**: the R-NOTE
   card shows **Download Already Running** (one PO Search download at a
   time); the CRN download completes normally.

### C9c. R-NOTE download with the mock portal

R-NOTE uses the same PO Search flow; the mock answers `searchCriteria=RNOTE`
with the **captured** R-NOTE layout (`test/fixtures/rnote-results-real.html`,
fictitious values): `Sr. No., Dept / Rly. Unit, PO No., PO Date, PO_SR,
RNOTE No., RNOTE Date, RNOTE Qty, RO No., RO Date, DRR No., Bill Claim`, the
payment columns and `Action(s)`, with R-Note PDFs under
`/ireps/etender/pdfdocs/MMIS/RN/…`. (The automated R-NOTE tests still use the
older assumed layout, `rnote-results-page.html`, to show the parser does not
depend on the column set.)

With the captured layout the counts below are 4 rows and 26 columns (24 page
columns, then *R-Note Document Link* and *Other Links*); row 1 is
4800000001 with its R-Note PDF link, row 3 carries bill 3999001.

1. Logged in on the mock, scenario `auto`. Open DocLink; the *Download IREPS
   R-NOTE* card has its own **Search options** (same controls as CRN).
2. Click **Download R-NOTE** in the card.

Expected:

- Steps "Checking IREPS session → Searching R-NOTEs → Reading R-NOTE
  records → Building the export file → Downloading", then **✓ R-NOTE export
  downloaded successfully**, "R-NOTE records exported: 3 (Excel (.xlsx))".
- Mock terminal: `POST searchPO.do page` then
  `POST searchPO.do search  criteria=RNOTE| rly=-1 searchRange=1 pageNo=1 recordsPerPage=20`.
- `Downloads/DocLink/IREPS/RNOTE/IREPS_RNOTE_<timestamp>.xlsx`: sheet
  "R-NOTE" with 3 rows and 15 columns (the 13 page columns, then *R-Note
  Document Link* and *Other Links*). Row 1: RN-013801-26-40001, CR, Accepted,
  document link filled. Row 2: bill link listed under *Other Links*, not as
  the document. Row 3: RN-013803-26-40003, Rejected, document link empty,
  and a warning on the "Info" sheet.
3. The CRN scenarios of C9b (`crn-paged`, `crn-large`, `no-records`,
   `expired`, `token-invalid`, `http500`, `slow`) behave the same for
   R-NOTE (`crn-paged` → "47 across 3 result pages", `crn-large` → 120 rows).
4. Start a `slow` R-NOTE download, go **Back**, open **Download CRN** and
   click **Download CRN**: **Download Already Running** is shown until the
   R-NOTE job finishes (one PO Search job at a time).

### C9d. MA copies with the mock portal

The mock answers `searchCriteria=MA` with an MA table modelled on the real
capture. In scenario `auto` it generates 14 MAs dated today, yesterday and
the two days before (so the popup's default "today" finds some), with PO
links `/mock/po/<PO>.pdf` and MA links `/mock/ma/<PO>_<MA>.pdf`
(title="View/Download MA"). Every 9th MA has no MA link.

1. Logged in on the mock, scenario `auto`. Open DocLink → **Download MA**.
   The view shows *MA Date: Single date* with today's date preselected and
   the Railway list filled.
2. Click **Search MAs**.

Expected: "MA Results (N of 14)" with only today's MAs, each showing MA
number, PO, unit, PO date and MA date. Mock log:
`POST searchPO.do search  criteria=MA| rly=-1 searchRange=1 pageNo=1 recordsPerPage=2000`.

3. Tick two MAs → **Download Selected (2)**: chips go Queued → Downloading →
   Completed; "✓ 2 MA copies downloaded"; files
   under the name IREPS gives them (e.g. `07250369100001_007001.pdf`; `MA_<PO>_<MA>.pdf`
   only when IREPS gives none) in `Downloads\DocLink\IREPS\MA\<today YYYY-MM-DD>\`.
   Each PDF opens and reads "MODIFICATION ADVICE".
4. **Download All**: all of today's MAs; an MA without a link shows Failed
   with the tooltip "MA copy link not found".
5. Date range covering the last 4 days → 14 results; *All (Last 180 Days)*
   → 14; a date with no MA → **No MA copies found** with the count IREPS
   returned.

| Scenario link | Then | Expected |
|---|---|---|
| `crn-large` | Search MAs (All) | 200 MAs, Download All runs 3 at a time |
| `ma-pdf-login` | Download All | First PDF fails with the session message, the rest are not attempted; **IREPS session expired** ("Please log in again and retry the MA download.") and **Retry failed downloads** |
| `ma-pdf-404` | Download All | Every MA Failed, tooltip "IREPS returned HTTP 404"; nothing saved |
| `expired` / `login` | Search MAs | **IREPS login required** view |
| `http500` | Search MAs | **Unable to open IREPS PO Search** |

6. Close the popup during a Download All and reopen it: the MA view is
   restored with live chips.

### C9e. PO / Inspection Certificate download with the mock portal

The mock knows one PO with both a PO PDF and 4 issued Inspection
Certificates - `27253922100240` (the example used throughout this feature's
design) - plus a second PO (`05220028100004`) with a PO PDF but no ICs, so
both the success and the "no ICs yet" paths can be exercised. PO search
answers `searchCriteria=PO` on the same `searchPO.do` endpoint as CRN/R-NOTE/
MA; the IC search uses a different endpoint,
`POST /epsn/tpi/vendorInspectionCallList.do`.

1. Logged in on the mock, scenario `auto`. Open DocLink → **Download PO / IC**.
2. Enter PO Number `27253922100240` → **Download PO**.

Expected: "Searching PO..." then **✓ PO downloaded successfully**,
`PO_27253922100240.pdf` in `Downloads\DocLink\IREPS\PO\`. Mock log:
`POST searchPO.do search  criteria=PO| rly=-1 searchRange=3 poNo=27253922100240`.

3. With the same PO Number → **Download Inspection Certificate**.

Expected: "Searching issued ICs..." then "Downloading 4 issued Inspection
Certificates...", then **✓ 4 Inspection Certificates downloaded**; files
`IC_27253922100240_<PO Sr.>_<Call Id>.pdf` in
`Downloads\DocLink\IREPS\IC\27253922100240\`. Mock log:
`POST vendorInspectionCallList.do search  poNo=27253922100240 activity=searchResult`.
Each PDF opens and reads "INSPECTION CERTIFICATE".

4. Change PO Number to `05220028100004` → **Download PO** succeeds; →
   **Download Inspection Certificate** shows **No Inspection Certificates
   found** / "No issued Inspection Certificates were found for this PO." -
   this is a successful result, not an error (the PO Number field is
   unaffected either way, so both buttons can be used again without
   re-typing it).
5. Try a PO Number IREPS does not know, e.g. `00000000000000` → **Download PO**
   shows **Purchase Order not found** (`Purchase Order 00000000000000 was not
   found ...`).

| Scenario link | Then | Expected |
|---|---|---|
| `ma-pdf-login` | Download Inspection Certificate (PO with 4 ICs) | First IC PDF fails with the session message, the rest are not attempted |
| `ma-pdf-404` | Download Inspection Certificate | Every IC Failed, tooltip "IREPS returned HTTP 404"; nothing saved |
| `expired` / `login` | Download PO or IC | **IREPS login required** view |
| `http500` | Download PO or IC | Unable to search / Unable to load error |

6. Close the popup mid-download (PO or IC) and reopen it: the PO/IC view is
   restored with the live progress or the finished result.

### C10. Switch back to the real portal

When finished with the mock, open `config.json` and set `"target": "real"`
(or run `node test/mock/switch-target.mjs real`), then reload DocLink on
`chrome://extensions`. Verify with:

```bash
node test/mock/switch-target.mjs status
# target: real
# effective baseUrl: https://www.ireps.gov.in
```

---

## Part D: Test with the real IREPS portal (when access is available)

1. Point DocLink at the real portal - edit `config.json` and set
   `"target": "real"` (no terminal needed; a command is also available):

   ```bash
   node test/mock/switch-target.mjs real
   node test/mock/switch-target.mjs status
   # target: real
   # effective baseUrl: https://www.ireps.gov.in
   ```

   Then reload DocLink on `chrome://extensions`. Nothing else changes: the
   path `/epsn/admin/viewBills.do`, the form fields and the parser are the
   same as for the mock.
2. Open https://www.ireps.gov.in/ and log in with your security key as usual.
3. Open DocLink. Header should show **IREPS ● Connected** and the Railway
   Zone list under **Search options** should contain the real zones (All,
   BLW, CLW, … WR).
4. Click **Download Bill Status** (default: Last 90 Days, All Zones).
5. In the service-worker console you should see two requests:

   ```
   [DocLink] IREPS request started {method: "POST", path: "/epsn/admin/viewBills.do", bodyBytes: 0}
   [DocLink] Response status: 200 {htmlBytes: 6864525, …}
   [DocLink] IREPS request started {method: "POST", path: "/epsn/admin/viewBills.do", bodyBytes: 1xx}
   [DocLink] Response status: 200 …
   [DocLink] Bills parsed: 2129 {structure: "blocks", blocks: 2129, skipped: 0}
   ```
6. Compare the PDF against the IREPS Bill Status screen (or the portal's own
   "Download as Excel"):
   - the record count equals the number of bill blocks on the page,
   - Contract No, Bill Number, CO6/CO7, amounts and dates match exactly,
   - `----` / `NA` show as "-",
   - RETURNED bills carry their Reason For Return, PAYMENT MADE bills their
     Recovery Details lines.
7. Try **Search options** → Railway Zone = one zone, and Custom date range with a
   range inside 180 days; compare with the same search on the portal.
8. Log out of IREPS, click Download again: expect **IREPS login required**
   and no PDF.
9. CRN: open **Download IREPS CRN → Download CRN**. The service-worker
   console shows `POST /epsn/searchPO.do` (bodyBytes 20 =
   `searchParam=showPage`) followed by `POST /epsn/searchPO.do`
   (bodyBytes ≈ 190) and `CRNs parsed: N`. N must equal the "Showing 1 to
   10 of N entries" count under the portal's own CRN result table (2,022 in
   the capture). Compare the workbook with the portal's **Export to Excel**
   file: same rows, same values (DocLink additionally splits CRN Type /
   Claim No. into two columns).
10. R-NOTE: open **Download IREPS R-NOTE → Download R-NOTE**. The console
    shows the same two `POST /epsn/searchPO.do` requests and
    `RNOTE records parsed: N`. Compare the workbook with the portal's
    PO Search → Receipt Note (R-NOTE) table and its Export to Excel. Because
    the R-NOTE layout was never captured, check the column headers and the
    *R-Note Document Link* column first; if a column is missing or the link
    is wrong, save the result page (HTML only, TOKEN removed) so the R-NOTE
    header map (`services/rnote/rnote-parser.js`) and the fixture can be
    aligned. **Unable to read the R-NOTE records** means no "R-Note No."
    style column was recognised.
11. MA: open **Download MA**, keep today's date, **Search MAs**. The console
    shows the two `POST /epsn/searchPO.do` requests (the second with
    `recordsPerPage=2000`) and `MA records parsed: N` where N must equal
    "Total N result(s)" on the portal's MA search. The list must contain
    exactly the MAs whose *MA Date* column reads today. Tick one and
    **Download Selected (1)**: the saved MA PDF must be the same
    document the portal opens from that row's "View/Download MA" icon (not
    the PO PDF opened from the PO number). If it fails with **MA copy not
    valid**, capture a HAR of clicking that icon on the portal.
12. The ECM fields the client asked for on 13 Nov 2026. This needs Save to:
    ECM / S3 with the direct ECM: load DocLink unpacked from the repository
    folder, with the TEST ECM client id and secret in `config.local.json` (a
    built zip has no `config.local.json`, so it saves locally). The TEST
    ECM's Tenders folder must exist.
    0. Run `node scripts/check-ecm-schema.mjs`. Every line must say `ok`,
       `customer_po_serial_number`, `passed_quantity` and `published_date`
       included. A
       `MISSING` line means the ECM names that property differently: find
       its name under "Its other properties", and change it in
       `services/ecm-catalog.js` `ECM_FIELDS` before you go on.
    1. Download one tender's NIT with NIT Documents (on the day of its NIT
       message), an LOA, a Negotiation or Counter Offer letter, a Pending
       Correspondence letter, and the ICs of one PO.
    2. In the ECM, check the documents:
       - each one shows **Tender Number** and **Tender Date**. The date is the
         tender's closing date, the "Due Date/Time" of IREPS's Search Tender;
       - the `<tender> - LOA` document also shows **LOI Number** as printed on
         the letter ("Letter No: DAHOD / 61265711C / 1503282"), and **LOI
         Date** as the letter's "Dated";
       - the `<tender> - NIT` document also shows the **Published Date**: the
         day in its NIT message's "Sent Date/Time" in IREPS's My Messages;
       - a correspondence document's Tender Date is the "Closing Date" next to
         the tender number on its Tender Related Correspondence page, not the
         reply deadline;
       - each `<IC no> - IC` document shows **Customer PO Serial Number** and
         **Passed Quantity**, the same as that IC's "PO Sr." and "Passed Qty."
         in IREPS's My Inspection Calls list. An IC stored before 16 Nov 2026
         is found as "Already in ECM" and keeps its old fields.
    3. If the ECM refuses a document with "No such property", the TEST ECM
       lacks that field; the document is saved locally, and its row says why.
       Tell the ECM team which field it named.

If the popup shows **Unable to recognise the IREPS response** on the real
portal, save the IREPS page (right-click → Save As → "Webpage, HTML Only"),
remove the TOKEN value, and share it so the detection in
`services/session-service.js` / the parser in `services/bill-parser.js` can be
adjusted. **IREPS form token not found** means the page no longer carries
`org.apache.struts.taglib.html.TOKEN` inside `vendorPartyCodeForm`.

---

## Where to look when something fails

### The DocLink log

Everything DocLink does is logged: each step of every workflow, every IREPS
request (method, path, status, size, time), parser results, each file saved
(path, size, Chrome download id) and every error (title, message, code,
HTTP status). Cookies, session ids and form tokens are always redacted.

- **Where:** right-click inside the DocLink side panel → **Inspect** →
  **Console**. That one console shows the panel, the service worker and the
  parser together; each line reads `[DocLink] 14:25:51.735 worker › ...`.
- **History:** the last 1000 entries are kept (they survive a service-worker
  restart and a browser restart). When the console opens, a collapsed group
  "Earlier log" holds the most recent 100.
- **Console helpers** (type them in that console):
  `doclinkLog.dump()` prints the stored log as a table,
  `doclinkLog.download()` saves it as a `.txt` file (attach it to a bug
  report), `doclinkLog.clear()` empties it.
- Filter the console with `DocLink` or a workflow name (`Bill Status`,
  `CRN`, `R-NOTE`, `MA`, `PO`, `IC`); set the level to *Verbose* to also see
  the debug lines (state requests). Only DocLink loaded from the repository
  prints debug lines; a built copy logs from info up
  (`npm run build -- --log-level=debug` makes one that prints them too).

- **"DocLink Needs a Reload"** (or, before 1.1.0, a bare "Something Went
  Wrong") right after Search MAs: Chrome is still running an old background
  service worker. Popup pages are read from disk every time they open, but
  the service worker is cached until the extension is reloaded, so an old
  worker does not answer the new MA messages. Click **reload** on the
  DocLink card in `chrome://extensions` and retry. "Something Went Wrong"
  now shows the underlying error in brackets for genuine failures.
- The MA search reached the mock only if the mock terminal prints
  `POST searchPO.do search ... criteria=MA`; a page-only line means the
  extension stopped before submitting the search.
- `chrome://extensions` → DocLink card → **Errors** button (load-time
  errors) and **service worker** link (runtime console).
- The service worker console prints lines such as:

  ```
  [DocLink] Checking IREPS session
  [DocLink] IREPS request started {method: "POST", path: "/epsn/admin/viewBills.do", bodyBytes: 0}
  [DocLink] Response status: 200 {htmlBytes: …}
  [DocLink] IREPS request started {method: "POST", path: "/epsn/admin/viewBills.do", bodyBytes: 1xx}
  [DocLink] Bills parsed: 6 {structure: "blocks", blocks: 6, skipped: 0}
  [DocLink] Download complete
  ```

  Cookies, session ids and the Struts token are never printed; the logger
  redacts them automatically.
- Popup console: right-click inside the popup → **Inspect**.
- Downloads: `chrome://downloads` shows whether Chrome blocked or
  interrupted the file.

---

## Acceptance checklist

| # | Test | How | Pass? |
|---|---|---|---|
| 1 | Logged in → PDF downloaded | C4 / D | ☐ |
| 2 | Logged out → "IREPS Login Required", no PDF | C3 | ☐ |
| 3 | Session expired → recognised, no login page saved as PDF | C6 `expired` | ☐ |
| 4 | HTTP error → meaningful message, extension still usable | C6 `http500` | ☐ |
| 5 | Very large Bill Status → all records in PDF | C6 `large` | ☐ |
| 6 | Missing fields → "-" shown, no crash | C4 Bill #2 | ☐ |
| 7 | Long Recovery Details → wraps, nothing clipped | C4 Bill #2, `large` bills 5, 10, … | ☐ |
| 8 | Download twice → two separate files | C5 | ☐ |
| 9 | CRN: search → complete result table saved as .xlsx (or .csv) | C9b / D9 | ☐ |
| 10 | CRN: logged out / expired → login view, no file | C9b `expired` | ☐ |
| 11 | CRN: paginated results → every page in the workbook | C9b `crn-paged` | ☐ |
| 12 | R-NOTE: search → result table saved as .xlsx with page columns + document links | C9c / D10 | ☐ |
| 13 | MA: today's MAs listed, MA copies (not PO PDFs) saved under the date folder | C9d / D11 | ☐ |
| 14 | MA: session expiry during PDF download → session message, nothing saved as .pdf | C9d `ma-pdf-login` | ☐ |
| 15 | Bill upload: Prepare writes nothing; Create saves header + item; documents saved with descriptions | C9 | ☐ |
| 16 | Bill upload: the same receipt is never billed twice; errors / unread warnings block Create | C9 steps 4, 7, 8 | ☐ |
| 17 | Panel look: dropdown lists (the scheduler's From / To hour and minute ones included) and checkboxes in DocLink's style; every action (Back, Load more, Show in folder, Try again, Start over, …) is a small outlined button with room above it, never underlined text or a full-width bar; the header shows the logo on the left, vertically centred with nothing under it, and the IREPS / RECON pills (stacked) and the icons in the right corner; only a side panel under 480 px moves the pills to a strip under the logo, with nothing overlapping | C4b, then narrow the side panel | ☐ |


---

## Pending Correspondence tests

```
node --test tender/tests/pending-tests.mjs
```
(jsdom is only a test-time stand-in for the browser's DOMParser. It is a devDependency: `npm install` once, then run from the repo root; `JSDOM_ROOT=<dir>` uses a jsdom installed elsewhere.)
Fixtures in `tender/tests/fixtures/` are the real list and pending-replies pages from `PENDING CORRESPONDANCE DOWNLOAD.har`
(user name redacted). The suite covers: all pending rows (count not hardcoded), several letters per tender, Lapsed /
Previous Replies exclusion, empty table, parent with no pending letters, PDF / embedded-PDF / HTML letters, attachments,
failure + retry without duplicates, session expiry, the read-only guard (`vendorCorresSubmitReply.do` never requested),
no secrets in the manifest, and the side-panel UI (real `popup.html` in jsdom).

---

## Batch downloads: POs by PO date, ICs by IC date, ICs from notifications

`test/batch-tests.js` (run by `test/run-tests.js`, so Part A covers it) drives
all three workflows against an in-memory IREPS simulator: `searchPO.do` (showPage,
search, `postRequest` page links, the portal's 180-day limit), 
`vendorInspectionCallList.do` (list page, PO + PO Sr. search, `navigate()`
paging, results table inside the form, a hidden copy of the IC Date right
after Offer Qty., as on the captured page), the notification endpoint and the
PDF links. All identifiers in the simulator are invented.

Covered: single date, date range, 47 records over 3 pages, no records (empty
table and "No Record Found" message), out-of-range and duplicate rows,
duplicate PO numbers across units, missing/broken/HTML/login PDF links,
expired session, retry of failed items only, transient-failure auto retry,
range split at 180 days; one / several / repeated / unreadable / LOA / empty
notifications, leading zeros in the PO serial, no matching call, matching row
without an IC link, several matching rows, REF_ID mismatch, duplicate
documents, paging, expired session, invalid JSON, non-PDF content, partial
failure and retry; ICs by IC date: the search with PO No. empty and the IC
dates, every PO and serial in the range, out-of-range / not-issued / repeated
rows, paging, a list that ignores the dates, nothing in the range, a reversed
range, a From date before the Call Date default, ECM fields, a row without a
link, and retry. The IC parser is also checked on the captured page layout
(a hidden cell after Offer Qty.), also hidden by a class, the hidden attribute
or the page's style; a cell DocLink cannot see is realigned after Offer Qty.

Manual check against the mock (`node test/mock/mock-ireps-server.mjs`): under
Download ICs by IC Date, 27/10/2026 - 28/10/2026 gives 2 ICs of PO
05220028100004; 01/05/2026 - 31/10/2026 gives 6 ICs of 2 POs.

The summary line must show every test passing (`DOCLINK_TESTS <n>/<n> passed`).
Not covered by any automatic test: the live portal itself (see README,
"Batch downloads - what is not verified").

## Tender: LOA letters and Financial / Commercial Tabulation

Automatic (`tender/tests/run-tests.mjs`): an LOA letter page that links an
annexure, embeds an iframe / embed and opens a file from a script is saved as
one `LOA_<tender>.pdf`, printed by Chrome, and none of those files is
requested; an LOA served as a PDF file is kept as it is; when Chrome cannot
print, only the text PDF is saved (no `.html`). A Counter Offer letter with a
document attached (link, iframe, embed, script) saves only the printed letter
`Counter_Offer_<tender>_<letter id>.pdf`; the attachment is never requested,
also when Chrome cannot print. Tabulations: a direct PDF, a PDF
behind an iframe viewer, a self-submitting form or a `window.open` target are
downloaded, and so is the real IREPS answer (03 Nov 2026): a page that opens
`FIN-TAB-<no>-<oid>.pdf` / `TECH-TAB-<no>-<oid>.pdf` (Commercial) from
`<body onload>`. A `TECH-TAB` file passes only inside a Commercial Tabulation
response; Techno-Commercial links inside the viewer are never requested; a
web page with no PDF fails with its title and nothing is saved. The 29 Oct
Closed Tenders capture (`tender/tests/fixtures/closed-tenders-29oct.html`) lists
the 7 tenders with both tabulations. By closing date, Search Tender is searched
one day at a time with the browser's fields in the browser's order (20 Nov 2026
capture), every result page is asked for through a link a page read before
showed (also its `railwayzone=`; never a page link no page showed), up to three
pages at a time and read in order, a page asked for after the one where the day
stops is waited for and not read, only the tenders with My Offer count, fewer rows than
IREPS's count, a page not recognised or an HTTP error say the day was not read
to the end, and each day waits for the IREPS form lock. A tender leaving the
day's list between two pages makes DocLink read the page before again (the
tender that slid onto it is still found), one joining it is taken once, and a
page of another search (count far off, or no tender closing that day) stops
the day. The 20 Nov capture
(`tender/tests/fixtures/search-tender-20nov.html`, result page 2) reads 25 rows,
LK265182 with My Offer and both tabulations as GETs.

Manual check against the mock (`node test/mock/mock-ireps-server.mjs`, log in on
the mock home page): in Download Tender Documents, with From = 2 days ago and
To = today,

* **Financial Tabulation** / **Commercial Tabulation**: the mock's Search
  Tender has 30 tenders of other vendors a day, so every day is two result
  pages (the mock console shows one `POST advancedSearch.do` a day and a
  `GET ... page 2`). 24260725 (direct PDF) and 61266411 (PDF behind a viewer
  page) download to `Tender_<no>/Tabulation/`; 88265708 (My Offer, bids not
  opened) reads "not available yet"; no other tender is listed.
* **Advance Acceptance Letter**: one `Tender_29263265/Advance_Acceptance_LOA/LOA_29263265.pdf`.
  The mock console must not show any `/mock/loa/...` request (those are the
  files inside the letter).

On the real portal, if a tabulation still fails, run `doclinkLog.download()`
in the side panel console: the `Tabulation` lines show what IREPS answered.
Each closing day's `Search` line says how long its pages took ("... over 76
page(s) in <s> s ..."); read one page at a time, 76 pages took 990 s on
23 Nov 2026.

## Scheduled downloads (Phase 1)

Automated: `npm test -- browser --only=scheduler` (order of checks, claims, runners, shared hooks, API client).
The Recon Engine side has its own tests (`backend/tests/test_doclink_schedule.py`, 20 concurrent claims included).

End to end, with the mock portal and a local Recon Engine:

1. Start the Recon Engine locally with three users: an admin and two `tendering` users (A and B). Point
   `reconBaseUrl` at it in `config.local.json` and add a `schedular_phase1` block with `"enabled": true`.
2. `node test/mock/mock-ireps-server.mjs`, `node test/mock/switch-target.mjs mock`, then load DocLink in **two Chrome
   profiles**, signed in to the Recon Engine as A and B.
3. As admin, open **Scheduled downloads** (clock icon). A new schedule starts from the defaults (Bill Status
   09:00-10:00, Once a day, Retry interval Every 10 minutes; ICs Every hour 09:00-18:00, Retry interval Every 15 minutes). Add Bill Status
   with a window from now to now + 45 min, and ICs from notifications with a window from now to now + 2 h, Runs
   Every 30 minutes. With `schedular_phase2` off, the list offers no tender type. Before its window a slot reads
   "Scheduled HH:MM-HH:MM"; inside it, "Due HH:MM-HH:MM, not run yet". Narrow the side panel as far as it goes:
   every field of an opened schedule box stays inside the panel, and Add schedule / Save / Delete are buttons that
   show a spinner until the Recon Engine answers. Bill Status, CRN and R-NOTE show "Date range: Last 90 days" and no
   look-back field.
4. Load a mock IREPS page in both profiles. Exactly one runs; the other shows "Running - A", then "Done by A".
   `chrome://extensions` shows no "Scheduler: wake failed" error for DocLink.
   The Recon Engine's `doclink_downloads` has one row per document. At the next two checks neither profile claims
   or sends anything to IREPS (the mock server log shows no request).
5. Set A's Save to switch to **Local** and let A run a slot: every file still goes to S3 / ECM, nothing appears in
   A's Downloads folder.
6. Make the mock ECM refuse one IC: it is saved nowhere, the slot shows "Partly done", and the next check fetches
   only that IC. Open the row (▸): "Not saved (1)" names the IC ("IC … (PO … Sr. …)") with the ECM's own reason, not
   "Chrome could not save the file". In the other profile the same row lists it too (from the slot's result). In
   A's **My Downloads > Scheduled runs** the run opens to the same IC, the ICs already saved ("Already saved by …") and
   the ones saved ("… in ECM /…"); **Download Excel** saves `DocLink_scheduled_runs_<first day>_to_<last day>.xlsx` with
   the IC under Documents.
6a. 90 days: let a CRN and an R-NOTE slot run. Their rows say "Searched: <today - 89 days> - <today>", and the mock
   server's request log shows that `dateFrom` / `dateTo` in the searchPO request. Bill Status says "Searched: Last
   90 Days" and sends IREPS's own "Last 90 Days" search. Each `.xlsx` goes to the Recon Engine's
   `/api/documents` with doc_type `crn` / `rnote` / `bill_status` (the row's "Saved to: s3://…/bronze/<customer>/crn/…").
6b. Missed, then a new time: give Bill Status a window that ends in 5 minutes and keep IREPS closed in both
   profiles. The row turns "Missed"; opened, it shows what each browser's scheduler noted ("Due now: Bill Status.
   Waiting for IREPS: …"). Now, as admin, set a window starting 5 minutes from now and Save. With the Recon Engine
   patch of 19 Nov 2026 the row reads "Scheduled HH:MM-HH:MM" and runs at that time; without it, the view says the
   new time applies from tomorrow.
6c. Edit while downloads run: open a schedule box, change From, wait until a run in the other profile ends (the
   view redraws), then Save: the summary line shows the new time, not the old one.
7. Close A's Chrome during a long IC run (`/mock/scenario/slow`): about 10 minutes later B takes over and saves only
   what A did not.
8. Choose scenario `login` in A's browser: A wins a claim, fails its IREPS check and gives the slot back; B runs it.
9. Hourly runs: after the ICs slot is done, nothing runs until the next period starts; then one profile runs it
   again and saves only ICs not saved before (add one in the mock between the two runs). The view shows the
   latest run, "next run HH:MM" and "Earlier today: 1 of 1 run done".
10. Stop the Recon Engine: no scheduled run, the view says so, a manual run still works.
11. Set `"enabled": false` in B's copy (reload): no Schedule icon, no scheduler request from B. Remove `"IC"` from
    `documents` in both copies: no IC is downloaded automatically, and a manual IC download still works.

## Scheduled downloads (Phase 2: tender documents)

Automated: `npm test -- browser --only=scheduler` (the runner tab, outcomes, `schedular_phase2`, tender hooks) and
`node --test --test-name-pattern="Scheduled run" tender/tests/run-tests.mjs tender/tests/pending-tests.mjs`.

End to end, with the setup of the Phase 1 section (mock portal, local Recon Engine, two Chrome profiles A and B):

1. Add `"schedular_phase2": { "enabled": true, "documents": ["NIT", "CounterOffer", "LOA", "Tabulation", "Correspondence", "Negotiation"] }`
   to `config.local.json` in both profiles and reload DocLink.
2. As admin, add the LOA and Correspondence schedules (defaults: hourly 10:30-18:30) with a window starting now.
3. Load a mock IREPS page in both profiles. Exactly one opens a background tab "DocLink: scheduled tender download";
   it prints the LOA (Chrome's debugging bar shows briefly), saves to the ECM and closes by itself. Nothing appears in
   Downloads (no PDF, no .html). The Recon Engine has one `doclink_downloads` row per file.
4. At the next hour the other profile may win: it skips every letter already saved ("already saved ... by A") and
   fetches only new ones (add a letter to the mock between the two runs).
5. Close the runner tab mid-run: the slot shows "Will retry" without an attempt counted, and the other profile can run it.
5a. Make the mock ECM refuse one NIT attachment: the NIT row shows "Partly done"; opened, "Not saved" names it
   ("Tender <no> - <title>: ECM refused the document (…)"). A document the run never reached because IREPS logged
   out says "not downloaded: the run stopped before it".
6. Have A download a letter manually with Save to: Local, then let a scheduled run come: the letter still goes to the
   ECM (the scheduled run's own ledger and the reservations decide, not A's local history).
7. Log in to another IREPS account in the winner's browser: the runner tab stops before any download.
8. Remove `"LOA"` from `schedular_phase2.documents`: no LOA is downloaded automatically, and no "LOA viewed" request
   reaches the mock (check its request log); a manual LOA download still works.

## File names (IREPS names kept)

Run once with **Save to: Local** and once with **ECM / S3** (direct ECM).

1. Tender documents: the NIT PDF is `viewNitPdf_<nitId>.pdf` and each attachment has its IREPS name
   (`5919538.pdf`, ...), in `NIT_and_Supporting_Documents\` and in the ECM document `<T> - NIT`. The
   Financial / Commercial Tabulation has the name of the file IREPS opens (e.g. `FIN-TAB-<no>-<oid>.pdf`,
   `TECH-TAB-<no>-<oid>.pdf`), or `Financial_Tabulation_<T>.pdf` / `Commercial_Tabulation_<T>.pdf` when
   IREPS gives none.
2. Pages DocLink prints or renders keep DocLink names: `Corrigendum_NN_<T>.pdf`, `LOA_<T>.pdf`,
   `Counter_Offer_<T>_<id>.pdf`, `Negotiation_...`, `Correspondence_...` (letter pages).
3. IC / PO / MA: the PDF is saved under its IREPS name (`8794517.pdf`, `27253922100240.pdf`,
   `07250369100001_007001.pdf`) in the usual folders, and has that name in the ECM.
4. Two different documents with one IREPS name: the later one is `<name>_2.pdf` (tender) or keeps
   DocLink's name (IC / PO / MA batch), so neither replaces the other locally or in the ECM.
5. ECM "Document type" labels (NIT, PO, LOA, MA, Results, Commercial Tabulation) come from the ECM's
   vocabulary `invoice_certificate_document_types`; check them after the ECM admin renames them.

# DocLink: IREPS Automation, a 360° Technical Inventory

| | |
|---|---|
| Product | **DocLink**, IREPS Document Automation |
| Form factor | Chrome Manifest V3 extension (Chrome 116+), side-panel UI |
| Version | 1.6.1 (`manifest.json`, `package.json`) |
| Snapshot | branch `user/alok/ecm_prod`, commit `8d7e96a`, 18 Nov 2026 |
| First commit | 13 Oct 2026 (about 5 weeks of development, 23 commits) |
| First deployment | Wabtec / Faiveley Transport Rail Technologies India: IREPS accounts 833 (Hosur) and 60828 (Rohtak) |
| Companion backend | Recon Engine (`recon-engine` repo): S3 storage, reconciliation, auth, download log, scheduler, ECM gateway |
| Third-party system | Wabtec ECM (Nuxeo), TEST and PROD |
| Test status at snapshot | `npm test`: **374/374** browser tests, **212/212** node tests, bill-flow check **PASSED** |

This is the raw technical record of what has been built. It is the source material for packaging, pricing and sales positioning; it is not itself a sales document.

---

## 1. What DocLink is

DocLink automates what an IREPS (Indian Railways E-Procurement System, `www.ireps.gov.in`) **vendor** does by hand in the portal. It covers three areas:

1. **Downloading** commercial and tender documents: Bill Status, CRN, R-Note, MA, PO, Inspection Certificates, NIT and tender documents, corrigenda, negotiation / counter-offer / LOA letters, Financial and Commercial Tabulations, and tender correspondence.
2. **Filing** those documents where the business needs them: the local PC, an S3-backed reconciliation engine, or an enterprise ECM (Nuxeo), with metadata, titles and folder routing.
3. **Writing supplier bills into IREPS**: it creates draft supplier bills from ECM invoice data, up to the point where IREPS needs the user's digital signature (DSC).

It also runs these downloads **on a schedule**, shared across every user of an IREPS account. Each document is downloaded exactly once per account, however many users have DocLink installed.

### Core operating principle

DocLink is an **authenticated browser client**, not a bot or a credential store.

- The user logs into IREPS normally, with their security key or e-sign. DocLink never automates that login.
- DocLink calls IREPS with `fetch(..., { credentials: "include" })`, and Chrome attaches the IREPS cookies itself.
- DocLink never reads, stores, logs or forwards IREPS credentials, cookies, session IDs or Struts tokens.
- It is read-only toward IREPS, with two documented, user-started exceptions: the bill upload, and the LOA "viewed" marker that IREPS's own button also sends.

No server-side scraping, credential vault or headless browser farm is involved. Everything runs in the user's own Chrome, under the user's own IREPS session.

---

## 2. Capability matrix

| Document / action | IREPS source | Manual | Batch / by date | Scheduled | Local | Recon (S3) | ECM |
|---|---|---|---|---|---|---|---|
| Bill Status (export .xlsx) | `/epsn/admin/viewBills.do` | ✔ | Last 90 days / date range / zone | ✔ daily | ✔ | ✔ | n/a |
| CRN (Consignment Receipt Note) export | `/epsn/searchPO.do` `searchCriteria=CRN` | ✔ | Last 180 days / date / PO | ✔ daily | ✔ (.xlsx/.csv) | ✔ | n/a |
| R-Note (Receipt Note) export | `/epsn/searchPO.do` `searchCriteria=RNOTE` | ✔ | same | ✔ daily | ✔ | ✔ | n/a |
| MA (Modification Advice) PDFs | `/epsn/searchPO.do` `searchCriteria=MA` | ✔ | by MA date / range / all | ✔ hourly | ✔ | n/a | ✔ `modificationAdvise` |
| PO copies | `/epsn/searchPO.do` `searchCriteria=PO` | ✔ single PO | by PO date (180-day windows) | ✔ hourly | ✔ | n/a | ✔ `poCopy` |
| Inspection Certificates (IC) | `/epsn/tpi/vendorInspectionCallList.do` | ✔ single PO | by IC date; from notifications | ✔ hourly | ✔ | n/a | ✔ `inspectionCertificate` |
| NIT + attachments + My Offer | My Messages, tender search, `nitPublish.do` | ✔ by tender no. | automatic mode, by message date range | ✔ hourly (phase 2) | ✔ | n/a | ✔ `nit` (grouped) |
| Corrigenda (+ attachments) | `viewCorrigendum.do` | ✔ | today / range | ✔ (with NIT) | ✔ | n/a | ✔ `extension` |
| Negotiation letters | post-tender list, `publishIndiNegotiationLetter.do` | ✔ | by letter date | ✔ 3×/day | ✔ | n/a | ✔ `nbsp` |
| Counter Offer letters | `publishCounterOfferLetter.do` | ✔ | by letter date | ✔ hourly | ✔ | n/a | ✔ `co` |
| LOA (Advance Acceptance Letter) | `publishLOALetter.do` | ✔ | by letter date | ✔ hourly | ✔ | n/a | ✔ `loi` (grouped) |
| Financial Tabulation | `/epsn/tbo/commTboPdfAction.do` `pdfType=financialTabulation` | ✔ | by closing date (90-day windows) | ✔ hourly | ✔ | n/a | ✔ `tenderResult` (grouped) |
| Commercial Tabulation | same, `pdfType=commercialTabulation` | ✔ | same | ✔ hourly | ✔ | n/a | ✔ `vct` |
| Tender correspondence (pending) | `/epsn/corres/*` | ✔ "Download All" | n/a | ✔ hourly | ✔ | n/a | ✔ `crp` |
| **Upload Bill to IREPS** (write) | `/epsn/ct/*`, IREPS signer, `/cgi-bin/save.php` | ✔ started by the user | n/a | ✘ (never scheduled) | documents to Downloads | n/a | invoice + documents read from ECM |

Explicitly **never** downloaded: the Techno-Commercial Tabulation. It is blocked at the request layer.

---

## 3. Volumes observed in live captures

These figures show the data sizes the code is tested against.

| Item | Figure |
|---|---|
| Bill Status page (Last 90 days, all zones) | 6.8 MB HTML, **2,129** bill blocks, all parsed, 0 skipped |
| CRN search (Last 180 days) | **2,022** rows in one response (DataTables-paged client-side) |
| MA search | **1,838** results: 92 server pages at 20 per page, or one page at `recordsPerPage=2000` |
| Bill submission team (manual baseline) | **25–30 bills/day, 10–12 minutes each**, one person; 6 documents per consignee-inspection bill, 7 per TPI bill; about 75 returned bills a month (source: `upload.md`, from the client's own workbook) |
| Concurrent users per IREPS account (scheduler design point) | ~20 DocLinks on one account; backend load sized for 20–100 clients |

---

## 4. Architecture

### 4.1 Runtime contexts (MV3)

```
┌──────────────────────── Chrome (user's profile, user's IREPS session) ────────────────────────┐
│                                                                                                │
│  Side panel (popup/popup.html?tabId=<id>, one per tab)                                         │
│   ├─ feature views: popup-*.js  (Bill Status, CRN, R-NOTE, MA, PO/IC, batches, bill upload,    │
│   │                 downloads log, schedule, recon sign-in, re-download prompt)                │
│   └─ tender/  (runs IN the panel: NIT, letters, tabulations, correspondence; DOMParser + print) │
│            │  chrome.runtime messages (MESSAGE_TYPES)                                          │
│            ▼                                                                                   │
│  Service worker (background/service-worker.js)                                                 │
│   ├─ handlers map keyed by MESSAGE_TYPES; each awaits loadIrepsConfig() first                  │
│   ├─ jobs: Bill Status / CRN / R-NOTE / MA / PO / IC / batches / bill upload / scheduler       │
│   ├─ holdWorker(): keeps the worker alive during a job (local getPlatformInfo every 20 s)      │
│   ├─ job state in chrome.storage.session → restoreSavedJob after a worker restart              │
│   └─ alarms ("doclink.scheduler"), tabs.onUpdated, toolbar badge                               │
│            │ withOffscreen()                                                                   │
│            ▼                                                                                   │
│  Offscreen document (background/offscreen.js): owns DOMParser; closes after 30 s idle          │
│                                                                                                │
│  IREPS tab: bill-tab-request.js injected via chrome.scripting (bill upload only)               │
│  Background tab: tender/schedule-runner.html (scheduled tender runs only)                      │
│  Print tab: chrome.debugger Page.printToPDF (published letters / corrigenda)                   │
└────────────────────────────────────────────────────────────────────────────────────────────────┘
        │ credentials:"include"                │ fetchWithDeadline               │ fetchWithDeadline
        ▼                                      ▼                                 ▼
   www.ireps.gov.in                   Recon Engine (FastAPI, S3)          ECM (Nuxeo REST)
   (Struts, WebSphere, F5)            auth, log, scheduler, ECM gateway   direct mode
```

### 4.2 Key design decisions

| Decision | Reason |
|---|---|
| The service worker owns long jobs | Closing the panel doesn't cancel a run; the panel restores state via `GET_*_STATE`. |
| An offscreen document owns parsing | MV3 workers have no DOM. Flow functions take an injected `parseHtml`, so tests pass the parser directly. |
| Tender code runs in the panel | It needs `DOMParser` and print-to-PDF. Scheduled tender runs use a background tab for the same reason. |
| One panel per tab, gated by URL | The tools appear only when the tab is on the configured IREPS origin (`utils/url-scope.js`, `popup/popup-gate.js`). No IREPS request is ever made from a non-IREPS tab. |
| A Web Lock serialises IREPS forms (`withIrepsFormLock`) | IREPS keeps one Struts token per session, and every form load replaces it. The lock is shared by the worker and every panel. |
| A Web Lock serialises ECM uploads (`doclink.ecm.upload`) | The TEST ECM damaged documents created at the same moment. |
| No framework, no runtime dependencies | Plain ES modules. XLSX, ZIP and PDF writers are hand-written. esbuild and javascript-obfuscator are build-time only. |

### 4.3 Codebase size (tracked JS/MJS, at snapshot)

| Area | Lines | Files |
|---|---|---|
| `services/` (IREPS flows, parsers, ECM, Recon, scheduler, bill upload) | 14,971 | 60 |
| `tender/` (tender + correspondence feature) | 9,043 | 20 |
| `popup/` (side-panel UI) | 4,489 | 12 |
| `background/` (worker, offscreen, bill tab, scheduler job) | 2,527 | 6 |
| `utils/` (config, logger, writers, http, messages) | 2,481 | 11 |
| `scripts/` (build, test runner) | 585 | 2 |
| `test/` (+ mock portal) | 22,400 | 29 |
| **Total JS** | **~56,700** | |

Documentation: `README.md` (1,837 lines, 23 sections), `TESTING.md` (913), `upload.md` (859, the bill API study), `schedular_implementation_plan.md` (983), and `CLAUDE.md` (engineering rules).

---

## 5. IREPS integration layer (the core IP)

### 5.1 Session model

- "Logged in" is decided from **HTML content only**. HTTP 200 is never trusted, because IREPS returns login pages with 200 (`services/session-service.js`).
- Strong check: the expected form is present, e.g. `<form name="vendorPartyCodeForm" action="/epsn/admin/viewBills.do">`.
- Login detection looks for session-expired phrases, password inputs, redirects to login-looking URLs, and login vocabulary when no data is present.
- Every request in a flow is validated, not only the first.
- The session-check result is cached for 20 s, so opening the panel and clicking Download does not hit IREPS twice.
- **Nothing ever keeps the IREPS session alive.** IREPS logs out after about 5 minutes idle, and DocLink then shows "Login required". The worker keep-alive is a local Chrome call, never an IREPS request.

### 5.2 Struts token handling

- The token is extracted from each form page (`extractStrutsToken`), never hard-coded, and held only in local variables for one request sequence. It is never logged (the logger redacts it), stored or returned.
- Tokens are single-use. When a token has been consumed (for example by the user in another tab), the flow reloads the form once and retries once.
- Every "load form → search → token-bound pages" sequence runs under `withIrepsFormLock`. The panel's session check and the PO Search form load never wait behind a running search; they answer from it.

### 5.3 Request fidelity

- Request bodies **mirror HAR captures exactly**, including oddities such as the duplicate `searchCriteria` field (`<select>` plus a trailing empty hidden input), built with `URLSearchParams.append()` in captured order.
- Bill upload bodies go through `orderedBody`, which **refuses** a missing or extra field.
- Only `Accept` and `Content-Type` are set by DocLink. Chrome generates Cookie, Origin, Referer, User-Agent and the Sec-Fetch headers.
- `buildIrepsUrl` refuses any origin other than the configured IREPS origin.

### 5.4 Parsing principles

- Tables are found by **header labels, never by position**. Labels are normalised and matched against alias lists.
- Every parser reports `structure` (`"table"`, `"blocks"`, `"keyValue"` or `"none"`).
- **"Nothing found" is only what IREPS says**: an empty result table, "Total Records: 0", or "No Record Found". A page DocLink doesn't recognise is an **error with a code**, never zero results.
- Values are reproduced verbatim. `----`, `-`, `NA`, `N/A` and empty become `null`. Nothing is calculated, corrected or de-duplicated; a bill appears once per lifecycle status, exactly as IREPS lists it.
- **Document numbers are matched exactly**, never as "the first row" or "the first PDF".
- **Every result page is followed**, re-posting the portal's own `postRequest(...)` parameters. The record count is compared with IREPS's own total, and a shortfall is a visible warning, never a silent partial list.
- HTML is parsed into a detached DOM, with scripts, styles, iframes, forms and event handlers stripped. It is never inserted into an extension page; the UI builds its DOM from structured data with `textContent`.

### 5.5 Tender-number collisions

Railways reuse tender numbers (10263703 is both an N F RLY and an EAST CENTRAL RLY tender). `searchTender` picks the row that fits the caller's hints: the letter row's railway, or the NIT message's due date. When no hint fits, it keeps the default (the row with the most actions). The hints cost no extra request.

### 5.6 IREPS endpoints used (read paths)

| Area | Endpoints |
|---|---|
| Home / account | `/epsn/home/showHome.do` (welcome line → account ID, company, unit) |
| Bill Status | `/epsn/admin/viewBills.do` (empty-body POST, then token + `zone`, `searchRange`, `submit=Show Results`) |
| PO Search family | `/epsn/searchPO.do` (`searchParam=showPage`, then `searchCriteria=CRN / RNOTE / MA / PO`, then paginated `postRequest` links) |
| Inspection Certificates | `/epsn/tpi/vendorInspectionCallList.do` (`callType=I&status=I`, `navigate(N)` pages, 50 per page, each page with the previous page's token) |
| Notifications | `/epsn/vndr/activity/ajax.do` `ajaxMode=getMyActivitesData` ("IC issued for PONo : …, POSrNo : …") |
| My Messages | `/epsn/admin/myMessages/ViewMessageDetailAction.do` and the inbox |
| Tender search / NIT | `/epsn/search/advancedSearch.do`, `/epsn/supply/rfq/nitPublish.do`, `/epsn/works/rfq/nitPublish.do` |
| Corrigenda | `/epsn/supply/viewCorrigendum.do`, `/epsn/works/rfq/viewCorrigendum.do`, `viewCorrigendumDetail.do` |
| Letters | `/epsn/supply/tds/publishIndiNegotiationLetter.do`, `publishCounterOfferLetter.do`, `publishLOALetter.do`, `showLetter.do`, `ajxdata.do` (LOA viewed, see §10) |
| Closed tenders / tabulations | `/epsn/vendorInboxLink.do` (`menuLink=Tenders`, `listType=MyBidsClosed`), `/epsn/tbo/commTboPdfAction.do` |
| Correspondence | `/epsn/corres/vendorRelatedCorrespondence.do`, `vendorCorrespondencePendingReply.do`, `/epsn/corres/rly/viewpubIndltr.do` |
| Document files | IREPS-hosted PDFs under `/ireps/etender/...` and `/ireps/supply/pdfdocs/...` (GET, verified as `%PDF-`) |

### 5.7 IREPS endpoints used (write paths, bill upload only)

`/epsn/ct/fetchPODetails.do`, `populatePayAuthList.do`, `populatePOSrList.do`, `/epsn/common/getAjaxData.do` (GSTIN validation), **`saveBillHeader.do`** (creates the draft), `fetchPOItemDetails.do`, `populateROList.do`, `populateRODetails.do`, **`saveBillDetails.do`**, **`/cgi-bin/save.php`** (signed PDF storage), **`uploadBillDocuments.do`**, and the IREPS signer on `wss://127.0.0.1:2175`. The final `generateBillPreview.do`, `supplierBillPDF.do` and `generatePDF.do` steps (Sign & Submit) stay **manual in IREPS**.

---

## 6. Feature modules

### 6.1 Bill Status (`services/bill-status-service.js`, `bill-parser.js`)

- Modes: Last 90 Days, date range (≤ 180 days, DD/MM/YYYY, validated with the portal's own rules before sending), or Railway Zone (zone list read from the page).
- Parser: every `table#table_id` block. Rows are classified by content into header rows, value rows, `Reason For Return` / `Recovery Details` sections, and `Label | value` pairs, with nested tables walked.
- 20 typed fields per bill: contract no / date, bill no / date, zone, party name / code, CO6 no / date, status, bill / passed / deducted / net amount, CO7 no / date, payment advice date, accounting unit, recovery details, reason for return. Unknown columns go to `extra`. A legacy single-table parser is kept as a fallback.
- Output: an `.xlsx` with a "Bill Status" sheet (one row per bill) and an "Info" sheet. A printable preview and a hand-written text PDF are also available.

### 6.2 CRN and R-Note (`services/search-po/`, `services/crn/`, `services/rnote/`)

- One shared PO Search layer handles the endpoint, token, railway list, PO / date / range modes, 180-day validation, pagination, the fresh-token retry and session expiry. Only the criteria, parser, export columns and file name differ.
- The CRN export has 26 columns in IREPS's own order; the combined "CRN Type / Claim No." cell is split into two.
- The R-Note parser is **layout-agnostic**. It keeps every column verbatim in `rawColumns` and every anchor in `links`, and maps known labels to typed fields. It was hardened against a real capture: the "RNOTE Qty" label was once mis-mapped to the R-Note number, and RO No / RO Date / DRR No / Bill Claim are now mapped.
- Excel output uses inline strings, so a 14-digit PO number is not turned into `7.02E+13`. CSV is UTF-8 with a BOM and CRLF line ends, and cells that Excel would run as formulas are neutralised (`csvSafeText`).

### 6.3 MA copies (`services/ma/`)

- Searches "Last 180 Days" with `recordsPerPage=2000` and filters on the MA Date column itself, because IREPS's date filter semantics are unconfirmed.
- Link detection: the MA copy is the anchor `title="View/Download MA"` and the PO document is the PO-number anchor. "Manage PO" and acknowledgement links are never treated as documents.
- Downloads run 3 at a time, each verified as `%PDF-`. A login page returned as a "PDF" becomes `IREPS_SESSION_EXPIRED`. Per-MA status (Queued / Downloading / Completed / Failed) and **Retry failed** are shown. Files are stored in a folder per MA date.

### 6.4 PO and Inspection Certificates (`services/po/`, `services/inspection-certificate/`, `services/batch-download.js`)

- **Single PO / IC** by PO number.
- **POs by PO date**: ranges longer than 180 days are split into consecutive windows. Rows are re-checked against the dates and de-duplicated on PO + unit + link.
- **ICs by IC date**: searches with IC-date fields and `statusSelected=Completed / IC Issued`, following every `navigate(N)` page. If IREPS ignores the IC dates, reading stops two pages before From (with a 200-page cap and a warning).
- **ICs from notifications**: reads "IC issued" notices and downloads exactly that PO + PO serial's IC. It writes a manifest (`IC_notifications_manifest_<time>.json`).
- All three IC flows share `runIcSearch`, and all batches share the download / state / retry half. Downloads run 3 at a time with up to 2 retries for network, timeout and 5xx errors. An expired session is never retried.

### 6.5 Tender documents (`tender/`, side panel)

- **Account detection** from the home page welcome line (`"<user> , <company>-<UNIT> (IREPS ID- 833)"`). A run checks that the account hasn't changed before downloading (`assertSameAccount`).
- **Automatic mode ("NIT Documents")**: scans My Messages in a From–To range, classifies NIT and corrigendum messages, extracts the tender number and due date, then downloads per tender the **NIT PDF, attachments, My Offer and corrigenda** (each corrigendum's attachments next to it).
- **Letters** by Letter Date: Negotiation, Counter Offer and LOA. A letter is the published IREPS page **printed to PDF with Chrome's own engine** (`chrome.debugger` → `Page.printToPDF` in a background tab that closes straight after). If the debugger is blocked by policy, a text PDF plus the original `.html` is saved with a warning. Nothing the letter links or embeds is downloaded in its place.
- **Tabulations**: scans Closed Tenders by Closing Date in 90-day windows. It follows viewer pages (iframe / embed, self-submitting forms, `window.open` / `location` targets) to the real PDF, and waits up to 3 minutes for IREPS to build it. A page that leads to no PDF fails with the page's title, and is never saved as the tabulation. The link's `accountID` must be the active account.
- **Ledger** per account in `chrome.storage.local` (`unlimitedStorage`). Already-downloaded documents are skipped, so **Retry failed** is always safe.
- **Run lock**: one tender or correspondence run per panel (`tender/run-lock.js`).
- **File naming**: IREPS's own file name is kept (`Content-Disposition`, else the URL). DocLink names a file only when it generated the PDF or IREPS gave no name. Collisions within a run get `_2`, `_3`, … in Downloads and in the ECM alike.

### 6.6 Correspondence (`tender/tender-pending.js`)

- "Download All Correspondence" reads only the **Pending** table (found by heading). For each row it opens the pending replies, extracts `viewPublishedLtr(nitOid, corresId, letterId)`, and fetches each letter as a direct PDF, an embedded viewer or HTML (printed). Attachments are downloaded separately.
- Requests run one at a time. A GET that can't reach IREPS is retried after 1 s and 3 s; **a POST is never retried**, so nothing is sent twice.
- Dedup key: `accountId|nitOid|corresId|letterId`. `vendorCorresSubmitReply.do` and every write-like action are refused.

### 6.7 Upload Bill to IREPS (`services/bill-upload/`, `background/bill-upload-job.js`)

The only feature that writes to IREPS. It is started by the user and goes one step at a time:

```
1 Receipt    PO no → R-NOTE + CRN search (read-only) → billable receipts (Bill Claim link: rly, poKey)
2 Invoice    ECM RetrieveInvoiceData {customerPO, customerPOSrNo, invoiceQuantity} (exactly one match)
             | JSON file picked at run time (≤1 MB / 500 invoices) | typed by hand
             → validated before any IREPS call (number, date, amount, HSN 4–8 digits)
3 Prepare    read-only calls in the IREPS tab → every header value shown with its source + checks;
             user may correct supplier GSTIN, state / place of supply, description
4 Create     only with zero errors, warnings acknowledged, values confirmed:
             saveBillHeader.do (DRAFT bill) → item details → amounts computed like IREPS' billFunctions.js
             → GST split (IGST vs CGST+SGST/UTGST from header states) → saveBillDetails.do
5 Documents  invoice's ECM documents (per-type NXQL, newest per type), checked (PDF, < 8 MB), saved locally
5b Upload    per document: IREPS signer (user picks DSC + PIN) → thumbprint must match the DSC registered in
             IREPS → /cgi-bin/save.php → uploadBillDocuments.do
Manual       Generate Preview, Sign & Submit stay in IREPS
```

- The bill calls are sent **from inside the user's IREPS tab** (`chrome.scripting`, isolated world, versioned injection), so they leave from the portal's own origin, as the bill page's own requests do.
- `bill-upload-store.js` keeps per-receipt identifiers (bill reg no., dispatch no.), so a receipt is **never billed twice**, also after a restart. **Start fresh** forgets only DocLink's record and tells the user where the old draft lives.
- Pure rules module (`bill-rules.js`): `buildHeader`, `buildItem`, `computeAmounts`, GST split, state codes, supplier-GSTIN-by-division and state-of-supply derivations.
- Not supported yet (each stopped by a check): advance / part payment, PVC, POs with discount / packing / freight / other charges, several paying authorities, several receipts per PO Sr without a match, multi-invoice bills.
- Evidence base: one complete non-stock bill HAR (21 MB, through sign & submit), one stock bill HAR up to the item save, and 12 annotated screens of the manual flow.

### 6.8 Scheduled downloads (`services/scheduler/`, `background/scheduler-job.js`)

**Phase 1** (non-tender) and **Phase 2** (tender), each switched by its own `config.json` block. The repo ships Phase 1 on and Phase 2 off.

| Type | Default window (IST) | Cadence | Retry until done | Look-back |
|---|---|---|---|---|
| Bill Status, CRN, R-Note | 09:00–10:00 | once a day | every 10 min | 90 / 30 / 30 days |
| MA, POs by date, ICs by date, ICs from notifications | 09:00–18:00 | hourly (last run 18:00) | every 15 min within the hour | 2 days |
| NIT, Counter Offer, LOA, Tabulation, Correspondence | 10:30–18:30 | hourly | every 15 min | Tabulation 15 days |
| Negotiation | 12:30, 15:30, 18:30 | 3×/day | every 30 min | — |

**Coordination protocol**, run by the Recon Engine:

- **Slot claim**: an atomic claim with a 10-minute lease, a heartbeat every 2 minutes, and one slot per account at a time (Postgres row lock). Outcomes are `done`, `partial`, `failed`, `failed_final` and `missed`. A `done` slot is never run again.
- **Document reservation**: every `downloadKey` is reserved for the claim before anything is fetched. A key anyone already saved (scheduled *or* manual) is skipped silently ("Already saved by Priya on 2026-11-17 at 09:08"). If the reservation fails, nothing is downloaded.
- **Claim check before every upload**: a run that lost its claim stops, and the DocLink that takes over skips what is done.

**Order of checks** (the IREPS-protection invariant):

```
config on → Recon signed in with doclink.schedule.run → verified IREPS account known
→ GET /schedule/due → no manual job running → an IREPS page loaded in this browser in the last 4 min
→ claim won → ONE IREPS request (home page: logged in, same account) → run
```

Nothing goes to IREPS before the claim is won, and never on a timer: twenty DocLinks waking at 09:00 send **one** IREPS request between them.

**Destinations**: scheduled runs save to S3 / ECM only, never locally, with **no local fallback**. A refused upload counts as a failed document and is retried at the next check.

**Phase 2 mechanics**: a claimed tender slot runs in a background, unfocused tab (`tender/schedule-runner.html`) that answers the worker's READY / PING / DONE. Runs are capped at 50 minutes and keep their own `#scheduled` ledger. The sign-in page is never shown in that tab.

**UI**: the Schedule view lets admins (`doclink.schedule.manage`) edit the window, cadence, retry, weekdays and look-back. Everyone sees today's slots ("Earlier today: 3 of 4 runs done, 12 saved"). The toolbar badge shows `!` while a slot waits for an IREPS login.

---

## 7. Save destinations and enterprise integrations

### 7.1 One switch: Local | ECM / S3

| Content | Local | ECM / S3 |
|---|---|---|
| Bill Status, CRN, R-Note exports | `Downloads/DocLink/IREPS/...` | Recon Engine `POST /api/documents` (multipart `customer_id`, `doc_type`, `file`), stored content-addressed in S3 (`s3://<bucket>/<prefix>bronze/<customer>/<type>/<sha256>.xlsx`) and **ingested into reconciliation** ("Loaded into Recon: 12 new, 3 updated, 40 unchanged") |
| IC, PO, MA, tender PDFs | `Downloads/DocLink/<unit>/...` | ECM (Nuxeo), through the Recon gateway (`ecmBackendAws: true`) or directly (`false`) |

When the ECM refuses a document (not signed in, not configured, refused, unavailable), it **falls back to a local save** with an `ECM_*` reason, so nothing is lost. Scheduled runs are the exception (§6.8). An IREPS account that cannot be verified is never guessed; its documents are saved locally.

### 7.2 ECM document model (`services/ecm-catalog.js`)

The document type is `InvoiceCertificate`, with metadata in `InvoiceCertificateSchema`. IC, PO and MA go to the site's *Inputs* folder; tender kinds go to *Tenders*.

| Kind | ECM type id | Metadata | Title | Grouped |
|---|---|---|---|---|
| Inspection Certificate | `inspectionCertificate` | ic_number, customer_po_number, ic_date (+ invoice_number, co_number) | `<IC> - IC` | |
| PO | `poCopy` | customer_po_number | `<PO> - PO` | |
| MA | `modificationAdvise` | customer_po_number, modification_advise_number | `<MA> - MA` | |
| NIT + attachments | `nit` | tender_number, tender_date | `<T> - NIT` | ✔ |
| Corrigendum | `extension` | tender_number, tender_date | `<T> - Extension - <n>` | |
| Negotiation | `nbsp` | same | `<T> - NBSP - <letter>` | |
| Counter offer | `co` | same | `<T> - CO - <letter>` | |
| LOA | `loi` | + loi_number (`<Dept> / <Tender> / <LetterId>`), loi_date | `<T> - LOA` | ✔ |
| Correspondence | `crp` | same | `<T> - CRP - <subject>` | |
| Financial Tabulation | `tenderResult` | same | `<T> - Result` | ✔ |
| Commercial Tabulation | `vct` | same | `<T> - Commercial Tabulation` | |

**Grouped kinds** hold one document per tender. The first PDF becomes `file:content`; later PDFs are appended to `files:files` with Nuxeo `Blob.AttachOnDocument`, without re-sending existing files. Through the Recon gateway (since 1.7.8) each PDF is posted with the document's title, and the gateway files it in that document.

### 7.3 Direct Nuxeo integration (`services/ecm-direct.js`)

- Client-credentials OAuth token, NXQL existence check (`... IN (...)`, one query per kind), batch upload, create in the unit folder, and a folder-uid check once per session.
- Environments: `TEST` and `PROD`, with per-site `ancestorId` and folder uids. On PROD, both accounts' documents currently go to the TST site (its Inputs and Tenders folders) until the client gets access to the Hosur and Rohtak sites.
- **Read-back integrity check**: after every upload, DocLink reads the last byte of the stored file. A copy the ECM can't serve in full is `ECM_FILE_DAMAGED`; DocLink trashes its own new copy and saves locally.
- **"Download again" updates in place** (`PUT /id/{uid}`): the new PDF becomes the main file and the old one is kept as `<name>_old.pdf`. The old file is dropped only with **proof** of damage (the last-byte read fails AND a full read is short or 404). Temporary errors (5xx, 408, 429, timeout) are retried 3× and otherwise leave the document unchanged.
- Duplicate grouped documents created at the same moment by another PC are detected and logged; nothing is merged or trashed.
- Uploads are serialised across the worker and every panel (Web Lock).

### 7.4 Recon Engine API surface DocLink depends on

| Purpose | Endpoints |
|---|---|
| Auth | `POST /api/auth/login`, `GET /api/auth/me`, `GET /api/auth/providers`, `GET /api/auth/okta/extension/start`, `GET /api/auth/okta/extension/finish` |
| Exports to S3 | `POST /api/documents` |
| ECM gateway | `POST /api/ecm/documents`, `POST /api/ecm/documents/exists` |
| Download log | `POST /api/doclink/downloads` (≤ 500), `POST /api/doclink/downloads/check` (≤ 1000 keys), `GET /api/doclink/downloads` |
| Scheduler | `GET/POST/PUT/DELETE /api/doclink/schedules`, `GET /api/doclink/schedule/due`, `POST /schedule/claim`, `/schedule/heartbeat`, `/schedule/finish`, `GET /schedule/today`, `POST /api/doclink/documents/reserve`, `/documents/complete` |

Permissions in the Recon Engine: `doclink.schedule.run` (admin, tendering, tendering_approver) and `doclink.schedule.manage` (admin).

---

## 8. Identity: two logins

| | Login 1: IREPS | Login 2: Recon Engine |
|---|---|---|
| Who | The vendor's IREPS user | The organisation's Recon user |
| How | Manual, in the IREPS tab, with security key / e-sign | DocLink's sign-in page: a password, or **Okta** (`chrome.identity.launchWebAuthFlow`) |
| DocLink's role | Only checks it | Sends the typed password once, then drops it; the session cookie is httpOnly and never read |
| Required for | Everything | Every run while the download log is on (the default) |

- The Okta flow is backend-mediated, with state, nonce and PKCE held in the Recon session. The client secret stays on the backend and never ships in the extension. DocLink opens only the Okta app named in config (issuer + clientId).
- **Fixed extension ID** (`cglncbgakabfoenpkbaoigpclmgkklcl`), pinned by the public `"key"`, gives one stable redirect URI (`https://<id>.chromiumapp.org/okta`) for every copy, unpacked or built. The private `.pem` is kept outside the repo and is needed only for a Chrome Web Store publish.
- If the Recon Engine is unreachable (as opposed to nobody being signed in), the sign-in page offers "Download without the Recon Engine". The run saves locally and its log records queue.

---

## 9. Download log and de-duplication (`services/download-log.js`)

- Every save is recorded for the signed-in Recon user: type, the file name Chrome actually used, destination (Local / ECM / S3), IREPS account, ECM location, and server time (plus IST date and time).
- **Pre-flight**: before a run, DocLink asks which documents *this user* already downloaded *to this destination*, and (under ECM / S3) which are already in the target ECM folder. An "Already downloaded" page lets the user tick documents to fetch again; unanswered for 4 minutes means skip. Skipped documents are never fetched from IREPS.
- **Keys are document numbers, never file names**: `po:<PO>`, `ma:<PO>|<MA>`, `ic:<PO>|<PO Sr>|<Call Id>`, `tender:<category>|<tender>|<id>`, and for exports `export:<type>:<SHA-256 of format + rows>`. Identical exports are therefore not saved twice, while changed rows produce a new file.
- **Never blocking**: when the log or the ECM can't be checked, everything downloads and the panel says so. Records queue in `chrome.storage.local` per context (`sw`, `panel`) under a Web Lock and post in batches of up to 500. A batch the backend refuses outright (400 / 413 / 422) is split, and only the refused records are set aside.
- **My Downloads** view: newest-first table with date (IST), type, file + account, location (Local / ECM · Hosur / ECM · Rohtak / S3), filters, and paging. Admins can see all users.

---

## 10. Safety and compliance model

### 10.1 Read-only guard for tender and correspondence

`requestRefusal` (`tender/tender-core.js`) runs on the **final URL and body of every request**, and on every request a print tab's page makes (`printRequestRefusal`). It refuses:

- write verbs in any path or action-parameter word: submit, save, upload, delete, remove, approve, archive, withdraw, update, insert, logout, logoff, signout, … (including run-together names like `submitbid`, `logoutuser`);
- vendor action pages: `negoBid.do`, `coResponse.do`, `bidProcess.do`, `finalSubmission.do`, `withdrawalOfBid.do`, `paymentProcess.do`, `vendorCorresSubmitReply.do`, …;
- action parameters (`ajaxMode`, `action`, `op`, `mode`, `method`, `dispatch`, `cmd`, …) that name a write;
- any tabulation `pdfType` other than Financial or Commercial, and any "techno" file name.

**Documented exceptions**

| Exception | Detail | Approval |
|---|---|---|
| Upload Bill to IREPS | Draft bill, item and signed documents. User-started, step by step. Signing is by the user's own DSC + PIN; DocLink never signs. Final Sign & Submit stays manual. | Designed in |
| LOA "viewed" marker | `ajxdata.do`, `ajaxMode=updateLoaViewedDataByBidder`, numeric IDs only, read from IREPS's live LOA script. This is the same request IREPS's "View LOA Letter" button sends. If the values can't be read, that LOA fails and nothing is sent. | Tech lead, 15 Nov 2026. Scheduled LOA use chosen by the user on 17 Nov 2026; the approval should be extended to cover it. |

### 10.2 Data handling

- No IREPS credential, cookie, session ID or token is read, stored, logged or put in a URL. The `cookies`, `<all_urls>`, `history`, `bookmarks` and `webRequest` permissions are **not** requested.
- **Redacting logger** (`utils/logger.js`) covers `Cookie:`, `JSESSIONID=`, `Authorization:`, tokens (including JSON and the Struts field), client secrets, API keys and passwords. It keeps the last 1,000 entries, exportable through `doclinkLog.download()`. New secret types require a redaction test.
- Extension CSP: `script-src 'self'; object-src 'none'`.
- `chrome.storage.local` holds only business metadata and identifiers. Parsed data for the preview lives in `chrome.storage.session` (memory only).
- **Fail closed**: an unreadable `config.json` or an invalid `target` means no IREPS URL at all (`IREPS_NOT_CONFIGURED`), never a fallback to the mock. A config URL missing from `host_permissions` is a configuration error.

### 10.3 Permissions (and why)

| Permission | Why |
|---|---|
| `downloads` | Local saves |
| `storage`, `unlimitedStorage` | Job state, ledgers, log queue; the tender ledger grows without a cap |
| `tabs` | Tell whether a tab is on IREPS (panel gating) |
| `offscreen` | `DOMParser` for the worker |
| `sidePanel` | The UI |
| `identity` | Okta sign-in only |
| `scripting` | Bill upload calls from the IREPS tab only |
| `debugger` | Printing published letters to PDF (Chrome shows "DocLink started debugging this browser") |
| `alarms` | Scheduler wake-ups (they only ask the Recon Engine what is due) |
| Hosts | IREPS (real; mock only in test builds), the Recon Engine, the ECM test server |

### 10.4 Internal security self-assessment (16 Nov 2026, `security_review.md`, untracked draft)

No critical findings. Open items:

| ID | Severity | Item |
|---|---|---|
| F1 | High | Direct ECM over plain HTTP, with the client secret in the token request URL (waiting on the ECM team) |
| F2 | Medium | Direct ECM mode needs a client secret on every PC (recommendation: use the Recon gateway in production) |
| F3 | Medium | The `debugger` permission (mitigated: print tab only, every request guarded) |
| F4 | Medium | Production builds point at the **staging** Recon Engine |
| F5 | Low | The service worker doesn't check message senders |
| F6 | Low | A possible real IREPS session ID in git history (test comment) |
| F7 | Low | `npm audit`: 2 moderate findings in build-only tooling |
| F8 | Low | Okta authorization code sent in a GET query to Recon |
| F9 | Info | The LOA viewed write (accepted) |

---

## 11. Reliability engineering

- **Worker survival**: `holdWorker()` wraps every job, and state is saved through `setXState` → `chrome.storage.session` → `restoreSavedJob`. A run cut off by Chrome shows as "Download interrupted"; it never vanishes.
- **Deadlines**: `fetchWithDeadline` gives each Recon, ECM and log request one deadline that covers **headers and body**.
- **Transient vs definite failures**: network, timeout and 5xx failures are retried, and data is kept. A 4xx is a definite refusal. Data is never deleted or replaced because of a transient failure.
- **Idempotence**: POSTs to IREPS are never retried by the correspondence flow; receipts are never billed twice; ledgers and logs make every retry safe.
- **Side effects never fail a run**: a failed footer line or log record never turns a finished download into a failed run.
- **Run questions are answered by the right panel**: a "download again?" prompt is answered by the panel that started the run, not by whichever tab is active.
- **Partial results are explicit**: shortfalls against IREPS's own totals are warnings, and a failing result page fails the export rather than shipping a partial file.

---

## 12. Hand-written file writers (zero dependencies)

| Writer | Notes |
|---|---|
| `utils/xlsx-writer.js` | Office Open XML; inline strings (no numeric coercion of IDs); bold frozen header with auto-filter; data + Info sheets |
| `utils/zip-writer.js` | ZIP, store method, CRC-32 |
| `services/pdf-service.js` | A4, Helvetica, word wrap, card layout, page splitting with "(continued)" headers, running header, "Page X of Y", Flate via `CompressionStream`. Latin-1 only (`₹` → "Rs.") |
| Chrome print engine | Pixel-faithful PDFs of IREPS letter pages via `Page.printToPDF` |

---

## 13. Build and distribution (`scripts/build.mjs`)

- esbuild bundles each entry point and minifies it, then javascript-obfuscator 4.2.2 obfuscates it with a **fixed seed**. Builds are **reproducible**: the tool versions are pinned.
- The three side-panel scripts are bundled together with code splitting, so their shared modules (download log, print queue, diagnostics log) exist once, as they do unpacked.
- Control-flow flattening is deliberately **off**: in 4.2.2 it dropped spread-call arguments (seen in `utils/logger.js` on 15 Nov 2026).
- **Production build** (`npm run build`):
  - requires `"target": "real"`;
  - strips localhost and mock host permissions;
  - stops if config holds a real-looking credential (≥ 8 characters), if a used URL points at localhost, or if a used URL is not covered by the permissions;
  - warns about plain-HTTP origins;
  - logs from `info` up.
- **Test build** (`--allow-mock`) keeps every host and is labelled "test build".
- Every build stamps the git short SHA (plus `-dirty`) into `version_name` and `build-info.json`.
- Output: `dist/doclink/` plus `dist/doclink-<version>-<timestamp>.zip`. Distribution today is **"Load unpacked"** in developer mode; the extension is not on the Chrome Web Store (the key exists for that).
- `config.local.json` (real secrets) is gitignored and never packaged.

---

## 14. Quality system

### 14.1 Automated tests (all passing at snapshot)

| Suite | Runner | Result |
|---|---|---|
| Browser suite (`test/run-tests.html`): parsers, flows against a fake IREPS, sanitiser, logger redaction, writers, ECM, ECM direct, download log, export save, Recon, Recon auth, bill upload, batch, scheduler, PO, IC, MA, CRN, R-Note | Headless Chrome, throwaway profile | **374 / 374** |
| Node suites (`tender/tests/*.mjs`, `test/node/*.mjs`): tender, correspondence, panel, config, with `FakeIreps` + jsdom + a fake `chrome` | `node --test` | **212 / 212** |
| Bill-flow check (`test/mock/bill-flow-check.mjs`): the bill code against every test receipt on mock bill screens | Node, own mock on port 8799 | **PASSED** ("every receipt behaved as expected and every field matched") |

The runner has a per-test 10 s timeout that fails tests by name, and syntax-checks every module when no summary appears. `npm run verify` runs lint, every test and the production build.

### 14.2 Mock IREPS portal (`test/mock/mock-ireps-server.mjs`, port 8765)

- Same paths as the portal, fresh single-use fake Struts tokens, and exact form-field enforcement on search POSTs.
- Simulated login with the portal's own cookie shapes (WebSphere `JSESSIONID`, F5 `TS01b82797`).
- The real IREPS stylesheet, images and jQuery are served at their portal paths.
- Control panel at `/mock/` with scenarios: `auto`, `bills`, `large` (300 bills), `login`, `redirect-login`, `expired`, `no-records`, `token-missing`, `token-invalid`, `http500`, `slow`, `legacy`, `crn-paged`, …
- A bill upload test hub at `/mock/bill/`.
- Switching is one command: `node test/mock/switch-target.mjs mock|real`.

### 14.3 Fixtures

16 captured or invented IREPS pages: bill status (real + sample), CRN search / results / no records, R-Note (assumed + real), MA results, PO results, IC list / results, home page, login page, session expired, no records, bill form page. Raw HAR captures live in the gitignored `01_api_data/`.

### 14.4 Engineering rules (`CLAUDE.md`)

- Coding standards come from the November 2026 code review.
- Definition of done: a failing-then-passing test, lint, an end-to-end gate against the mock compared with the last live-verified build (when IREPS, ECM, Recon, log or worker code is touched), docs in sync, no secrets, and branch + reviewed PR.
- Error catalogue: **169 error codes** across the IREPS, RECON, ECM, OKTA, BILL, SCHEDULE, EXPORT, DOWNLOAD, … families, each resolved to plain-language text by `describeError`. No inline error strings.

---

## 15. Configuration surface (`config.json` + `config.local.json`)

| Key | Purpose |
|---|---|
| `target` | `real` or `mock` (fail closed otherwise) |
| `mockBaseUrl`, `realBaseUrl` | IREPS origins |
| `reconBaseUrl`, `reconCustomerId`, `reconAppUrl` | Recon Engine |
| `okta` { enabled, issuer, clientId, redirectPath } | Recon sign-in via Okta |
| `downloadLog.enabled` | Log + pre-flight + required Recon sign-in |
| `schedular_phase1` / `schedular_phase2` { enabled, documents } | Scheduler switches. Documented exceptions to the "no new config keys" rule, awaiting tech-lead sign-off. |
| `ecmBackendAws` | Gateway (`true`) or direct Nuxeo (`false`) |
| `ecm` { env, domain, clientId, clientSecret, timeoutMs } | Direct ECM (TEST / PROD); secrets only in `config.local.json` |

`config.local.json` overrides: top-level keys replace, and `ecm` merges key by key. Everything is read once per context through `readConfigFiles()`. The config's shape is frozen by tech-lead decision: new behaviour must work by default, not behind a flag.

---

## 16. Known limitations and unverified areas

**Not yet captured from the live portal** (the code is defensive, but unverified):

- the R-Note result layout (the parser is layout-agnostic; a real fixture now exists);
- the empty-result page of a date-range PO search, whether `searchRange=2` filters by PO date, and `recordsPerPage` above 20 for PO;
- an IC-date-only search with an empty PO, and the early-date (01/01/2015) IC window retry;
- the `viewpubIndltr.do` response and its attachment markup (correspondence);
- the ECM `RetrieveInvoiceData` response; re-opening a DocLink-created draft bill to attach documents;
- bill error responses (e.g. a duplicate invoice), multi-receipt / same-state / advance / TPI bills over HTTP.

**Functional limits**

- Text PDFs are Latin-1 only (Devanagari renders as "?"). The parsed data and the HTML preview keep the original characters.
- The session check loads the full Bill Status page (about 7 MB); IREPS has no lighter endpoint.
- Scheduled runs need Chrome open and an IREPS login in the window. DocLink never logs in for anyone, so slots with no active user end `missed`.
- Grouped ECM documents (NIT / LOA / Result) need direct ECM mode until the gateway supports attachments.
- On PROD, every ECM document goes to the TST site (Inputs / Tenders) until the client gets access to the Hosur and Rohtak sites.
- The bill upload's not-supported list is in §6.7.

---

## 17. What is generic and what is specific to the current client

This is the inventory a multi-customer offering has to deal with.

### 17.1 Generic to any IREPS vendor (works as-is)

- The whole IREPS read layer: session, token, lock, parsers, pagination, every download flow (Bill Status, CRN, R-Note, MA, PO, IC, tender, letters, tabulations, correspondence).
- Local saves, file naming, ledgers, batch and retry logic, the read-only guard.
- Account detection: any `(IREPS ID- n)` welcome line; the unit is taken from a `<legal suffix>-<UNIT>` company name when no mapping exists.
- Hand-written XLSX / CSV / PDF output, the mock portal, the test suites and the build pipeline.

### 17.2 Bound to the current client (Wabtec / Faiveley India) today

| Item | Location | What a new customer needs |
|---|---|---|
| IREPS account → unit map (`833` → HOSUR, `60828` → ROHTAK) | `utils/ireps-account.js` `ACCOUNT_UNITS` | Per-customer account / unit mapping |
| ECM sites, folders, ancestor IDs (TEST / PROD, Hosur / Rohtak) | `services/ecm-catalog.js` `ECM_SITES`, `PROD_TST_SITE` | Per-customer ECM targets, or a different DMS |
| ECM schema `InvoiceCertificate` / `InvoiceCertificateSchema`, type vocabulary, title conventions (`<T> - NIT`, …) | `services/ecm-catalog.js` (mirrors recon-engine `document_kinds.toml`) | Mapping to the customer's DMS schema |
| Nuxeo-specific calls (NXQL, batch upload, `Blob.AttachOnDocument`, `Document.Trash`) | `services/ecm-direct.js` | A connector per DMS (SharePoint, OpenText, Documentum, S3-only, …) |
| Supplier GSTIN by division (`WABHSR` → `33AAGCS8525B1ZL`, `WABRTK` → `06AAGCS8525B1ZI`) | `services/bill-upload/bill-rules.js`, `popup/popup.html` options | Customer GSTIN / division table |
| ECM invoice source (`RetrieveInvoiceData`, Oracle-fed columns) | `services/bill-upload/ecm-invoice.js` | The customer's ERP / invoice source (the JSON-file source is already generic) |
| Okta issuer / client (`wabtec.oktapreview.com`) | `config.json` `okta` | The customer's IdP, or password only |
| Recon Engine origin (`wabtec.reconalpha-staging.joulestowatts.com`), ECM host (`wctsrvecmtstsn1.wabtec.com`) | `config.json`, `manifest.json` `host_permissions` | Per-customer origins. Host permissions are compile-time, so either one build per customer or a multi-tenant Recon host |
| Fixed extension ID / key | `manifest.json` `"key"` | One ID for every customer (simplest), or one per customer |

### 17.3 Platform dependencies for multiple customers

- **Recon Engine** is required for the download log, scheduler, S3 / reconciliation, gateway ECM and Okta. It has a `reconCustomerId` and role permissions, but customer isolation for the DocLink tables (downloads, schedules, reservations) is keyed by user and IREPS account, not yet by tenant.
- **Distribution**: unpacked developer-mode installs today. A Chrome Web Store listing (private / unlisted) or enterprise policy force-install is the path to scale; the pinned key already supports it.
- **Per-customer builds vs one build**: host permissions, config and catalog constants are compiled into each build. A single build would need one fixed Recon host serving every tenant, with tenant-specific ECM / unit mapping fetched from it at runtime (which conflicts with the frozen config-shape rule, so it is a design decision).

---

## 18. Development timeline (git)

| Date | Milestone |
|---|---|
| 13 Oct 2026 | Initial extension: Bill Status, CRN, R-Note, MA |
| 14 Oct | Save to Recon Engine (S3), PR #1 |
| 15 Oct | Batch PO-by-date download, IREPS account parsing, PR #2 |
| 16 Oct | IREPS account utilities, Recon integration messages |
| 22 Oct | Tender documents; reliable Negotiation / Counter Offer letters |
| 25–26 Oct | Direct ECM upload, ECM tests, tabulation handling |
| 1 Nov | Mock portal IC dates and rendering |
| 3 Nov | Pinned extension key (stable ID for Okta) |
| 4 Nov | ECM grouped documents / attachment logic |
| 5 Nov | Financial and Commercial Tabulation, file names |
| 6 Nov | Bill upload message types and error catalogue |
| 10 Nov | Bill upload: start fresh for an already-billed receipt |
| 12 Nov | Bill upload: sign and upload documents to the draft bill; v1.4.1 |
| 16 Nov | Codebase refactor (post code review); scheduler Phase 1 |
| 17 Nov | Scheduler messages / errors, Phase 2 (tender), scheduler bug fix and UI; v1.6.1 |

---

## 19. Reference documents in the repo

| File | Content |
|---|---|
| `README.md` | Full functional and technical spec, 23 sections |
| `TESTING.md` | Manual and acceptance tests, mock walkthroughs, live-portal test plan, log diagnostics |
| `upload.md` | IREPS supplier-bill API study: every call, field, source, open item |
| `schedular_implementation_plan.md` | Scheduler design, race analysis, Recon API contract (Appendix A), as-built notes |
| `CLAUDE.md` | Engineering rules, coding standards, definition of done |
| `security_review.md` | Internal security self-assessment (untracked draft) |
| `01_api_data/` (gitignored) | HAR captures and client specs (`TSG India Doculink ECM specifications.xlsx`, bill screenshots) |

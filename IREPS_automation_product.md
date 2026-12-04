# DocLink: IREPS Automation for Railway Suppliers

## What it is

DocLink is a Chrome extension for companies that sell to Indian Railways through the IREPS portal. It does the routine portal work that vendor teams now do by hand:
- it downloads every commercial and tender document;
- it files those documents in the company's own systems;
- it prepares supplier bills in IREPS.

DocLink is in production use with a multi-plant IREPS vendor.

## Who it is for

- **Railway suppliers** with many open POs, frequent inspections and a steady flow of bills.
- **Teams that bid on many tenders** and must track NITs, corrigenda, negotiations, LOAs and results.
- **Multi-plant companies** that hold several IREPS accounts and want documents filed per plant.
- **Finance and reconciliation teams** that need IREPS bill and receipt data in their own systems.

## The problem

IREPS has no bulk export and no integration API. Today, vendor staff:
- open each PO, inspection certificate, letter or tabulation one by one, and save and rename it by hand;
- copy bill status and receipt data out of on-screen tables, 10 rows at a time;
- re-type invoice data into the bill form for every bill (about 10–12 minutes each at our first deployment);
- check IREPS several times a day for new messages, letters and certificates, and still miss some.

---

## Features

### 1. Commercial documents in one click

| Document | What DocLink does |
|---|---|
| **Bill Status** | Exports every bill with its full lifecycle (registered, returned, passed, paid) to Excel: amounts, deductions, CO6 / CO7 and reasons for return |
| **CRN and R-Note** | Exports the full receipt-note list to Excel or CSV, every row, not just the 10 on screen |
| **Purchase Orders** | Downloads PO copies for one PO, or every PO in a date range |
| **Modification Advices** | Downloads MA copies by MA date, filed in a folder per date |
| **Inspection Certificates** | Downloads ICs for a PO, by IC date, or straight from IREPS's "IC issued" notifications |

### 2. Tender documents, end to end

- **NIT packages**: DocLink scans IREPS messages for new tenders and downloads each tender's NIT, attachments, your submitted offer, and every corrigendum.
- **Post-tender letters**: Negotiation, Counter Offer and LOA letters, saved as clean PDFs that look exactly as they do in IREPS.
- **Results**: Financial and Commercial Tabulations, downloaded automatically once the bids are opened.
- **Correspondence**: every pending tender letter and its attachments, in one click.
- DocLink handles railways that reuse the same tender number, so documents are never mixed up.

### 3. Supplier bills prepared in IREPS

- Starting from a PO, DocLink finds the receipts (R-Notes or CRNs) that are ready to bill.
- It takes the matching invoice from the company's document system, from a file, or as typed.
- It checks every value before anything is sent: the invoice, HSN code, GST split and state codes.
- After the user confirms, it creates the draft bill and its line item in IREPS.
- It collects the bill's supporting documents and uploads each one once the user has signed it with their own digital signature.
- **The user always signs and submits**: DocLink never signs, and the final submission stays in IREPS.
- A receipt is never billed twice.

### 4. Scheduled downloads for the whole team

- Downloads run by themselves during the working day:
  - bill and receipt data every morning;
  - POs, MAs and inspection certificates every hour;
  - tender documents, letters and results hourly.
- **Shared across the team**: with 20 people on one IREPS account, each download still happens only once, by whichever user is online.
- Admins set the timings per account and document type. Everyone sees what ran today, and who ran it.
- DocLink never logs in by itself and never keeps the IREPS session open. A scheduled run happens only while a user is logged in to IREPS.

### 5. Documents filed where the business needs them

One switch chooses where documents go:
- **This PC**: organised folders per plant, tender and document type, with IREPS's original file names kept.
- **Document management system (ECM)**: each document is filed in the right plant's folder with searchable metadata (PO number, IC number, tender number and date, LOA number). One record per tender holds the NIT, the LOA and the result together.
- **Reconciliation engine (S3)**: bill and receipt exports are loaded straight into reconciliation ("12 new, 3 updated, 40 unchanged").

If the document system is unavailable, files are saved locally instead, so nothing is lost.

### 6. Never download the same document twice

- Before each run, DocLink shows what was already downloaded, by whom, when and where, and skips it unless the user asks again.
- A **My Downloads** history lists every file saved, with filters by date, type and location. Admins can see the whole team's history.
- A new copy of a document can replace the old one in the document system while keeping the old version.

### 7. Built for multi-plant companies

- DocLink detects which IREPS account is logged in and files each document under the right plant automatically.
- It never guesses: a document from an account it can't verify is kept locally.

---

## Why IT and compliance approve it

- **No passwords or keys.** Users log in to IREPS as usual with their own security key. DocLink never sees, stores or sends IREPS credentials or cookies.
- **Read-only by design.** Every request is checked, and anything that would submit, withdraw, approve or change data in IREPS is blocked. The only writes are bill drafts and bill documents, and only after the user confirms.
- **Signing stays with the user.** Digital signatures always use the user's own DSC and PIN.
- **Runs inside the user's own browser session.** No server holds IREPS access, and no bots or shared logins are involved.
- **Single sign-on** for the company side (Okta supported), with roles for who may run or manage schedules.
- **Full audit trail** of every document saved, by user.

---

## Rolling it out to a new customer

| Step | What we set up |
|---|---|
| IREPS accounts | Map each IREPS account to its plant or unit |
| Document storage | Connect the customer's document system and folders, or use local folders and reconciliation only |
| Sign-in | Connect the customer's SSO, or use password accounts |
| Billing | Load the customer's GSTIN table and connect their invoice source (ERP, document system, or file import) |
| Install | Chrome extension (Chrome 116+), installed per user or pushed by IT policy |

## Current limits

- Bill preparation covers standard full-payment bills. Advance or part payments, price variation, and POs with extra charges (discount, packing, freight) are not yet supported.
- Scheduled runs need Chrome open and a user logged in to IREPS during the run window.
- The document-system connector is built for Nuxeo-based ECM. Other systems need a connector.

/**
 * What the ECM (Nuxeo) holds, for DocLink's direct upload (services/ecm-direct.js):
 * document kinds, their metadata properties and the folders of each site.
 *
 * A mirror of the Recon Engine's ECM gateway config, restricted to the kinds DocLink
 * uploads - keep the two in step:
 *   recon-engine backend/ECM/ecm_client/config/document_kinds.toml
 *   recon-engine backend/ECM/ecm_client/config/sites.test.toml / sites.prod.toml
 * Sources: "TSG India Doculink ECM specifications.xlsx" sheet "ECM - Download speci-v1",
 * "Download and Upload v1.xlsx" ("Complete_Path", "Query to retrieve"), Henri Jézo's
 * emails of 2026-09-28.
 *
 * Every document is the Nuxeo type InvoiceCertificate; its kind is the value of
 * InvoiceCertificateSchema:type.
 */

import { ECM_ENV } from "./ecm-config.js";

export const DOC_TYPE = "InvoiceCertificate";
export const TYPE_PROPERTY = "InvoiceCertificateSchema:type";

/**
 * Field key (what DocLink sends) -> Nuxeo property. Values are strings; *_date as YYYY-MM-DD.
 * Only properties the ECM's InvoiceCertificateSchema has: a search or create naming any other
 * answers HTTP 400 "No such property". tenderDate, loiNumber and loiDate were added to the TEST
 * ECM after 26/10/2026 (seen in GET /nuxeo/api/v1/config/schemas/InvoiceCertificateSchema on
 * 03/11/2026), as the gateway's document_kinds.toml already lists them. The IC's Customer PO
 * Serial Number and Passed Quantity were added to the ECM on 16/11/2026: customerPOSrNumber is
 * the name the spec gives the new PO serial column (sheet "Meta data from ECM Bill upload"),
 * passedQuantity the ECM form's label. The TEST schema read on 30/11/2026 has every property
 * here, tenderPublishedDate included. `node scripts/check-ecm-schema.mjs` checks every
 * property here against the live schema.
 */
export const ECM_FIELDS = Object.freeze({
  invoice_number: "InvoiceCertificateSchema:invoiceNumber",
  customer_po_number: "InvoiceCertificateSchema:customerPONumber",
  customer_po_serial_number: "InvoiceCertificateSchema:customerPOSrNumber",
  passed_quantity: "InvoiceCertificateSchema:passedQuantity",
  ic_number: "InvoiceCertificateSchema:icNumber",
  ic_date: "InvoiceCertificateSchema:icDate",
  co_number: "InvoiceCertificateSchema:coNumber",
  modification_advise_number: "InvoiceCertificateSchema:modificationAdviseNumber",
  tender_number: "InvoiceCertificateSchema:tenderNumber",
  tender_date: "InvoiceCertificateSchema:tenderDate",
  // An NIT's published date: the day IREPS sent its NIT message (Wabtec, 27/11/2026: the publish date is the
  // message's sent date). The ECM shows it as "Tender Published Date": the date property tenderPublishedDate
  // (TEST schema and an NIT filled in by hand, 30/11/2026). 1.7.3 sent "publishedDate", which the ECM does not have.
  published_date: "InvoiceCertificateSchema:tenderPublishedDate",
  loi_number: "InvoiceCertificateSchema:loiNumber",
  loi_date: "InvoiceCertificateSchema:loiDate"
});

// tender_date (the IREPS closing date) is sent whenever the run knows it; only the number is required
const TENDER_FIELDS = Object.freeze({ fields: ["tender_number", "tender_date"], required: ["tender_number"], location: "tenders" });
const tenderKind = (code, extra = {}) => Object.freeze({ ...TENDER_FIELDS, code, title: `{tender_number} - ${code}`, ...extra });
// One ECM document per tender, titled "<tender no> - <code>": the first PDF is its main file
// (file:content), every later one an attachment (files:files), told apart by file name.
// Direct ECM: services/ecm-direct.js adds each later PDF; through the Recon gateway, the gateway does.
const groupKind = (code, extra = {}) => tenderKind(code, { group: true, ...extra });

/**
 * Keyed by ECM_KIND values (services/ecm-service.js; written out here so this module
 * does not import ecm-service.js, which imports the direct upload that imports this).
 * Per kind: fields it may carry, fields an upload must supply, the site location new
 * documents go to, and the dc:title: "<document number> - <code>", as the sheet's row 4
 * (API) names them ("Example Title - IC", "- PO", "- MA", "- NIT", "- NBSP",
 * "- Extension", "- CRP", "- CO", "- Commercial Tabulation"; "- LOA" and "- Result" as the
 * Wabtec team asked on 2026-10-29) with row 8 (Title) giving the number: IC, PO or MA
 * number, else the tender number. `title` is the template used when the upload gives no
 * title; tender uploads give their own (tender/tender-ecm.js), which starts the same way.
 * "ECM - Download speci-v1" marks more fields mandatory than IREPS supplies (or the ECM
 * has, see ECM_FIELDS), so `required` is what DocLink always has; the rest is sent
 * whenever it is known. `details` (see matchFields) describe a document without
 * identifying it.
 */
export const ECM_KINDS = Object.freeze({
  // the PO serial and passed quantity let the ECM link an IC to its invoice (13/11/2026 meeting)
  inspectionCertificate: { fields: ["invoice_number", "customer_po_number", "ic_number", "ic_date", "co_number", "customer_po_serial_number", "passed_quantity"], details: ["customer_po_serial_number", "passed_quantity"], required: ["ic_number", "customer_po_number"], location: "inputs", code: "IC", title: "{ic_number} - IC" },
  poCopy: { fields: ["customer_po_number"], required: ["customer_po_number"], location: "inputs", code: "PO", title: "{customer_po_number} - PO" },
  modificationAdvise: { fields: ["customer_po_number", "modification_advise_number", "tender_number"], required: ["customer_po_number", "modification_advise_number"], location: "inputs", code: "MA", title: "{modification_advise_number} - MA" },
  // grouped (group: true, see groupKind): "<T> - NIT" (tender PDF + its attached documents),
  // "<T> - LOA" (every Advance Acceptance Letter), "<T> - Financial Tabulation" (vft; "<T> - Result" up to 1.7.9)
  // an NIT also carries its published date when the run knows it (tender/tender-ecm.js); it describes the NIT
  // without identifying it, so an NIT stored before the ECM had the property is still found
  nit: groupKind("NIT", { fields: ["tender_number", "tender_date", "published_date"], details: ["published_date"] }),
  loi: groupKind("LOA", { fields: ["tender_number", "tender_date", "loi_number", "loi_date"] }),
  tenderResult: groupKind("Result"), // the ECM's "Tender Result": unused since 1.8.0 (the PROD ECM has no such type; the Financial Tabulation is vft); kept in step with the gateway
  nbsp: tenderKind("NBSP"),
  extension: tenderKind("Extension"),
  crp: tenderKind("CRP"),
  co: tenderKind("CO"),
  vft: groupKind("Financial Tabulation"), // the Financial Tabulation since 1.8.0 (the ECM's "View Financial Tabulation"); the gateway's document_kinds.toml must group it too
  vct: tenderKind("Commercial Tabulation")
});

/** True for a kind kept as one ECM document per tender (nit, loi, vft, tenderResult). */
export const isGroupedKind = (kind) => Boolean(ECM_KINDS[kind] && ECM_KINDS[kind].group);

/**
 * The fields a lookup compares to tell whether a document is already in the ECM: all but the
 * kind's `details`. An IC stored before the ECM had its PO serial and passed quantity holds
 * neither, and must still be found, or it would be stored a second time.
 * @param {string} kind
 * @param {Object<string, string>} fields
 * @returns {Object<string, string>}
 */
export function matchFields(kind, fields) {
  const details = (ECM_KINDS[kind] && ECM_KINDS[kind].details) || [];
  return Object.fromEntries(Object.entries(fields || {}).filter(([key]) => !details.includes(key)));
}

/**
 * The PROD folder DocLink's PROD client may create documents in (16/11/2026), used for every
 * kind of both sites until the per-site folders are supplied. Its path is not confirmed yet:
 * the first upload of a session logs the real one ("ECM folder ... is at ...").
 */
export const PROD_CREATION_FOLDER = Object.freeze({ uid: "99e2faf3-7f92-4d5b-af65-6f90eeb48a53", path: "(PROD creation folder, path to confirm)" });

/**
 * Sites by environment.
 *   siteId       scopes every search (ecm:ancestorId = siteId), as the spreadsheet's queries do
 *   vendorCodes  IREPS account ids whose documents belong here
 *   locations    folder paths (decoded: real spaces)
 *   folderIds    folder uids supplied by the ECM team; an upload goes straight to the uid,
 *                otherwise the path is resolved to one
 */
export const ECM_SITES = Object.freeze({
  [ECM_ENV.TEST]: {
    hosur: {
      name: "Hosur",
      siteId: "ad5090e5-648d-4f75-8c14-7052e8ac3b72",
      vendorCodes: ["833"],
      operatingUnits: ["HOSUR", "HSR"],
      locations: {
        inputs: "/FT/workspaces/Sites/HSR/Invoice Certificate - TS/Inputs",
        tenders: "/FT/workspaces/Sites/HSR/Invoice Certificate - TS/Tenders"
      },
      folderIds: { inputs: "d440070d-3a60-4ad7-bf67-8efeb198e26b", tenders: "aa28acbe-add1-49d3-b0ab-16ab1263996c" }
    },
    rohtak: {
      name: "Rohtak",
      siteId: "34a61f51-10fe-44ce-a669-2ea14dc86ff4",
      vendorCodes: ["60828"],
      operatingUnits: ["ROHTAK", "BRH"],
      locations: {
        inputs: "/FT/workspaces/Sites/BRH - FT India (HPD) - R/Invoice Certificate/Inputs",
        // as the spec writes it ("Invoice Certificate" twice); uploads use the folder uid
        tenders: "/FT/workspaces/Sites/BRH - FT India (HPD) - R/Invoice Certificate/Invoice Certificate - TS/Tenders"
      },
      folderIds: { inputs: "93a37d6e-f3e1-499b-9f10-6ba52f1262bb", tenders: "a6594520-2d2b-4a33-b344-47426e116389" }
    }
  },
  // Site ids from "Download and Upload v1.xlsx"; confirm before first PROD use. Until the ECM
  // team supplies each site's Inputs and Tenders folders, every PROD document of both sites,
  // tenders included, goes to the one creation folder DocLink's PROD client can write to
  // (PROD_CREATION_FOLDER). The spreadsheet's Inputs paths, for when they do:
  //   Hosur  /FT/workspaces/Sites/HSR/Invoice Certificate/Inputs
  //   Rohtak /FT/workspaces/Sites/HPD/Invoice Certificate/Input   ("Input", singular)
  [ECM_ENV.PROD]: {
    hosur: {
      name: "Hosur",
      siteId: "7dfe3fc0-3157-489d-826a-9435e65631fc",
      vendorCodes: ["833"],
      operatingUnits: ["HOSUR", "HSR"],
      locations: { inputs: PROD_CREATION_FOLDER.path, tenders: PROD_CREATION_FOLDER.path },
      folderIds: { inputs: PROD_CREATION_FOLDER.uid, tenders: PROD_CREATION_FOLDER.uid }
    },
    rohtak: {
      name: "Rohtak",
      siteId: "f2a5bf87-877b-4e4c-b4fc-7301cabfd236",
      vendorCodes: ["60828"],
      operatingUnits: ["ROHTAK", "BRH"],
      locations: { inputs: PROD_CREATION_FOLDER.path, tenders: PROD_CREATION_FOLDER.path },
      folderIds: { inputs: PROD_CREATION_FOLDER.uid, tenders: PROD_CREATION_FOLDER.uid }
    }
  }
});

/**
 * The site key a document belongs to, from the IREPS account id (vendor code) and/or the
 * operating unit; when both are given they must agree. Throws an Error naming the problem.
 * @returns {string}  e.g. "hosur"
 */
export function routeSite(env, { irepsAccountId, operatingUnit } = {}) {
  const sites = ECM_SITES[env] || {};
  const picks = [];
  const code = String(irepsAccountId ?? "").trim();
  if (code) {
    const key = Object.keys(sites).find((k) => sites[k].vendorCodes.includes(code));
    if (!key) throw new Error(`no ECM site for IREPS account ${code}`);
    picks.push(key);
  }
  const unit = String(operatingUnit ?? "").trim().toUpperCase();
  if (unit) {
    const key = Object.keys(sites).find((k) => sites[k].operatingUnits.includes(unit));
    if (!key) throw new Error(`no ECM site for operating unit ${operatingUnit}`);
    picks.push(key);
  }
  if (picks.length === 0) throw new Error("no IREPS account or operating unit to pick the ECM site");
  if (new Set(picks).size > 1) throw new Error(`IREPS account ${code} and operating unit ${operatingUnit} belong to different ECM sites`);
  return picks[0];
}

/** A kind's title template filled from `values`, or "" when a placeholder has no value. */
export function renderTitle(template, values) {
  if (!template) return "";
  let missing = false;
  const title = template.replace(/\{(\w+)\}/g, (_, key) => {
    const v = values[key];
    if (v === undefined || v === null || String(v).trim() === "") missing = true;
    return String(v ?? "").trim();
  });
  return missing ? "" : title.trim();
}

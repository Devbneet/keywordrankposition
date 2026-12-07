import test from "node:test";
import assert from "node:assert/strict";

import { inspectGoogleSearchHtml } from "../modules/location/google-location-verifier.js";
import { GOOGLE_LOCATION_STATUSES } from "../modules/location/location-state.js";
import { isTargetDomainMatch } from "../modules/ranking/domain-matcher.js";
import { parseGoogleSerpHtml } from "../modules/ranking/organic-parser.js";
import { calculateOrganicRanking } from "../modules/ranking/ranking-calculator.js";
import {
  createCanonicalRankingResult,
  isCanonicalLiveVerified,
  RANKING_STATUSES,
} from "../modules/ranking/ranking-state.js";
import { handleRuntimeMessage } from "../background/service-worker.js";
import { MESSAGE_TYPES } from "../utils/messages.js";
import { createClientStorage } from "../modules/clients/client-storage.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import { buildRestoreBatchUpdateRequests } from "../modules/sheets/sheet-backup-manager.js";
import { detectSheetStructure } from "../modules/sheets/sheet-structure-detector.js";
import { createSheetUpdater } from "../modules/sheets/sheet-updater.js";
import { evaluateTaskUpdatePolicy } from "../modules/sheets/sheet-update-validator.js";
import { createSheetsWriteClient, UPDATE_MODES } from "../modules/sheets/sheets-write-client.js";
import { createUpdateJournal } from "../modules/sheets/update-journal.js";
import { createStorageClient } from "../modules/storage/storage.js";

function createMemoryChromeStorage() {
  const store = new Map();
  return {
    async get(keys) {
      if (typeof keys === "string") return store.has(keys) ? { [keys]: structuredClone(store.get(keys)) } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (store.has(k)) out[k] = structuredClone(store.get(k));
        return out;
      }
      return Object.fromEntries([...store.entries()].map(([k, v]) => [k, structuredClone(v)]));
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
    },
  };
}

test("Work Package A: rejects IP-based city match, country-only match, and cross-country identical city for strict ranking", () => {
  const ipCityHtml = `<html><body><footer><span class="Q8LRLc">Sydney NSW, Australia</span><span> - From your IP address</span></footer></body></html>`;
  const ipRes = inspectGoogleSearchHtml({ html: ipCityHtml, targetCity: "Sydney", targetCountry: "Australia" });
  assert.equal(ipRes.status, GOOGLE_LOCATION_STATUSES.NON_DEVICE_MATCH);
  assert.equal(ipRes.strictRankingEligible, false);
  assert.equal(ipRes.locationSourceType, "ip");

  const countryOnlyHtml = `<html><body><footer><span class="Q8LRLc">Australia</span><span> - From your device</span></footer></body></html>`;
  const countryRes = inspectGoogleSearchHtml({ html: countryOnlyHtml, targetCity: "", targetCountry: "Australia" });
  assert.equal(countryRes.status, GOOGLE_LOCATION_STATUSES.AMBIGUOUS);
  assert.equal(countryRes.strictRankingEligible, false);

  const sydneyCanadaHtml = `<html><body><footer><span class="Q8LRLc">Sydney, NS, Canada</span><span> - From your device</span></footer></body></html>`;
  const crossCountry = inspectGoogleSearchHtml({ html: sydneyCanadaHtml, targetCity: "Sydney", targetCountry: "Australia" });
  assert.equal(crossCountry.status, GOOGLE_LOCATION_STATUSES.MISMATCH);
});

test("Work Package B: missing pagination link never marks Incomplete as Not Found, detects loops, and rejects domain lookalikes", () => {
  const noNextHtml = `<div id="search"><div class="g"><a href="https://other.com"><h3>Other</h3></a></div></div>`;
  const parsed = parseGoogleSerpHtml({ html: noNextHtml, pageUrl: "https://www.google.com/search?q=test" });
  assert.equal(parsed.endOfResultsVerified, false);

  const calc = calculateOrganicRanking({
    pages: [{ pageNumber: 1, pageUrl: "https://www.google.com/search?q=test", ...parsed }],
    targetDomain: "target.com",
    requestedDepth: 50,
  });
  assert.equal(calc.status, RANKING_STATUSES.INCOMPLETE_SEARCH);

  const loopCalc = calculateOrganicRanking({
    pages: [
      { pageNumber: 1, pageUrl: "https://www.google.com/search?q=test", results: [{ url: "https://a.com", title: "A" }] },
      { pageNumber: 2, pageUrl: "https://www.google.com/search?q=test", results: [{ url: "https://b.com", title: "B" }] },
    ],
    targetDomain: "target.com",
    requestedDepth: 50,
  });
  assert.equal(loopCalc.status, RANKING_STATUSES.INCOMPLETE_SEARCH);

  assert.equal(isTargetDomainMatch({ resultUrl: "https://target.com/page", targetDomain: "target.com" }), true);
  assert.equal(isTargetDomainMatch({ resultUrl: "https://sub.target.com/page", targetDomain: "target.com" }), true);
  assert.equal(isTargetDomainMatch({ resultUrl: "https://not-target.com/page", targetDomain: "target.com" }), false);
  assert.equal(isTargetDomainMatch({ resultUrl: "https://target.com.evil.com/", targetDomain: "target.com" }), false);
});

test("Work Package C: canonical ranking result rejects undefined/IP/manual verification", () => {
  const manualRes = createCanonicalRankingResult({
    keyword: "test",
    targetDomain: "example.com",
    status: RANKING_STATUSES.RANKED,
    position: 1,
    rankingUrl: "https://example.com",
    sourceMode: "manual_html",
    isLiveVerified: true,
  });
  assert.equal(isCanonicalLiveVerified(manualRes), false);

  const ipRes = createCanonicalRankingResult({
    keyword: "test",
    targetDomain: "example.com",
    status: RANKING_STATUSES.RANKED,
    position: 1,
    rankingUrl: "https://example.com",
    browserGpsStatus: "GPS verified",
    googleLocationStatus: "Google location matched",
    googleLocationSourceType: "ip",
    isLiveVerified: true,
  });
  assert.equal(isCanonicalLiveVerified(ipRes), false);
});

test("Work Package E & F: repeated keyword tables get distinct sections, backup preserves userEnteredValue types, and write client validates modes", async () => {
  const rows = [
    ["", "", "Group A", "", "", "", "", ""],
    ["", "", "Keyword", "Search Volume", "Competition", "Landing Page", "SERP", "10-Nov"],
    ["", "", "kw 1", "100", "Low", "/1", "", "2"],
    ["", "", "", "", "", "", "", ""],
    ["", "", "Group B", "", "", "", "", ""],
    ["", "", "Keyword", "Search Volume", "Competition", "Landing Page", "SERP", "10-Nov"],
    ["", "", "kw 2", "200", "High", "/2", "", "5"],
  ];
  const st = detectSheetStructure({ spreadsheetId: "s1", worksheetId: "0", worksheetName: "Sheet1", displayRows: rows });
  assert.ok(new Set((st.keywordRows || []).map((r) => r.keywordGroup)).size >= 2);

  const restoreRes = buildRestoreBatchUpdateRequests({
    worksheetId: 0,
    snapshotData: {
      gridData: {
        rowData: [
          {
            values: [
              { userEnteredValue: { stringValue: "kw" } },
              { userEnteredValue: { numberValue: 3 } },
              { userEnteredValue: { formulaValue: "=SUM(A1:A2)" } },
            ],
          },
        ],
      },
    },
  });
  const reqs = restoreRes.requests || restoreRes;
  const updateCellsReq = reqs.find((r) => r.updateCells);
  assert.equal(updateCellsReq.updateCells.rows[0].values[1].userEnteredValue.numberValue, 3);
  assert.equal(updateCellsReq.updateCells.rows[0].values[2].userEnteredValue.formulaValue, "=SUM(A1:A2)");

  const writeClient = createSheetsWriteClient({
    authClient: { async getStatus() { return { connected: true, writeAccessEnabled: true }; }, async getValidAccessToken() { return { ok: true, token: "t" }; } },
    sandboxAllowlist: ["sbx_1"],
  });
  const badMode = await writeClient.executeBatchUpdate({ spreadsheetId: "sbx_1", requests: [{}], mode: "invalid" });
  assert.equal(badMode.ok, false);
  const mockMode = await writeClient.executeBatchUpdate({ spreadsheetId: "sbx_1", requests: [{}], mode: UPDATE_MODES.MOCK, dryRun: false });
  assert.equal(mockMode.ok, true);
});

test("RC3 regression: sheetUpdater blocks missing explicit locationId, writeClient blocks untrusted sandboxAllowlist & unapproved production", async () => {
  const storageClient = createStorageClient(createMemoryChromeStorage());
  const clientStorage = createClientStorage({ storageClient, idbFactory: null });
  await clientStorage.saveClient({ clientId: "c1", clientName: "C1", websiteDomain: "c1.com", sheetConfig: { spreadsheetId: "s1", worksheetId: "0", worksheetName: "Sheet1" } });
  await clientStorage.saveLocation({ locationId: "l1", clientId: "c1", locationName: "Sydney" });
  await clientStorage.saveLocation({ locationId: "l2", clientId: "c1", locationName: "Melbourne" });

  const updater = createSheetUpdater({
    authClient: { async getStatus() { return { connected: true, writeAccessEnabled: true }; } },
    sheetReader: {},
    sheetsApiClient: {},
    sheetsWriteClient: {},
    backupManager: {},
    updateJournal: createUpdateJournal({ clientStorage }),
    clientStorage,
  });

  const missingLoc = await updater.generatePreview({ clientId: "c1", locationId: null, job: { jobId: "j1" }, tasks: [] });
  assert.equal(missingLoc.ok, false);
  assert.match(missingLoc.error, /Explicit locationId is required/i);

  const wc = createSheetsWriteClient({
    authClient: { async getStatus() { return { connected: true, writeAccessEnabled: true }; }, async getValidAccessToken() { return { ok: true, token: "t" }; } },
    sandboxAllowlist: ["trusted_only"],
    productionWritesEnabled: false,
  });
  const callerOverrideBlocked = await wc.executeBatchUpdate({
    spreadsheetId: "evil_sheet",
    requests: [{}],
    mode: UPDATE_MODES.SANDBOX,
    sandboxAllowlist: ["evil_sheet"],
  });
  assert.equal(callerOverrideBlocked.ok, false);
});

test("RC3 regression: sheet-update-validator uses canonical verifiedEndOfResults & actualVerifiedDepth, and backup supports multi-GridData + insertedColumnIndex delete", () => {
  const res = evaluateTaskUpdatePolicy({
    task: {
      taskId: "t1",
      rowPosition: 7,
      keyword: "test",
      status: TASK_STATUSES.NOT_FOUND,
      sourceMode: "live_bulk",
      browserGpsStatus: "GPS verified",
      googleLocationStatus: "Google location matched",
      googleLocationSourceType: "device",
      isLiveVerified: true,
      actualVerifiedDepth: 50,
      verifiedEndOfResults: true,
    },
    liveRow: { rowNumber: 7, keyword: "test" },
  });
  assert.equal(res.action, "WRITE_NA");

  const restoreRes2 = buildRestoreBatchUpdateRequests(
    {
      worksheetId: 0,
      snapshotData: {
        gridData: [{ rowData: [{ values: [{ userEnteredValue: { stringValue: "a" } }] }] }],
      },
    },
    { insertedColumnIndex: 7 }
  );
  const reqs = restoreRes2.requests || restoreRes2;
  assert.ok(reqs.some((r) => r.deleteDimension && r.deleteDimension.range.startIndex === 7));
});

test("RC3 follow-up integration: service-worker sandbox registration, ranking-calculator incomplete preceding page rejection", async () => {
  const mem = createMemoryChromeStorage();
  const mockChrome = {
    runtime: { getManifest: () => ({ version: "1.0.0", oauth2: { client_id: "123", scopes: [] } }), getURL: (p) => p },
    storage: { local: mem },
    tabs: { async query() { return []; } },
  };
  const regRes = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.SHEETS_REGISTER_SANDBOX,
      payload: { spreadsheetId: "1SandboxSheetIdForTesting12345", label: "Copied Client Sheet", ownerConfirmed: true },
    },
    null,
    mockChrome
  );
  assert.equal(regRes.ok, true);
  const listRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.SHEETS_LIST_SANDBOX }, null, mockChrome);
  assert.equal(listRes.ok, true);
  assert.equal(listRes.sandboxSheets.length, 1);

  const unreliablePos = calculateOrganicRanking({
    pages: [
      { pageNumber: 1, incompleteReason: "Page 1 failed mid-load", results: [] },
      { pageNumber: 2, results: [{ position: 1, url: "https://target.com/", title: "Target" }] },
    ],
    targetDomain: "target.com",
    requestedDepth: 50,
  });
  assert.notEqual(unreliablePos.status, RANKING_STATUSES.RANKED);
});

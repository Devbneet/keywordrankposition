import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleRuntimeMessage } from "../background/service-worker.js";
import { createClientStorage } from "../modules/clients/client-storage.js";
import { createHistoryStorage } from "../modules/history/history-storage.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import {
  ASSISTED_STATES,
  createSearchProviderAdapter,
  createSequentialAssistedRunner,
  DIAGNOSTIC_STAGES,
  EXECUTION_STATES,
  validateSearchProviderAuthorization,
  verifySearchProviderAccess,
} from "../modules/jobs/sequential-assisted-runner.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
import { createGoogleAuthClient, READONLY_SHEETS_SCOPE } from "../modules/sheets/google-auth.js";
import { createSheetBackupManager } from "../modules/sheets/sheet-backup-manager.js";
import { createSheetReader } from "../modules/sheets/sheet-reader.js";
import { createSheetUpdater } from "../modules/sheets/sheet-updater.js";
import { createSheetsApiClient } from "../modules/sheets/sheets-api-client.js";
import { createSheetsWriteClient } from "../modules/sheets/sheets-write-client.js";
import { createUpdateJournal } from "../modules/sheets/update-journal.js";
import { createStorageClient } from "../modules/storage/storage.js";

function buildMockSerpHtml({
  keyword,
  count = 8,
  startOffset = 0,
  targetAtIndex = null,
  nextUrl = null,
  footer = "Denver, Colorado - From your device",
  endMarker = false,
  captcha = false,
}) {
  if (captcha) {
    return `<html><body><form id="captcha-form" action="/sorry/index"><div class="g-recaptcha"></div></form><div>Our systems have detected unusual traffic from your computer network.</div></body></html>`;
  }
  const cards = [];
  for (let i = 0; i < count; i++) {
    const idx = startOffset + i + 1;
    const isTarget = targetAtIndex === i;
    const href = isTarget
      ? `https://tsrcomsupply.com/products/${encodeURIComponent(keyword.replace(/\s+/g, "-"))}`
      : `https://competitor-${idx}.example.org/p/${idx}`;
    const title = isTarget ? `TSR ComSupply — ${keyword}` : `Competitor ${idx}`;
    cards.push(`<div class="MjjYud"><div class="yuRUbf"><a href="${href}"><h3>${title}</h3></a></div></div>`);
  }
  const nextLink = nextUrl ? `<a id="pnnext" href="${nextUrl}">Next</a>` : "";
  const endHtml = endMarker
    ? `<p>In order to show you the most relevant results, we have omitted some entries very similar to the results already displayed.</p>`
    : "";
  return `<html><body><div id="search">${cards.join("")}</div>${nextLink}${endHtml}<div id="Wprf1b">${footer}</div></body></html>`;
}

function createLocalServerChrome({ baseUrl }) {
  const store = new Map();
  const tabs = new Map();
  let nextId = 800;

  return {
    _store: store,
    runtime: {
      getManifest: () => JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")),
    },
    storage: {
      local: {
        async get(keys) {
          if (typeof keys === "string") return store.has(keys) ? { [keys]: structuredClone(store.get(keys)) } : {};
          const out = {};
          for (const k of Array.isArray(keys) ? keys : Object.keys(keys || {})) {
            if (store.has(k)) out[k] = structuredClone(store.get(k));
          }
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        },
        async remove(keys) {
          for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
        },
      },
    },
    tabs: {
      async get(tabId) {
        if (!tabs.has(tabId)) throw new Error(`Missing tab ${tabId}`);
        return { ...tabs.get(tabId) };
      },
      async query() {
        return [...tabs.values()].map((t) => ({ ...t }));
      },
      async create(opts) {
        const t = { id: ++nextId, title: opts.url, status: "complete", active: true, ...opts };
        tabs.set(t.id, t);
        return { ...t };
      },
      async update(tabId, patch) {
        const updated = { ...tabs.get(tabId), ...patch };
        tabs.set(tabId, updated);
        return { ...updated };
      },
      async sendMessage(tabId, msg) {
        if (msg?.type !== "DM_READ_SERP_PAGE") return null;
        const tab = tabs.get(tabId);
        const resp = await fetch(tab.url);
        const html = await resp.text();
        return { ok: true, html, pageUrl: resp.url || tab.url, title: tab.title || "" };
      },
    },
  };
}

test("Search-provider authorization removes obsolete Custom Search API, rejects local flags, and fails Start cleanly without active session", async () => {
  assert.equal(validateSearchProviderAuthorization(null).authorized, false);
  assert.equal(validateSearchProviderAuthorization(true).authorized, false);
  assert.equal(validateSearchProviderAuthorization({ userConfirmed: true, verifiedByProvider: true }).authorized, false);
  assert.equal(
    validateSearchProviderAuthorization({
      provider: "google_custom_search",
      apiKey: "AIzaSyTestKey1234567890",
      cx: "1234567890:abc",
    }).authorized,
    false
  );
  assert.equal(
    validateSearchProviderAuthorization({
      provider: "local_mock_search_provider",
      searchBaseUrl: "https://www.google.com",
    }).authorized,
    false
  );

  // Mock provider adapter strictly isolates mock origin from live google.com
  const mockAdapter = createSearchProviderAdapter({
    provider: "local_mock_search_provider",
    searchBaseUrl: "http://127.0.0.1:4321",
  });
  assert.equal(mockAdapter.isAllowedNavigationUrl("http://127.0.0.1:4321/search?q=tsr"), true);
  assert.equal(mockAdapter.isAllowedNavigationUrl("https://www.google.com/search?q=tsr"), false);

  const chromeApi = createLocalServerChrome({ baseUrl: "https://www.google.com" });
  const startMsgRes = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: {
        targetDomain: "tsrcomsupply.com",
        intendedLocation: "Denver, Colorado, United States",
        unattended: true,
        autoStart: true,
        keywords: [{ keyword: "tsr comsupply", rowPosition: 5 }],
      },
    },
    null,
    chromeApi
  );
  assert.equal(startMsgRes.ok, false);
  assert.equal(startMsgRes.blocked, true);
  assert.equal(startMsgRes.failedStage, DIAGNOSTIC_STAGES.PROVIDER_NOT_CONFIGURED);
  assert.match(startMsgRes.error, /Unattended search is unavailable/i);

  // Must NOT leave an active running session in storage
  const statusAfter = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_GET_STATUS }, null, chromeApi);
  assert.equal(statusAfter.session, null);
});

test("Complete 10-step unattended sequential loop executes end-to-end against local mock HTTP search server & sandbox sheet", async () => {
  let serverPort = 0;
  let triggerCaptchaForKw = null;
  let triggerLocationMismatchForKw = null;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, `http://127.0.0.1:${serverPort}`);
    if (reqUrl.pathname === "/auth-status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ authorized: true, provider: "local_mock_search_provider" }));
      return;
    }
    const q = reqUrl.searchParams.get("q") || "";
    const start = Number(reqUrl.searchParams.get("start") || 0);

    if (triggerCaptchaForKw && q === triggerCaptchaForKw) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(buildMockSerpHtml({ keyword: q, captcha: true }));
      return;
    }

    const footer =
      triggerLocationMismatchForKw && q === triggerLocationMismatchForKw
        ? "India - From your IP address"
        : "Denver, Colorado - From your device";

    let html = "";
    if (q === "tsr comsupply") {
      html = buildMockSerpHtml({ keyword: q, count: 8, startOffset: 0, targetAtIndex: 1, footer });
    } else if (q === "telecom distributor" && start === 0) {
      html = buildMockSerpHtml({
        keyword: q,
        count: 7,
        startOffset: 0,
        targetAtIndex: null,
        nextUrl: `http://127.0.0.1:${serverPort}/search?q=${encodeURIComponent(q)}&start=10`,
        footer,
      });
    } else if (q === "telecom distributor" && start === 10) {
      html = buildMockSerpHtml({ keyword: q, count: 8, startOffset: 10, targetAtIndex: 2, footer });
    } else if (q === "telecom equipment suppliers") {
      html = buildMockSerpHtml({
        keyword: q,
        count: 10,
        startOffset: 0,
        targetAtIndex: null,
        endMarker: true,
        footer,
      });
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverPort = server.address().port;
  const baseUrl = `http://127.0.0.1:${serverPort}`;

  try {
    const chromeApi = createLocalServerChrome({ baseUrl });
    const storageClient = createStorageClient(chromeApi.storage.local);
    const clientStorage = createClientStorage({ storageClient });
    const historyStorage = createHistoryStorage({ storageClient });
    const authClient = createGoogleAuthClient({
      identityApi: {
        getAuthToken: (_o, cb) => cb("tok_rw"),
        removeCachedAuthToken: (_o, cb) => cb(),
      },
      runtimeApi: {
        getManifest: () => ({
          oauth2: { client_id: "1234567890-abc.apps.googleusercontent.com", scopes: [READONLY_SHEETS_SCOPE] },
        }),
      },
      storageClient,
    });
    await authClient.connect();
    await authClient.enableWriteAccess({ userConfirmed: true });

    const sandboxSheetId = "1SandboxAutomatedSheet123";
    const cell = (val, bold = false) =>
      val
        ? {
            formattedValue: val,
            userEnteredValue: { stringValue: val },
            effectiveValue: { stringValue: val },
            effectiveFormat: { textFormat: { bold } },
          }
        : { effectiveFormat: { textFormat: { bold: false } } };
    const sheetMeta = {
      spreadsheetId: sandboxSheetId,
      properties: { title: "Sandbox Sheet", timeZone: "America/Denver" },
      sheets: [
        {
          properties: { sheetId: 0, title: "Sheet1", gridProperties: { rowCount: 30, columnCount: 10 } },
          data: [
            {
              columnMetadata: Array.from({ length: 10 }, () => ({ pixelSize: 120 })),
              rowData: [
                { values: [cell(""), cell(""), cell("Keyword", true), cell(""), cell(""), cell(""), cell("SERP URL", true), cell("07 Dec", true), cell("01 Dec", true)] },
                { values: [cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell("")] },
                { values: [cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell("")] },
                { values: [cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell(""), cell("")] },
                { values: [cell(""), cell(""), cell("tsr comsupply"), cell(""), cell(""), cell(""), cell(""), cell(""), cell("4")] },
                { values: [cell(""), cell(""), cell("telecom distributor"), cell(""), cell(""), cell(""), cell(""), cell(""), cell("12")] },
                { values: [cell(""), cell(""), cell("telecom equipment suppliers"), cell(""), cell(""), cell(""), cell(""), cell(""), cell("NA")] },
              ],
            },
          ],
        },
      ],
    };
    const sheetValues = [
      ["", "", "Keyword", "", "", "", "SERP URL", "07 Dec", "01 Dec"],
      ["", "", "", "", "", "", "", "", ""],
      ["", "", "", "", "", "", "", "", ""],
      ["", "", "", "", "", "", "", "", ""],
      ["", "", "tsr comsupply", "", "", "", "", "", "4"],
      ["", "", "telecom distributor", "", "", "", "", "", "12"],
      ["", "", "telecom equipment suppliers", "", "", "", "", "", "NA"],
    ];

    const writeCalls = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (init?.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        writeCalls.push({ url: u, body });
        for (const req of body.requests || []) {
          if (req.insertDimension?.range?.dimension === "COLUMNS") {
            const idx = req.insertDimension.range.startIndex;
            for (const row of sheetValues) row.splice(idx, 0, "");
            for (const r of sheetMeta.sheets[0].data[0].rowData) r.values.splice(idx, 0, cell(""));
          } else if (req.copyPaste?.source && req.copyPaste?.destination) {
            const srcCol = req.copyPaste.source.startColumnIndex;
            const dstCol = req.copyPaste.destination.startColumnIndex;
            for (const r of sheetMeta.sheets[0].data[0].rowData) {
              if (r.values[srcCol]?.effectiveFormat) {
                r.values[dstCol] = { ...(r.values[dstCol] || {}), effectiveFormat: structuredClone(r.values[srcCol].effectiveFormat) };
              }
            }
          } else if (req.updateCells?.start && req.updateCells?.rows) {
            const rIdx = req.updateCells.start.rowIndex;
            const cIdx = req.updateCells.start.columnIndex;
            for (let dr = 0; dr < req.updateCells.rows.length; dr++) {
              const vals = req.updateCells.rows[dr]?.values || [];
              for (let dc = 0; dc < vals.length; dc++) {
                const uv = vals[dc]?.userEnteredValue;
                const display =
                  uv?.numberValue !== undefined
                    ? String(uv.numberValue)
                    : uv?.stringValue !== undefined
                      ? uv.stringValue
                      : "";
                sheetValues[rIdx + dr][cIdx + dc] = display;
                const prevCell = sheetMeta.sheets[0].data[0].rowData[rIdx + dr].values[cIdx + dc];
                sheetMeta.sheets[0].data[0].rowData[rIdx + dr].values[cIdx + dc] = {
                  ...cell(display),
                  ...(prevCell?.effectiveFormat ? { effectiveFormat: prevCell.effectiveFormat } : {}),
                };
              }
            }
          }
        }
        return { ok: true, status: 200, async json() { return { replies: [{}] }; }, async text() { return "{}"; } };
      }
      const payload = u.includes("values:batchGet")
        ? { valueRanges: [{ values: sheetValues }] }
        : u.includes("/values/")
          ? { values: sheetValues }
          : sheetMeta;
      return { ok: true, status: 200, async json() { return payload; }, async text() { return JSON.stringify(payload); } };
    };

    const sheetsApiClient = createSheetsApiClient({ authClient, fetchImpl });
    const sheetReader = createSheetReader({ sheetsApiClient, clientStorage });
    const backupManager = createSheetBackupManager({ sheetsApiClient, storageClient });
    const updateJournal = createUpdateJournal({ clientStorage });
    const sheetsWriteClient = createSheetsWriteClient({
      authClient,
      fetchImpl,
      sandboxSpreadsheetIds: [sandboxSheetId],
      productionWritesEnabled: false,
    });
    const sheetUpdater = createSheetUpdater({
      authClient,
      sheetReader,
      sheetsApiClient,
      sheetsWriteClient,
      backupManager,
      updateJournal,
      clientStorage,
    });

    const runner = createSequentialAssistedRunner({
      chromeApi,
      storageClient,
      clientStorage,
      historyStorage,
      sheetUpdater,
      sheetBackupManager: backupManager,
    });

    const startAuto = await runner.startSession({
      targetDomain: "tsrcomsupply.com",
      intendedLocation: "Denver, Colorado",
      unattended: true,
      autoStart: true,
      searchProviderAuth: {
        provider: "local_mock_search_provider",
        searchBaseUrl: baseUrl,
      },
      directSheetConfig: {
        spreadsheetId: sandboxSheetId,
        worksheetId: "0",
        worksheetName: "Sheet1",
        keywordColumn: "C",
        serpColumn: "G",
        latestDateColumn: "H",
      },
      keywords: [
        { keyword: "tsr comsupply", rowNumber: 5, rowPosition: 5 },
        { keyword: "telecom distributor", rowNumber: 6, rowPosition: 6 },
        { keyword: "telecom equipment suppliers", rowNumber: 7, rowPosition: 7 },
      ],
      searchDepth: 50,
      reportingDate: "2026-12-08",
      autoUpdateSheet: true,
      sheetMode: "sandbox",
      autoApproveSandboxUpdates: true,
      sandboxConfirmation: {
        approved: true,
        spreadsheetId: sandboxSheetId,
        worksheetId: "0",
        keywordColumn: "C",
        serpColumn: "G",
        latestDateColumn: "H",
        reportingDate: "2026-12-08",
      },
    });
    assert.equal(startAuto.ok, true);
    assert.equal(startAuto.startedNavigation, true);
    assert.match(startAuto.session.tabUrl, /q=tsr%20comsupply/);

    const loopRes = await runner.runUnattendedLoop();
    assert.equal(loopRes.ok, true);
    assert.equal(loopRes.completed, true);
    assert.equal(loopRes.session.status, ASSISTED_STATES.COMPLETED);

    // Keyword 1: ranked #2 on Page 1 (marked as mock, never live-verified)
    assert.equal(loopRes.session.queue[0].status, TASK_STATUSES.RANKED);
    assert.equal(loopRes.session.queue[0].position, 2);
    assert.equal(loopRes.session.queue[0].isMockResult, true);
    assert.equal(loopRes.session.queue[0].isLiveVerified, false);

    // Keyword 2: auto-paginated across 7 results on Page 1 + 3rd result on Page 2 -> position #10
    assert.equal(loopRes.session.queue[1].status, TASK_STATUSES.RANKED);
    assert.equal(loopRes.session.queue[1].position, 10);

    // Keyword 3: verified end of results -> NOT_FOUND
    assert.equal(loopRes.session.queue[2].status, TASK_STATUSES.NOT_FOUND);
    assert.equal(loopRes.session.queue[2].position, null);

    // Mock results cannot be written as verified live rankings
    assert.match(loopRes.session.queue[0].sheetUpdateStatus, /No eligible verified ranking/i);
    assert.equal(writeCalls.length, 0);
    assert.equal(loopRes.session.executionState, EXECUTION_STATES.COMPLETED);

    // Verify sandbox spreadsheet update pipeline executes cleanly on verified live tasks
    const verifiedTasks = loopRes.session.queue.map((t) => ({
      ...t,
      jobId: "sandbox_verify_job",
      isLiveVerified: true,
      isMockResult: false,
      sourceMode: "assisted_external_location",
    }));
    const prevRes = await sheetUpdater.generatePreview({
      clientId: "__direct_session__",
      job: { jobId: "sandbox_verify_job", clientId: "__direct_session__" },
      tasks: verifiedTasks,
      reportingDate: "2026-12-08",
      directSheetConfig: {
        spreadsheetId: sandboxSheetId,
        worksheetId: "0",
        worksheetName: "Sheet1",
        keywordColumn: "C",
        serpColumn: "G",
        latestDateColumn: "H",
      },
    });
    assert.equal(prevRes.ok, true);
    const bkpRes = await backupManager.createAndVerifyBackup({
      clientId: "__direct_session__",
      spreadsheetId: sandboxSheetId,
      worksheetId: "0",
      worksheetName: "Sheet1",
      jobId: "sandbox_verify_job",
      approvedPlanFingerprint: prevRes.preview.planFingerprint,
      preWriteSnapshotFingerprint: prevRes.snapshot.structureFingerprint,
    });
    assert.equal(bkpRes.ok, true);
    const execRes = await sheetUpdater.executeApprovedUpdate({
      clientId: "__direct_session__",
      job: { jobId: "sandbox_verify_job", clientId: "__direct_session__" },
      tasks: verifiedTasks,
      approvedPreview: prevRes.preview,
      approvalConfirmation: true,
      backupId: bkpRes.backup.backupId,
      reportingDate: "2026-12-08",
      mode: "sandbox",
      dryRun: false,
      directSheetConfig: {
        spreadsheetId: sandboxSheetId,
        worksheetId: "0",
        worksheetName: "Sheet1",
        keywordColumn: "C",
        serpColumn: "G",
        latestDateColumn: "H",
      },
    });
    assert.equal(execRes.ok, true);
    assert.ok(writeCalls.length >= 1);

    // Verify Pause, Resume, Stop & Service Worker recovery
    const pauseStart = await runner.startSession({
      targetDomain: "tsrcomsupply.com",
      intendedLocation: "Denver, Colorado, United States",
      unattended: true,
      autoStart: true,
      searchProviderAuth: { provider: "local_mock_search_provider", searchBaseUrl: baseUrl },
      keywords: [{ keyword: "tsr comsupply" }, { keyword: "telecom distributor" }],
      searchDepth: 50,
    });
    assert.equal(pauseStart.ok, true);
    const paused = await runner.pauseSession();
    assert.equal(paused.session.executionState, EXECUTION_STATES.PAUSED);
    const resumed = await runner.resumeSession({ autoResume: true });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.resumedNavigation, true);
    const stopped = await runner.stopSession();
    assert.equal(stopped.session.executionState, EXECUTION_STATES.STOPPED);

    // Verify 109-keyword queue completes end-to-end without manual clicks
    const keywords109 = [
      { keyword: "tsr comsupply" },
      { keyword: "telecom distributor" },
      { keyword: "telecom equipment suppliers" },
      ...Array.from({ length: 106 }, (_, i) => ({ keyword: `tsr comsupply` })),
    ];
    const start109 = await runner.startSession({
      targetDomain: "tsrcomsupply.com",
      intendedLocation: "Denver, Colorado, United States",
      unattended: true,
      autoStart: true,
      searchProviderAuth: { provider: "local_mock_search_provider", searchBaseUrl: baseUrl },
      keywords: keywords109,
      searchDepth: 50,
    });
    assert.equal(start109.ok, true);
    const loop109 = await runner.runUnattendedLoop({ maxSteps: 300 });
    assert.equal(loop109.ok, true);
    assert.equal(loop109.completed, true);
    assert.equal(loop109.session.queue.length, 109);
    assert.equal(loop109.session.executionState, EXECUTION_STATES.COMPLETED);

    // Verify CAPTCHA pauses unattended loop without bypassing
    triggerCaptchaForKw = "telecom distributor";
    await runner.startSession({
      targetDomain: "tsrcomsupply.com",
      intendedLocation: "Denver, Colorado",
      unattended: true,
      searchProviderAuth: {
        provider: "local_mock_search_provider",
        credentialType: "local_test_harness",
        verifiedByProvider: true,
        searchBaseUrl: baseUrl,
      },
      keywords: [{ keyword: "tsr comsupply" }, { keyword: "telecom distributor" }],
      searchDepth: 50,
    });
    const capRes = await runner.runUnattendedLoop();
    assert.equal(capRes.ok, false);
    assert.equal(capRes.session.status, ASSISTED_STATES.CAPTCHA_PAUSED);
    assert.equal(capRes.session.queue[0].status, TASK_STATUSES.RANKED);
    assert.equal(capRes.session.queue[1].status, TASK_STATUSES.PENDING);

    // Verify location mismatch pauses unattended loop
    triggerCaptchaForKw = null;
    triggerLocationMismatchForKw = "tsr comsupply";
    await runner.startSession({
      targetDomain: "tsrcomsupply.com",
      intendedLocation: "Denver, Colorado",
      unattended: true,
      searchProviderAuth: {
        provider: "local_mock_search_provider",
        credentialType: "local_test_harness",
        verifiedByProvider: true,
        searchBaseUrl: baseUrl,
      },
      keywords: [{ keyword: "tsr comsupply" }],
      searchDepth: 50,
    });
    const locRes = await runner.runUnattendedLoop();
    assert.equal(locRes.ok, false);
    assert.equal(locRes.session.status, ASSISTED_STATES.PAUSED);
    assert.equal(locRes.failedStage, DIAGNOSTIC_STAGES.LOCATION_MISMATCH);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

import { calculateOrganicRanking } from "../modules/ranking/ranking-calculator.js";
import { RANKING_STATUSES } from "../modules/ranking/ranking-state.js";

test("SERPTrack rendered DOM parser integration, genuine cross-page URLs vs replay, and 1/10-keyword queues", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.content_scripts[0].js, ["content/serp-parser.js", "content/serp-reader.js"]);
  const parserSrc = fs.readFileSync(path.join(ROOT, "content/serp-parser.js"), "utf8");
  assert.match(parserSrc, /AI Overview/);
  assert.match(parserSrc, /sitelinks/i);
  assert.match(parserSrc, /seoquake/i);
  assert.match(parserSrc, /getClientRects/);

  const genuineCrossPage = calculateOrganicRanking({
    pages: [
      {
        pageNumber: 1,
        pageUrl: "https://www.google.com/search?q=osp+fiber+cable",
        results: [
          { title: "R1", url: "https://shared.example.org/guide" },
          { title: "R2", url: "https://other1.example.org/" },
        ],
      },
      {
        pageNumber: 2,
        pageUrl: "https://www.google.com/search?q=osp+fiber+cable&start=10",
        results: [
          { title: "R1 again", url: "https://shared.example.org/guide" },
          { title: "Target", url: "https://tsrcomsupply.com/osp-fiber-cable" },
        ],
      },
    ],
    targetDomain: "tsrcomsupply.com",
    requestedDepth: 50,
  });
  assert.equal(genuineCrossPage.status, RANKING_STATUSES.RANKED);
  assert.equal(genuineCrossPage.position, 4);

  const replayedPage = calculateOrganicRanking({
    pages: [
      {
        pageNumber: 1,
        pageUrl: "https://www.google.com/search?q=osp+fiber+cable",
        results: [{ title: "R1", url: "https://other1.example.org/" }],
      },
      {
        pageNumber: 2,
        pageUrl: "https://www.google.com/search?q=osp+fiber+cable&start=10",
        results: [{ title: "R1", url: "https://other1.example.org/" }],
      },
    ],
    targetDomain: "tsrcomsupply.com",
    requestedDepth: 50,
  });
  assert.equal(replayedPage.status, RANKING_STATUSES.INCOMPLETE_SEARCH);
  assert.match(replayedPage.errorDetails, /Duplicate SERP page/i);

  const chromeApi = createLocalServerChrome({ baseUrl: "http://127.0.0.1:4999" });
  const storageClient = createStorageClient(chromeApi.storage.local);
  chromeApi.tabs.sendMessage = async (tabId, msg) => {
    if (msg?.type !== "DM_READ_SERP_PAGE") return null;
    const tab = await chromeApi.tabs.get(tabId);
    return {
      ok: true,
      readyState: "complete",
      pageUrl: tab.url,
      html: `<div id="search"><div class="MjjYud"></div></div><div id="Wprf1b">Denver, Colorado - From your device</div>`,
      renderedResults: [
        { position: 1, title: "Other", url: "https://other.example.org/" },
        { position: 2, title: "TSR ComSupply", url: "https://tsrcomsupply.com/" },
      ],
      nextPageUrl: null,
    };
  };

  const runner = createSequentialAssistedRunner({
    chromeApi,
    storageClient,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/auth-status")) {
        return { ok: true, status: 200, async json() { return { authorized: true }; } };
      }
      return { ok: false, status: 404 };
    },
  });

  await runner.startSession({
    targetDomain: "tsrcomsupply.com",
    intendedLocation: "Denver, Colorado, United States",
    unattended: true,
    autoStart: true,
    searchProviderAuth: { provider: "local_mock_search_provider", searchBaseUrl: "http://127.0.0.1:4999" },
    keywords: [{ keyword: "osp fiber cable" }],
  });
  const res1 = await runner.runUnattendedLoop();
  assert.equal(res1.ok, true);
  assert.equal(res1.completed, true);
  assert.equal(res1.session.queue[0].position, 2);

  const kw10 = Array.from({ length: 10 }, (_, i) => ({ keyword: `osp fiber cable ${i + 1}` }));
  await runner.startSession({
    targetDomain: "tsrcomsupply.com",
    intendedLocation: "Denver, Colorado, United States",
    unattended: true,
    autoStart: true,
    searchProviderAuth: { provider: "local_mock_search_provider", searchBaseUrl: "http://127.0.0.1:4999" },
    keywords: kw10,
  });
  const res10 = await runner.runUnattendedLoop();
  assert.equal(res10.ok, true);
  assert.equal(res10.completed, true);
  assert.equal(res10.session.queue.length, 10);
});

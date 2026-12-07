import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { handleRuntimeMessage } from "../background/service-worker.js";
import { createClientStorage } from "../modules/clients/client-storage.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import { ASSISTED_STATES, createSequentialAssistedRunner } from "../modules/jobs/sequential-assisted-runner.js";
import { AUTH_STATES, createGoogleAuthClient, READONLY_SHEETS_SCOPE } from "../modules/sheets/google-auth.js";
import { createSheetUpdater } from "../modules/sheets/sheet-updater.js";
import { createSheetsApiClient } from "../modules/sheets/sheets-api-client.js";
import { createSheetsWriteClient } from "../modules/sheets/sheets-write-client.js";
import { createSheetBackupManager } from "../modules/sheets/sheet-backup-manager.js";
import { createSheetReader } from "../modules/sheets/sheet-reader.js";
import { createUpdateJournal } from "../modules/sheets/update-journal.js";
import { createStorageClient } from "../modules/storage/storage.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function createMockChrome({ tabsSeed = [], htmlByUrl = {}, silentToken = "tok_readonly" } = {}) {
  const store = new Map();
  const tabs = new Map();
  let nextId = 500;
  for (const t of tabsSeed) {
    const id = t.id ?? ++nextId;
    tabs.set(id, { id, title: t.title || t.url, url: t.url, active: Boolean(t.active), status: "complete" });
  }

  return {
    _store: store,
    _tabs: tabs,
    runtime: {
      getManifest: () => JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")),
    },
    identity: {
      getAuthToken(_opts, cb) {
        cb(silentToken);
      },
      removeCachedAuthToken(_opts, cb) {
        cb();
      },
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
        if (!tabs.has(tabId)) throw new Error(`No tab ${tabId}`);
        return { ...tabs.get(tabId) };
      },
      async query() {
        return [...tabs.values()].map((t) => ({ ...t }));
      },
      async update(tabId, patch) {
        if (!tabs.has(tabId)) throw new Error(`No tab ${tabId}`);
        const updated = { ...tabs.get(tabId), ...patch };
        tabs.set(tabId, updated);
        return { ...updated };
      },
      async create(opts) {
        const t = { id: ++nextId, title: opts.url, status: "complete", active: true, ...opts };
        tabs.set(t.id, t);
        return { ...t };
      },
      async sendMessage(tabId, msg) {
        if (msg?.type !== "DM_READ_SERP_PAGE") return null;
        const tab = tabs.get(tabId);
        const html = typeof htmlByUrl === "function" ? htmlByUrl(tab.url) : htmlByUrl[tab.url] || "";
        return { ok: true, html, pageUrl: tab.url, title: tab.title || "" };
      },
    },
  };
}

function buildSerpHtml({ count = 10, startIndex = 1, targetAtIndex = null, nextStart = null, footer = "Denver, Colorado - From your device" } = {}) {
  const cards = [];
  for (let i = 0; i < count; i++) {
    const idx = startIndex + i;
    const isTarget = targetAtIndex === i;
    const href = isTarget ? "https://tsrcomsupply.com/osp-fiber-cable" : `https://example-${idx}.org/page-${idx}`;
    const title = isTarget ? "TSR ComSupply Official" : `Competitor Result ${idx}`;
    cards.push(`<div class="MjjYud"><div class="yuRUbf"><a href="${href}"><h3>${title}</h3></a></div></div>`);
  }
  const nextLink = nextStart !== null ? `<a id="pnnext" href="https://www.google.com/search?q=telecom+distributor&start=${nextStart}">Next</a>` : "";
  return `
    <html><body>
      <div id="search">${cards.join("")}</div>
      ${nextLink}
      <div id="Wprf1b">${footer}</div>
    </body></html>
  `;
}

function build109Keywords() {
  const first3 = [
    { keyword: "tsr comsupply", rowNumber: 5, rowPosition: 5 },
    { keyword: "telecom distributor", rowNumber: 6, rowPosition: 6 },
    { keyword: "telecom equipment suppliers", rowNumber: 7, rowPosition: 7 },
  ];
  const rest = Array.from({ length: 106 }, (_, i) => ({
    keyword: `keyword ${i + 4}`,
    rowNumber: i + 8,
    rowPosition: i + 8,
  }));
  return [...first3, ...rest];
}

test("Google tab detection supports homepage + search tabs, prefers active tab, ignores unrelated tabs, and handles tab closure", async () => {
  const chromeApi = createMockChrome({
    tabsSeed: [
      { id: 10, url: "https://docs.google.com/spreadsheets/d/abc/edit", active: true },
      { id: 11, url: "https://www.bing.com/search?q=tsr+comsupply", active: false },
      { id: 12, url: "https://www.google.com/", active: false },
      { id: 13, url: "https://www.google.com/search?q=tsr+comsupply", active: true },
    ],
  });
  const storageClient = createStorageClient(chromeApi.storage.local);
  const runner = createSequentialAssistedRunner({ chromeApi, storageClient });

  const listed = await runner.listEligibleSearchTabs();
  assert.equal(listed.ok, true);
  assert.deepEqual(
    listed.tabs.map((t) => t.id),
    [13, 12]
  );
  assert.equal(listed.tabs[0].kind, "search");
  assert.equal(listed.tabs[1].kind, "homepage");

  const startRes = await runner.startSession({
    targetDomain: "tsrcomsupply.com",
    intendedLocation: "Denver, Colorado",
    keywords: build109Keywords(),
    searchDepth: 50,
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.session.tabId, 13);

  // Unexpected navigation away from Google pauses gracefully
  const navAway = await runner.handleTabNavigationComplete({ tabId: 13, url: "https://www.bing.com/" });
  assert.equal(navAway.ok, false);
  assert.equal(navAway.session.status, ASSISTED_STATES.PAUSED);

  // Re-resume and test tab closure
  await runner.attachSearchTab({ tabId: 12 });
  const closed = await runner.handleTabRemoved({ tabId: 12 });
  assert.equal(closed.ok, true);
  assert.equal(closed.session.tabId, null);
  assert.equal(closed.session.status, ASSISTED_STATES.PAUSED);
});

test("Search authorization safeguard blocks uninitiated auto-search, while user-initiated search auto-inspects and progresses 109-keyword queue", async () => {
  const htmlByUrl = (url) => {
    const q = new URL(url).searchParams.get("q");
    if (q === "tsr comsupply") return buildSerpHtml({ count: 8, targetAtIndex: 0, nextStart: 10 });
    if (q === "telecom distributor") return buildSerpHtml({ count: 7, targetAtIndex: 3, nextStart: 10 });
    return buildSerpHtml({ count: 10, targetAtIndex: 1, nextStart: 10 });
  };
  const chromeApi = createMockChrome({
    tabsSeed: [{ id: 21, url: "https://www.google.com/", active: true }],
    htmlByUrl,
  });
  const storageClient = createStorageClient(chromeApi.storage.local);
  const runner = createSequentialAssistedRunner({ chromeApi, storageClient });

  const startRes = await runner.startSession({
    targetDomain: "tsrcomsupply.com",
    intendedLocation: "Denver, Colorado",
    keywords: build109Keywords(),
    searchDepth: 50,
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.session.queue.length, 109);

  // Unauthorized auto-search is blocked
  const blockedAuto = await runner.openKeywordSearch({ userInitiated: false });
  assert.equal(blockedAuto.ok, false);
  assert.equal(blockedAuto.authorizationRequired, true);

  // User-initiated Search Current Keyword navigates tab, and completed navigation auto-inspects & advances
  const open1 = await runner.openKeywordSearch({ userInitiated: true });
  assert.equal(open1.ok, true);
  assert.match(open1.searchUrl, /q=tsr%20comsupply/);

  const auto1 = await runner.handleTabNavigationComplete({ tabId: 21, url: open1.searchUrl });
  assert.equal(auto1.ok, true);
  assert.equal(auto1.autoAdvanced, true);
  assert.equal(auto1.session.queue[0].status, TASK_STATUSES.RANKED);
  assert.equal(auto1.session.queue[0].position, 1);
  assert.equal(auto1.session.currentIndex, 1);
  assert.equal(auto1.session.queue[1].keyword, "telecom distributor");

  // Second keyword
  const open2 = await runner.openKeywordSearch({ userInitiated: true });
  const auto2 = await runner.handleTabNavigationComplete({ tabId: 21, url: open2.searchUrl });
  assert.equal(auto2.ok, true);
  assert.equal(auto2.session.queue[1].status, TASK_STATUSES.RANKED);
  assert.equal(auto2.session.queue[1].position, 4);
  assert.equal(auto2.session.currentIndex, 2);
  assert.equal(auto2.session.queue[2].keyword, "telecom equipment suppliers");

  // Pause & Stop preserve completed results
  await runner.pauseSession();
  const stopped = await runner.stopSession();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.session.status, ASSISTED_STATES.STOPPED);
  assert.equal(stopped.session.queue[0].position, 1);
  assert.equal(stopped.session.queue[1].position, 4);
});

test("Pagination with fewer than 10 organic results succeeds without skipped-page false positive, while duplicate/skipped/zero-result pages are rejected", async () => {
  const htmlByUrl = (url) => {
    const u = new URL(url);
    const q = u.searchParams.get("q");
    const start = Number(u.searchParams.get("start") || 0);
    if (q === "telecom distributor" && start === 0) {
      // Only 7 organic results on Page 1, Google Next link points to start=10
      return buildSerpHtml({ count: 7, startIndex: 1, targetAtIndex: null, nextStart: 10 });
    }
    if (q === "telecom distributor" && start === 10) {
      // Target is 2nd organic result on Page 2 -> cumulative position #9!
      return buildSerpHtml({ count: 8, startIndex: 8, targetAtIndex: 1, nextStart: 20 });
    }
    if (q === "zero results kw") {
      return `<html><body><div id="search"></div><div id="Wprf1b">Denver, Colorado - From your device</div></body></html>`;
    }
    return buildSerpHtml({ count: 8, startIndex: 1, targetAtIndex: null, nextStart: 10 });
  };

  const chromeApi = createMockChrome({
    tabsSeed: [{ id: 31, url: "https://www.google.com/search?q=telecom+distributor", active: true }],
    htmlByUrl,
  });
  const storageClient = createStorageClient(chromeApi.storage.local);
  const runner = createSequentialAssistedRunner({ chromeApi, storageClient });

  await runner.startSession({
    targetDomain: "tsrcomsupply.com",
    intendedLocation: "Denver, Colorado",
    keywords: [{ keyword: "telecom distributor" }, { keyword: "zero results kw" }],
    searchDepth: 50,
  });

  // Page 1 has 7 organic results + nextStart=10
  const p1 = await runner.inspectCurrentTabPage();
  assert.equal(p1.ok, true);
  assert.equal(p1.keywordFinished, false);
  assert.equal(p1.session.checkedResults, 7);
  assert.equal(p1.session.currentPageNumber, 2);
  assert.equal(p1.session.expectedNextStartOffset, 10);

  // Duplicate page (start=0 again) is rejected
  const dup = await runner.inspectCurrentTabPage();
  assert.equal(dup.ok, false);
  assert.match(dup.error, /Duplicate page inspection/i);

  // Skipped page (start=20 when expectedNextStartOffset is 10) is rejected
  await chromeApi.tabs.update(31, { url: "https://www.google.com/search?q=telecom+distributor&start=20" });
  const skip = await runner.inspectCurrentTabPage();
  assert.equal(skip.ok, false);
  assert.match(skip.error, /Skipped search page/i);

  // Page 2 at start=10 succeeds even though Page 1 only had 7 organic results!
  await chromeApi.tabs.update(31, { url: "https://www.google.com/search?q=telecom+distributor&start=10" });
  const p2 = await runner.inspectCurrentTabPage({ autoAdvance: true });
  assert.equal(p2.ok, true);
  assert.equal(p2.keywordFinished, true);
  assert.equal(p2.result.position, 9);

  // Zero-result extraction on normal-looking page fails & does NOT advance page counter
  await chromeApi.tabs.update(31, { url: "https://www.google.com/search?q=zero+results+kw" });
  const zeroRes = await runner.inspectCurrentTabPage();
  assert.equal(zeroRes.ok, false);
  assert.equal(zeroRes.failedStage, "PARSING_FAILED");
  assert.equal(zeroRes.zeroResults, true);
  assert.equal(zeroRes.session.currentPageNumber, 1);
});

test("GS Location Changer conflict pauses when Google displays India instead of intended Denver, Colorado", async () => {
  const chromeApi = createMockChrome({
    tabsSeed: [{ id: 41, url: "https://www.google.com/search?q=tsr+comsupply", active: true }],
    htmlByUrl: {
      "https://www.google.com/search?q=tsr+comsupply": buildSerpHtml({
        count: 8,
        targetAtIndex: 0,
        footer: "India - From your IP address",
      }),
    },
  });
  const storageClient = createStorageClient(chromeApi.storage.local);
  const runner = createSequentialAssistedRunner({ chromeApi, storageClient });

  await runner.startSession({
    targetDomain: "tsrcomsupply.com",
    intendedLocation: "Denver, Colorado",
    keywords: [{ keyword: "tsr comsupply" }],
    searchDepth: 50,
  });

  const res = await runner.inspectCurrentTabPage();
  assert.equal(res.ok, false);
  assert.equal(res.failedStage, "LOCATION_MISMATCH");
  assert.equal(res.locationConflict, true);
  assert.equal(res.session.status, ASSISTED_STATES.PAUSED);
  assert.equal(res.session.browserGpsStatus, "External (GS Location Changer)");
  assert.match(res.error, /India/i);
});

test("Google Account connection state reflects actual OAuth token and Side Panel HTML simplifies main UI", async () => {
  const chromeApi = createMockChrome({ silentToken: "valid_token_abc" });
  const storageClient = createStorageClient(chromeApi.storage.local);
  const authClient = createGoogleAuthClient({
    identityApi: chromeApi.identity,
    runtimeApi: chromeApi.runtime,
    storageClient,
  });

  // Even before explicit connect(), silent token probe reports connected: true
  const initialStatus = await authClient.getStatus();
  assert.equal(initialStatus.connected, true);
  assert.equal(initialStatus.status, AUTH_STATES.CONNECTED);

  // Via handleRuntimeMessage as well
  const msgStatus = await handleRuntimeMessage({ type: MESSAGE_TYPES.SHEETS_GET_AUTH_STATUS }, null, chromeApi);
  assert.equal(msgStatus.connected, true);
  assert.equal(msgStatus.status, AUTH_STATES.CONNECTED);

  // Verify Side Panel HTML keeps core controls & hides developer/contextual controls
  const html = fs.readFileSync(path.join(ROOT, "sidepanel/sidepanel.html"), "utf8");
  assert.match(html, /id="sp-auth-badge"/);
  assert.match(html, /id="sp-sheet-url"/);
  assert.match(html, /id="sp-worksheet-select"/);
  assert.match(html, /id="sp-domain"/);
  assert.match(html, /id="sp-depth"/);
  assert.match(html, /id="btn-sp-start"/);
  assert.match(html, /id="btn-sp-pause"/);
  assert.match(html, /id="btn-sp-resume"/);
  assert.match(html, /id="btn-sp-stop"/);
  assert.doesNotMatch(html, /id="btn-sp-inspect"/);
  assert.doesNotMatch(html, /id="btn-sp-next"/);
  assert.doesNotMatch(html, /id="sp-tab-select"/);
  assert.match(html, /<details id="sp-col-settings"/);
});

test("Spreadsheet update preview preserves Sheet1 formatting in Dry-Run mode", async () => {
  const chromeApi = createMockChrome({
    tabsSeed: [{ id: 51, url: "https://www.google.com/search?q=tsr+comsupply", active: true }],
    htmlByUrl: {
      "https://www.google.com/search?q=tsr+comsupply": buildSerpHtml({ count: 8, targetAtIndex: 2 }),
    },
  });
  const storageClient = createStorageClient(chromeApi.storage.local);
  const clientStorage = createClientStorage({ storageClient });
  const authClient = createGoogleAuthClient({
    identityApi: chromeApi.identity,
    runtimeApi: chromeApi.runtime,
    storageClient,
  });
  await authClient.connect();

  const sampleMeta = {
    spreadsheetId: "1SheetTest123456",
    properties: { title: "TSR Sheet", timeZone: "America/Denver" },
    sheets: [
      {
        properties: { sheetId: 0, title: "Sheet1", gridProperties: { rowCount: 20, columnCount: 10 } },
        data: [
          {
            rowData: [
              { values: [{}, {}, { formattedValue: "Keyword" }, {}, {}, {}, { formattedValue: "SERP URL" }, { formattedValue: "07 Dec" }] },
              { values: [{}, {}, {}, {}, {}, {}, {}, {}] },
              { values: [{}, {}, {}, {}, {}, {}, {}, {}] },
              { values: [{}, {}, {}, {}, {}, {}, {}, {}] },
              { values: [{}, {}, { formattedValue: "tsr comsupply" }, {}, {}, {}, {}, {}] },
            ],
          },
        ],
      },
    ],
  };

  const sampleValues = {
    values: [
      ["", "", "Keyword", "", "", "", "SERP URL", "07 Dec"],
      ["", "", "", "", "", "", "", ""],
      ["", "", "", "", "", "", "", ""],
      ["", "", "", "", "", "", "", ""],
      ["", "", "tsr comsupply", "", "", "", "", ""],
    ],
  };

  const fetchImpl = async (url) => {
    const u = String(url);
    const payload = u.includes("values:batchGet")
      ? { valueRanges: [{ values: sampleValues.values }] }
      : u.includes("/values/")
        ? sampleValues
        : sampleMeta;
    return {
      ok: true,
      status: 200,
      async json() {
        return payload;
      },
      async text() {
        return JSON.stringify(payload);
      },
    };
  };

  const sheetsApiClient = createSheetsApiClient({ authClient, fetchImpl });
  const sheetReader = createSheetReader({ sheetsApiClient, clientStorage });
  const backupManager = createSheetBackupManager({ sheetsApiClient, storageClient });
  const updateJournal = createUpdateJournal({ clientStorage });
  const sheetsWriteClient = createSheetsWriteClient({ authClient, fetchImpl, productionWritesEnabled: false });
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
    sheetUpdater,
    sheetBackupManager: backupManager,
  });

  await runner.startSession({
    targetDomain: "tsrcomsupply.com",
    intendedLocation: "Denver, Colorado",
    directSheetConfig: {
      spreadsheetId: "1SheetTest123456",
      worksheetId: "0",
      worksheetName: "Sheet1",
      keywordColumn: "C",
      serpColumn: "G",
      latestDateColumn: "H",
    },
    keywords: [{ keyword: "tsr comsupply", rowNumber: 5, rowPosition: 5 }],
    searchDepth: 50,
    reportingDate: "2026-12-07",
    autoUpdateSheet: true,
    sheetMode: "dry-run",
  });

  const inspected = await runner.inspectCurrentTabPage();
  assert.equal(inspected.ok, true);
  assert.equal(inspected.result.position, 3);
  assert.ok(inspected.result.pendingPreview);
  assert.match(inspected.session.sheetUpdateStatus, /Preview ready/i);
});


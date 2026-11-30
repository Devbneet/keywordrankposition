import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { handleRuntimeMessage } from "../background/service-worker.js";
import { ASSISTED_STATES, createSequentialAssistedRunner } from "../modules/jobs/sequential-assisted-runner.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import { validateClientLocation } from "../modules/clients/client-validator.js";
import { verifyBrowserGeolocation } from "../modules/location/geolocation-verifier.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8");
}

function createRc5MockChrome({
  htmlRef = { current: "" },
  hangGeolocation = false,
  rejectDebuggerOnEval = false,
  throwOnAttach = false,
  evalDelayMs = 0,
} = {}) {
  const store = new Map();
  const tabs = new Map();
  const attachedTabs = new Set();
  let nextTabId = 500;
  let detachCount = 0;

  return {
    _store: store,
    _tabs: tabs,
    _attachedTabs: attachedTabs,
    _getDetachCount: () => detachCount,
    runtime: {
      getManifest: () => ({ version: "1.0.0", version_name: "1.0.0-rc.5", oauth2: { client_id: "123.apps.googleusercontent.com", scopes: [] } }),
      getURL: (p) => `chrome-extension://test/${p}`,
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
      onUpdated: { addListener() {}, removeListener() {} },
      async get(id) {
        if (!tabs.has(id)) throw new Error(`No tab ${id}`);
        return { ...tabs.get(id) };
      },
      async query() {
        return [...tabs.values()].map((t) => ({ ...t }));
      },
      async create(o) {
        const t = { id: ++nextTabId, status: "complete", active: true, ...o };
        tabs.set(t.id, t);
        return { ...t };
      },
      async update(id, o) {
        const updated = { ...tabs.get(id), ...o };
        tabs.set(id, updated);
        return { ...updated };
      },
    },
    debugger: {
      async getTargets() {
        return [...tabs.keys()].map((tabId) => ({ tabId, attached: attachedTabs.has(tabId) }));
      },
      async attach({ tabId }) {
        if (throwOnAttach) throw new Error("Simulated attach failure");
        attachedTabs.add(tabId);
      },
      async detach({ tabId }) {
        detachCount += 1;
        attachedTabs.delete(tabId);
      },
      async sendCommand({ tabId }, method, params) {
        if (method === "Emulation.setGeolocationOverride") {
          tabs.get(tabId)._geo = { ...params };
          return {};
        }
        if (method === "Runtime.evaluate") {
          if (evalDelayMs > 0) {
            await new Promise((r) => setTimeout(r, evalDelayMs));
          }
          if (params.expression.includes("navigator.geolocation")) {
            if (hangGeolocation) {
              return new Promise(() => {}); // never resolves
            }
            const g = tabs.get(tabId)._geo;
            return {
              result: {
                value: {
                  ok: true,
                  permissionStatus: "granted",
                  latitude: g.latitude,
                  longitude: g.longitude,
                  accuracy: g.accuracy,
                },
              },
            };
          }
          if (rejectDebuggerOnEval) {
            throw new Error("Simulated debugger Runtime.evaluate rejection");
          }
          return {
            result: {
              value: {
                html: htmlRef.current,
                pageUrl: tabs.get(tabId).url,
              },
            },
          };
        }
        return {};
      },
    },
  };
}

function buildDenverSerpHtml({ keyword = "tsr comsupply", targetUrl = "https://tsrcomsupply.com/" } = {}) {
  return `
    <html>
      <head><title>${keyword} - Google Search</title></head>
      <body>
        <div id="search">
          <div class="MjjYud">
            <div class="yuRUbf"><a href="${targetUrl}"><h3>TSR ComSupply</h3></a></div>
          </div>
        </div>
        <div id="foot">
          <div id="Wprf1b">Denver, Colorado, United States - From your device</div>
        </div>
      </body>
    </html>
  `;
}

test("RC.5 integrated 12-step assisted workflow: client -> Denver location -> import -> start -> discover/attach tab -> GPS -> inspect -> persist -> next -> stop", async () => {
  const htmlRef = { current: buildDenverSerpHtml({ keyword: "tsr comsupply" }) };
  const mockChrome = createRc5MockChrome({ htmlRef });

  // 1. Create client
  const cli = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.CLIENT_CREATE,
      payload: { clientName: "Demo SEO Client", websiteDomain: "tsrcomsupply.com" },
    },
    null,
    mockChrome
  );
  assert.equal(cli.ok, true);

  // 2. Save Denver, Colorado, United States location
  const loc = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.CLIENT_ADD_LOCATION,
      payload: {
        clientId: cli.client.clientId,
        locationName: "Denver",
        targetCity: "Denver",
        stateRegion: "Colorado",
        country: "United States",
        language: "en-US",
        googleDomain: "google.com",
        latitude: 39.669264,
        longitude: -105.0003303,
        accuracy: 20,
      },
    },
    null,
    mockChrome
  );
  assert.equal(loc.ok, true);
  assert.equal(loc.location.country, "United States");
  assert.equal(loc.location.stateRegion, "Colorado");
  assert.equal(loc.location.language, "en-US");
  assert.equal(loc.location.googleDomain, "google.com");

  // 3. Import keywords
  const imp = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.CLIENT_IMPORT_KEYWORDS_TEXT,
      payload: {
        clientId: cli.client.clientId,
        rawText: "tsr comsupply\ntelecom distributor\ntelecom equipment suppliers",
        defaultLocationId: loc.location.locationId,
      },
    },
    null,
    mockChrome
  );
  assert.equal(imp.ok, true);

  // 4. Start Assisted (without upfront Google verification)
  const startRes = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: {
        clientId: cli.client.clientId,
        locationId: loc.location.locationId,
        keywords: [
          { keyword: "tsr comsupply", rowPosition: 5 },
          { keyword: "telecom distributor", rowPosition: 6 },
        ],
        searchDepth: 50,
        autoUpdateSheet: false,
      },
    },
    null,
    mockChrome
  );
  assert.equal(startRes.ok, true);
  assert.equal(startRes.session.status, ASSISTED_STATES.AWAITING_TAB);

  // 5. Discover existing user Google Search tab
  const searchTab = await mockChrome.tabs.create({
    url: "https://www.google.com/search?q=tsr+comsupply",
    title: "tsr comsupply - Google Search",
  });
  const listRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_LIST_TABS }, null, mockChrome);
  assert.equal(listRes.ok, true);
  assert.equal(listRes.tabs.length, 1);
  assert.equal(listRes.tabs[0].id, searchTab.id);

  // 6 & 7. Attach tab & verify browser GPS
  const attachRes = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId: searchTab.id } },
    null,
    mockChrome
  );
  assert.equal(attachRes.ok, true);
  assert.equal(attachRes.session.status, ASSISTED_STATES.AWAITING_USER_SEARCH);
  assert.equal(attachRes.session.reportedCoords.latitude, 39.669264);

  // 8 & 9. Inspect Current Page & persist result
  const inspectRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(inspectRes.ok, true, inspectRes.error);
  assert.equal(inspectRes.keywordFinished, true);
  assert.equal(inspectRes.session.currentPosition, 1);
  assert.equal(inspectRes.session.currentRankingUrl, "https://tsrcomsupply.com/");
  assert.equal(inspectRes.session.queue[0].status, TASK_STATUSES.RANKED);

  // 11. Advance to next keyword
  const nextRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_NEXT_KEYWORD }, null, mockChrome);
  assert.equal(nextRes.ok, true);
  assert.equal(nextRes.session.currentIndex, 1);

  // 12. Stop session cleanly while preserving keyword 1 result
  const stopRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChrome);
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.session.status, ASSISTED_STATES.STOPPED);
  assert.equal(stopRes.session.queue[0].status, TASK_STATUSES.RANKED);
  assert.ok(mockChrome._getDetachCount() >= 1);
});

test("RC.5 operation lock & Stop recovery: duplicate clicks blocked cleanly, rejected debugger releases lock, Stop cancels hung operation", async () => {
  const htmlRef = { current: buildDenverSerpHtml({ keyword: "tsr comsupply" }) };
  const mockChrome = createRc5MockChrome({ htmlRef, evalDelayMs: 60 });

  const cli = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.CLIENT_CREATE, payload: { clientName: "Lock Client", websiteDomain: "tsrcomsupply.com" } },
    null,
    mockChrome
  );
  const loc = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.CLIENT_ADD_LOCATION,
      payload: {
        clientId: cli.client.clientId,
        locationName: "Denver",
        stateRegion: "Colorado",
        country: "United States",
        latitude: 39.669264,
        longitude: -105.0003303,
      },
    },
    null,
    mockChrome
  );
  const tab = await mockChrome.tabs.create({ url: "https://www.google.com/search?q=tsr+comsupply" });
  await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: { clientId: cli.client.clientId, locationId: loc.location.locationId, keywords: ["tsr comsupply"] },
    },
    null,
    mockChrome
  );
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId: tab.id } }, null, mockChrome);

  // Duplicate Inspect clicks while in flight -> second returns busy:true, first still succeeds & releases lock
  const [first, second] = await Promise.all([
    handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome),
    handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.busy, true);

  // Stop while an operation is pending (simulated slow eval) cancels cleanly & prevents stale callback mutation
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChrome);
  await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: { clientId: cli.client.clientId, locationId: loc.location.locationId, keywords: ["tsr comsupply"] },
    },
    null,
    mockChrome
  );
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId: tab.id } }, null, mockChrome);

  const pendingInspectPromise = handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  await new Promise((r) => setTimeout(r, 10));
  const stopDuringInspect = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChrome);
  assert.equal(stopDuringInspect.ok, true);
  assert.equal(stopDuringInspect.cancelledInFlight, true);
  assert.equal(stopDuringInspect.session.status, ASSISTED_STATES.STOPPED);

  const lateResult = await pendingInspectPromise;
  assert.equal(lateResult.ok, false);
  const statusAfter = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_GET_STATUS }, null, mockChrome);
  assert.equal(statusAfter.session.status, ASSISTED_STATES.STOPPED);
});

test("RC.5 geolocation timeout & debugger rejection release lock and recover safely", async () => {
  const mockChromeHang = createRc5MockChrome({ hangGeolocation: true });
  const geoTimeout = await verifyBrowserGeolocation({
    tabId: 1,
    expectedLatitude: 39.669264,
    expectedLongitude: -105.0003303,
    chromeApi: mockChromeHang,
    timeoutMs: 50,
  });
  assert.equal(geoTimeout.permissionErrorCode, "GEOLOCATION_TIMEOUT");

  const htmlRef = { current: buildDenverSerpHtml() };
  const mockChromeReject = createRc5MockChrome({ htmlRef, rejectDebuggerOnEval: true });
  const cli = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.CLIENT_CREATE, payload: { clientName: "Reject Client", websiteDomain: "tsrcomsupply.com" } },
    null,
    mockChromeReject
  );
  const loc = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.CLIENT_ADD_LOCATION,
      payload: {
        clientId: cli.client.clientId,
        locationName: "Denver",
        stateRegion: "Colorado",
        country: "United States",
        latitude: 39.669264,
        longitude: -105.0003303,
      },
    },
    null,
    mockChromeReject
  );
  const tab = await mockChromeReject.tabs.create({ url: "https://www.google.com/search?q=tsr+comsupply" });
  await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: { clientId: cli.client.clientId, locationId: loc.location.locationId, keywords: ["tsr comsupply"] },
    },
    null,
    mockChromeReject
  );
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId: tab.id } }, null, mockChromeReject);

  const failedInspect = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChromeReject);
  assert.equal(failedInspect.ok, false);
  assert.equal(failedInspect.failedStage, "read_page");

  // Lock must be released so Stop succeeds immediately
  const stopAfterFail = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChromeReject);
  assert.equal(stopAfterFail.ok, true);
});

test("RC.5 country validation, spreadsheet approval strictness, sandbox confirmation, and fixture isolation", async () => {
  // Explicit empty country rejected
  const badCountry = validateClientLocation({
    clientId: "cli_1",
    locationName: "Denver",
    country: "",
    latitude: 39.669264,
    longitude: -105.0003303,
  });
  assert.equal(badCountry.valid, false);
  assert.match(badCountry.errors.join(" "), /Country is required/i);

  const mockChrome = createRc5MockChrome();

  // Runtime fixture HTML override rejected
  const fixtureRuntimeReject = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE,
      payload: { htmlOverride: "<html></html>", isFixtureTest: true },
    },
    null,
    mockChrome
  );
  assert.equal(fixtureRuntimeReject.ok, false);
  assert.match(fixtureRuntimeReject.error, /not permitted|blocked/i);

  // Sandbox registration requires ownerConfirmed: true
  const unconfirmedSandbox = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.SHEETS_REGISTER_SANDBOX,
      payload: { spreadsheetId: "1234567890abcdef", label: "Test Copy" },
    },
    null,
    mockChrome
  );
  assert.equal(unconfirmedSandbox.ok, false);

  const confirmedSandbox = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.SHEETS_REGISTER_SANDBOX,
      payload: { spreadsheetId: "1234567890abcdef", label: "Test Copy", ownerConfirmed: true },
    },
    null,
    mockChrome
  );
  assert.equal(confirmedSandbox.ok, true);
  assert.equal(confirmedSandbox.sandboxSheets.length, 1);

  const listedSandbox = await handleRuntimeMessage({ type: MESSAGE_TYPES.SHEETS_LIST_SANDBOX }, null, mockChrome);
  assert.equal(listedSandbox.ok, true);
  assert.equal(listedSandbox.sandboxSheets[0].spreadsheetId, "1234567890abcdef");

  // Strict approval validation
  const store = new Map();
  const storageClient = {
    async get(k) { return store.has(k) ? { [k]: structuredClone(store.get(k)) } : {}; },
    async set(o) { for (const [k, v] of Object.entries(o)) store.set(k, structuredClone(v)); return { ok: true }; },
  };
  const runner = createSequentialAssistedRunner({ chromeApi: mockChrome, storageClient });
  const dryRunApprove = await runner.approveSheetUpdate({ approved: true, mode: "dry-run" });
  assert.equal(dryRunApprove.ok, false);
  assert.match(dryRunApprove.error, /Dry-Run/i);

  const missingFpApprove = await runner.approveSheetUpdate({ approved: true, mode: "sandbox" });
  assert.equal(missingFpApprove.ok, false);
});


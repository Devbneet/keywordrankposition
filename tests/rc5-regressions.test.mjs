import test from "node:test";
import assert from "node:assert/strict";

import { handleRuntimeMessage } from "../background/service-worker.js";
import { ASSISTED_STATES, createSequentialAssistedRunner } from "../modules/jobs/sequential-assisted-runner.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

function createRc5MockChrome({
  htmlRef = { current: "" },
  rejectOnSendMessage = false,
  sendDelayMs = 0,
} = {}) {
  const store = new Map();
  const tabs = new Map();
  let nextTabId = 500;

  return {
    _store: store,
    _tabs: tabs,
    runtime: {
      getManifest: () => ({ version: "1.0.0", oauth2: { client_id: "123.apps.googleusercontent.com", scopes: [] } }),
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
      async sendMessage(tabId, msg) {
        if (msg?.type !== "DM_READ_SERP_PAGE") return null;
        if (sendDelayMs > 0) await new Promise((r) => setTimeout(r, sendDelayMs));
        if (rejectOnSendMessage) throw new Error("Simulated content script read error");
        const tab = tabs.get(tabId);
        return { ok: true, html: htmlRef.current, pageUrl: tab.url, title: tab.title || "" };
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
        <div id="foot"><div id="Wprf1b">Denver, Colorado, United States - From your device</div></div>
      </body>
    </html>
  `;
}

test("RC.5 operation lock & Stop recovery: duplicate clicks blocked cleanly, rejected read releases lock, Stop cancels hung operation", async () => {
  const htmlRef = { current: buildDenverSerpHtml({ keyword: "tsr comsupply" }) };
  const mockChrome = createRc5MockChrome({ htmlRef, sendDelayMs: 60 });

  const tab = await mockChrome.tabs.create({ url: "https://www.google.com/search?q=tsr+comsupply" });
  await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: { targetDomain: "tsrcomsupply.com", keywords: ["tsr comsupply", "telecom distributor"] },
    },
    null,
    mockChrome
  );
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId: tab.id } }, null, mockChrome);

  const [first, second] = await Promise.all([
    handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome),
    handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.busy, true);

  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChrome);
  await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: { targetDomain: "tsrcomsupply.com", keywords: ["tsr comsupply"] },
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

test("RC.5 read rejection releases lock and recovers safely", async () => {
  const htmlRef = { current: buildDenverSerpHtml() };
  const mockChromeReject = createRc5MockChrome({ htmlRef, rejectOnSendMessage: true });
  const tab = await mockChromeReject.tabs.create({ url: "https://www.google.com/search?q=tsr+comsupply" });
  await handleRuntimeMessage(
    { type: MESSAGE_TYPES.ASSISTED_START, payload: { targetDomain: "tsrcomsupply.com", keywords: ["tsr comsupply"] } },
    null,
    mockChromeReject
  );
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId: tab.id } }, null, mockChromeReject);

  const failedInspect = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChromeReject);
  assert.equal(failedInspect.ok, false);
  assert.equal(failedInspect.failedStage, "CONTENT_SCRIPT_UNAVAILABLE");

  const stopAfterFail = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChromeReject);
  assert.equal(stopAfterFail.ok, true);
});

test("RC.5 spreadsheet approval strictness, sandbox confirmation, and fixture isolation", async () => {
  const mockChrome = createRc5MockChrome();

  const fixtureRuntimeReject = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE, payload: { htmlOverride: "<html></html>", isFixtureTest: true } },
    null,
    mockChrome
  );
  assert.equal(fixtureRuntimeReject.ok, false);
  assert.match(fixtureRuntimeReject.error, /not permitted|blocked/i);

  const unconfirmedSandbox = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.SHEETS_REGISTER_SANDBOX, payload: { spreadsheetId: "1234567890abcdef", label: "Test Copy" } },
    null,
    mockChrome
  );
  assert.equal(unconfirmedSandbox.ok, false);

  const confirmedSandbox = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.SHEETS_REGISTER_SANDBOX, payload: { spreadsheetId: "1234567890abcdef", label: "Test Copy", ownerConfirmed: true } },
    null,
    mockChrome
  );
  assert.equal(confirmedSandbox.ok, true);
  assert.equal(confirmedSandbox.sandboxSheets.length, 1);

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

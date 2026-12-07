import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { handleRuntimeMessage } from "../background/service-worker.js";
import { ASSISTED_STATES } from "../modules/jobs/sequential-assisted-runner.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import { createClientStorage } from "../modules/clients/client-storage.js";
import { createStorageClient } from "../modules/storage/storage.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function createSidePanelMockChrome({ htmlRef }) {
  const store = new Map();
  const tabs = new Map();
  let nextTabId = 1200;

  return {
    _tabs: tabs,
    runtime: {
      getManifest: () => JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")),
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
        const tab = tabs.get(tabId);
        return { ok: true, html: htmlRef.current, pageUrl: tab.url, title: tab.title || "" };
      },
    },
  };
}

test("Side Panel MV3 manifest & files exist without default_popup or legacy permissions", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.ok(manifest.permissions.includes("sidePanel"));
  assert.equal(manifest.permissions.includes("debugger"), false);
  assert.equal(manifest.permissions.includes("alarms"), false);
  assert.equal(manifest.permissions.includes("notifications"), false);
  assert.equal(manifest.side_panel?.default_path, "sidepanel/sidepanel.html");
  assert.equal(manifest.action?.default_popup, undefined);
  assert.equal(fs.existsSync(path.join(ROOT, "sidepanel/sidepanel.html")), true);
  assert.equal(fs.existsSync(path.join(ROOT, "sidepanel/sidepanel.css")), true);
  assert.equal(fs.existsSync(path.join(ROOT, "sidepanel/sidepanel.js")), true);
});

test("Clientless direct session workflow: start without clientId/locationId, inspect via content script, pause/reopen/resume, and preserve existing storage data", async () => {
  const htmlRef = {
    current: `
      <div id="search">
        <div class="MjjYud"><div class="yuRUbf"><a href="https://tsrcomsupply.com/"><h3>TSR ComSupply</h3></a></div></div>
      </div>
      <div id="Wprf1b">Denver, Colorado - From your device</div>
    `,
  };
  const mockChrome = createSidePanelMockChrome({ htmlRef });

  // Seed legacy client record directly in storage to verify non-destructive preservation
  const storage = createStorageClient(mockChrome.storage.local);
  const clientStorage = createClientStorage({ storageClient: storage });
  await clientStorage.saveClient({ clientId: "cli_legacy", clientName: "Preserved Legacy Client", websiteDomain: "legacy.example.com" });

  const tab = await mockChrome.tabs.create({ url: "https://www.google.com/search?q=tsr+comsupply" });

  const startRes = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: {
        targetDomain: "tsrcomsupply.com",
        directSheetConfig: {
          spreadsheetId: "1DirectSheetId123456",
          worksheetId: "0",
          worksheetName: "Sheet1",
          keywordColumn: "C",
          serpColumn: "G",
          latestDateColumn: "H",
        },
        tabId: tab.id,
        keywords: [
          { keyword: "tsr comsupply", rowPosition: 5 },
          { keyword: "osp fiber cable", rowPosition: 6 },
        ],
        searchDepth: 50,
        autoUpdateSheet: false,
      },
    },
    null,
    mockChrome
  );
  assert.equal(startRes.ok, true, startRes.error);
  assert.equal(startRes.session.isDirectMode, true);
  assert.equal(startRes.session.status, ASSISTED_STATES.AWAITING_USER_SEARCH);

  const insp = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(insp.ok, true, insp.error);
  assert.equal(insp.session.currentPosition, 1);
  assert.equal(insp.session.currentRankingUrl, "https://tsrcomsupply.com/");
  assert.equal(insp.session.googleDisplayedLocation, "Denver, Colorado");
  assert.equal(insp.session.queue[0].status, TASK_STATUSES.RANKED);

  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_PAUSE }, null, mockChrome);
  const reopened = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_GET_STATUS }, null, mockChrome);
  assert.equal(reopened.ok, true);
  assert.equal(reopened.session.status, ASSISTED_STATES.PAUSED);
  assert.equal(reopened.session.queue[0].status, TASK_STATUSES.RANKED);

  const resumed = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_RESUME }, null, mockChrome);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.session.status, ASSISTED_STATES.AWAITING_USER_SEARCH);

  const stopped = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChrome);
  assert.equal(stopped.ok, true);
  const preserved = await clientStorage.getClient("cli_legacy");
  assert.equal(preserved?.clientName, "Preserved Legacy Client");
});

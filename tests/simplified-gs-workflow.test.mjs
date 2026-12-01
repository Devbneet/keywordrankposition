import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { handleRuntimeMessage } from "../background/service-worker.js";
import { ASSISTED_STATES, RESTRICTION_STATES } from "../modules/jobs/sequential-assisted-runner.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import { evaluateTaskUpdatePolicy, hasPositiveCanonicalEvidence } from "../modules/sheets/sheet-update-validator.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8");
}

/**
 * Mock Chrome environment with ZERO chrome.debugger APIs and standard
 * chrome.tabs.sendMessage content-script communication.
 */
function createContentScriptMockChrome({ htmlRef }) {
  const store = new Map();
  const tabs = new Map();
  let nextTabId = 900;

  return {
    _tabs: tabs,
    _store: store,
    runtime: {
      getManifest: () => ({
        version: "1.0.0",
        version_name: "1.0.0-rc.7",
        oauth2: { client_id: "123.apps.googleusercontent.com", scopes: [] },
      }),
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
        if (!tab) throw new Error(`No tab ${tabId}`);
        return {
          ok: true,
          html: htmlRef.current,
          pageUrl: tab.url,
          title: tab.title || "",
        };
      },
    },
    // Intentionally NO chrome.debugger to prove simplified workflow does not depend on it!
  };
}

test("Simplified GS Location Changer workflow: content-script inspection, multi-page ranking, mismatch pause, duplicate/skipped/incomplete/CAPTCHA guards, and data preservation", async () => {
  const htmlRef = { current: "" };
  const mockChrome = createContentScriptMockChrome({ htmlRef });

  // 1. Setup Demo SEO Client & Denver location + preserve imported keywords
  const cli = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.CLIENT_CREATE, payload: { clientName: "Demo SEO Client", websiteDomain: "tsrcomsupply.com" } },
    null,
    mockChrome
  );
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
      },
    },
    null,
    mockChrome
  );
  await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.CLIENT_IMPORT_KEYWORDS_TEXT,
      payload: {
        clientId: cli.client.clientId,
        rawText: "tsr comsupply\ntelecom distributor\ntelecom equipment suppliers\nosp fiber cable",
        defaultLocationId: loc.location.locationId,
      },
    },
    null,
    mockChrome
  );

  // 2. Start session without GPS or debugger
  const startRes = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: {
        clientId: cli.client.clientId,
        locationId: loc.location.locationId,
        keywords: [
          { keyword: "tsr comsupply", rowPosition: 5 },
          { keyword: "telecom distributor", rowPosition: 6 },
          { keyword: "telecom equipment suppliers", rowPosition: 7 },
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
  assert.equal(startRes.session.browserGpsStatus, "External (GS Location Changer)");

  // 3. Select existing Google Search tab via content script
  const tab = await mockChrome.tabs.create({ url: "https://www.google.com/search?q=wrong+keyword" });
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId: tab.id } }, null, mockChrome);

  // 4. Incorrect keyword detection
  htmlRef.current = `<div id="search"><div class="MjjYud"><a href="https://tsrcomsupply.com/"><h3>TSR</h3></a></div></div>`;
  const wrongKw = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(wrongKw.ok, false);
  assert.equal(wrongKw.failedStage, "page_identity");

  // 5. Location mismatch pauses workflow cleanly
  mockChrome._tabs.get(tab.id).url = "https://www.google.com/search?q=tsr+comsupply&start=0";
  htmlRef.current = `<div id="search"><div class="MjjYud"><a href="https://tsrcomsupply.com/"><h3>TSR</h3></a></div></div><div id="Wprf1b">Sydney, Australia - From your IP address</div>`;
  const locMismatch = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(locMismatch.ok, false);
  assert.equal(locMismatch.failedStage, "google_location");
  assert.equal(locMismatch.session.status, ASSISTED_STATES.PAUSED);

  // Resume after fixing GS Location Changer
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_RESUME }, null, mockChrome);

  // 6. False-positive CAPTCHA prevention (<script> mentioning /sorry/index) + organic extraction #1
  htmlRef.current = `
    <html>
      <head><script>var cfg = "/sorry/index";</script></head>
      <body>
        <div id="seoquake-bar" class="seoquake-overlay"><a href="https://www.seoquake.com/"><h3>SQ</h3></a></div>
        <div id="search"><div class="MjjYud"><div class="yuRUbf"><a href="https://tsrcomsupply.com/"><h3>TSR ComSupply</h3></a></div></div></div>
        <div id="Wprf1b">South Platte, Denver, CO - From your device</div>
      </body>
    </html>
  `;
  const kw1 = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(kw1.ok, true, kw1.error);
  assert.equal(kw1.session.currentPosition, 1);
  assert.equal(kw1.session.currentRankingUrl, "https://tsrcomsupply.com/");
  assert.equal(kw1.session.queue[0].sourceMode, "assisted_external_location");
  assert.equal(kw1.session.queue[0].locationMode, "external_gs_location_changer");

  // 7. Multi-page ranking on Keyword 2 + duplicate page check
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_NEXT_KEYWORD }, null, mockChrome);
  mockChrome._tabs.get(tab.id).url = "https://www.google.com/search?q=telecom+distributor&start=0";
  htmlRef.current = `
    <div id="search">
      <div class="MjjYud"><a href="https://other1.com/"><h3>Other 1</h3></a></div>
      <div class="MjjYud"><a href="https://other2.com/"><h3>Other 2</h3></a></div>
    </div>
    <a id="pnnext" href="/search?q=telecom+distributor&start=2">Next</a>
    <div id="Wprf1b">Denver, CO - From your device</div>
  `;
  const p1 = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(p1.ok, true);
  assert.equal(p1.keywordFinished, false);
  assert.equal(p1.session.currentPageNumber, 2);

  // Duplicate page inspection rejected
  const dup = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(dup.ok, false);
  assert.match(dup.error, /Duplicate page/i);

  // Page 2 finds target at #3
  mockChrome._tabs.get(tab.id).url = "https://www.google.com/search?q=telecom+distributor&start=2";
  htmlRef.current = `
    <div id="search">
      <div class="MjjYud"><a href="https://sub.tsrcomsupply.com/telecom"><h3>TSR Subdomain</h3></a></div>
    </div>
    <div id="Wprf1b">Denver, CO - From your device</div>
  `;
  const p2 = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(p2.ok, true);
  assert.equal(p2.keywordFinished, true);
  assert.equal(p2.session.currentPosition, 3);
  assert.equal(p2.session.currentRankingUrl, "https://sub.tsrcomsupply.com/telecom");

  // 8. Keyword 3 genuine CAPTCHA pauses cleanly while preserving Keywords 1 & 2
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_NEXT_KEYWORD }, null, mockChrome);
  mockChrome._tabs.get(tab.id).url = "https://www.google.com/search?q=telecom+equipment+suppliers";
  htmlRef.current = readFixture("google_location_captcha.html");
  const cap = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(cap.ok, false);
  assert.equal(cap.session.status, ASSISTED_STATES.CAPTCHA_PAUSED);
  assert.equal(cap.session.restrictionStatus, RESTRICTION_STATES.SEARCH_RESTRICTED);
  assert.equal(cap.session.queue[0].status, TASK_STATUSES.RANKED);
  assert.equal(cap.session.queue[1].status, TASK_STATUSES.RANKED);

  // 9. Skip Keyword marks INCOMPLETE_SEARCH (never NA), Stop preserves data, existing client & keywords preserved
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_SKIP_KEYWORD }, null, mockChrome);
  const stop = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChrome);
  assert.equal(stop.ok, true);
  assert.equal(stop.session.queue[2].status, TASK_STATUSES.INCOMPLETE_SEARCH);

  const wsAfter = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.CLIENT_GET_WORKSPACE, payload: { clientId: cli.client.clientId } },
    null,
    mockChrome
  );
  assert.equal(wsAfter.ok, true);
  assert.equal(wsAfter.keywords.length, 4);
  assert.equal(wsAfter.results.length, 2);

  // 10. Google Sheets dry-run validation & reporting date column reuse safety
  const rankedTask = stop.session.queue[0];
  const evCheck = hasPositiveCanonicalEvidence(rankedTask);
  assert.equal(evCheck.ok, true, evCheck.reason);

  const policyRanked = evaluateTaskUpdatePolicy({
    task: rankedTask,
    liveRow: { rowNumber: 5, keyword: "tsr comsupply" },
    isReusingSameDateColumn: true,
    existingSameDateValue: "",
  });
  assert.equal(policyRanked.writeRank, true);
  assert.equal(policyRanked.writeSerp, true);

  const incompleteTask = stop.session.queue[2];
  const policyIncomplete = evaluateTaskUpdatePolicy({
    task: incompleteTask,
    liveRow: { rowNumber: 7, keyword: "telecom equipment suppliers" },
    isReusingSameDateColumn: true,
    existingSameDateValue: "4",
  });
  assert.equal(policyIncomplete.writeRank, false);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { handleRuntimeMessage } from "../background/service-worker.js";
import { ASSISTED_STATES, RESTRICTION_STATES } from "../modules/jobs/sequential-assisted-runner.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import {
  classifySearchPageAccess,
  detectGoogleBlock,
  SEARCH_PAGE_CLASSIFICATIONS,
} from "../modules/location/google-location-verifier.js";
import { verifyBrowserGeolocation } from "../modules/location/geolocation-verifier.js";
import { parseGoogleSerpHtml } from "../modules/ranking/organic-parser.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8");
}

function createRc6MockChrome({ htmlRef, tabActive = true, navigationStartMs = null } = {}) {
  const store = new Map();
  const tabs = new Map();
  const attachedTabs = new Set();
  let nextTabId = 700;

  return {
    _tabs: tabs,
    runtime: {
      getManifest: () => ({ version: "1.0.0", version_name: "1.0.0-rc.6", oauth2: { client_id: "123.apps.googleusercontent.com", scopes: [] } }),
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
        const t = { id: ++nextTabId, status: "complete", active: tabActive, ...o };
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
        attachedTabs.add(tabId);
      },
      async detach({ tabId }) {
        attachedTabs.delete(tabId);
      },
      async sendCommand({ tabId }, method, params) {
        if (method === "Emulation.setGeolocationOverride") {
          tabs.get(tabId)._geo = { ...params };
          return {};
        }
        if (method === "Runtime.evaluate") {
          if (params.expression.includes("navigator.geolocation")) {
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
          return {
            result: {
              value: {
                html: htmlRef.current,
                pageUrl: tabs.get(tabId).url,
                navigationStartMs,
              },
            },
          };
        }
        return {};
      },
    },
  };
}

test("RC.6 search restriction classifier: normal SERP with incidental /sorry/index script & SEOquake UI is NOT blocked; genuine challenges ARE blocked", () => {
  const normalSerpWithScriptAndSeoquake = `
    <!doctype html>
    <html>
      <head>
        <title>tsr comsupply - Google Search</title>
        <script>
          window.__googleAntiBotCfg = { sorryUrl: "https://www.google.com/sorry/index", recaptcha: "g-recaptcha", formId: "captcha-form" };
        </script>
      </head>
      <body>
        <div id="seoquake-bar" class="seoquake-overlay">
          <a href="https://www.seoquake.com/index.html"><h3>SEOquake Diagnostic</h3></a>
        </div>
        <div id="search">
          <div class="MjjYud">
            <div class="yuRUbf"><a href="https://tsrcomsupply.com/"><h3>TSR ComSupply</h3></a></div>
          </div>
          <div class="MjjYud">
            <div class="yuRUbf"><a href="https://example.org/other"><h3>Other Telecom</h3></a></div>
          </div>
        </div>
        <div id="foot"><div id="Wprf1b">South Platte, Denver, CO - From your device</div></div>
      </body>
    </html>
  `;

  const access = classifySearchPageAccess({
    html: normalSerpWithScriptAndSeoquake,
    pageUrl: "https://www.google.com/search?q=tsr+comsupply",
  });
  assert.equal(access.classification, SEARCH_PAGE_CLASSIFICATIONS.NORMAL_RESULTS);
  assert.equal(access.eligibleForRanking, true);
  assert.equal(access.blocked, false);
  assert.equal(detectGoogleBlock({ html: normalSerpWithScriptAndSeoquake, pageUrl: "https://www.google.com/search?q=tsr+comsupply" }), null);

  // SEOquake overlay must be excluded so tsrcomsupply.com is position #1
  const parsed = parseGoogleSerpHtml({
    html: normalSerpWithScriptAndSeoquake,
    pageUrl: "https://www.google.com/search?q=tsr+comsupply",
  });
  assert.equal(parsed.blocked, false);
  assert.equal(parsed.results.length, 2);
  assert.equal(parsed.results[0].url, "https://tsrcomsupply.com/");

  // Genuine CAPTCHA page
  const captchaHtml = readFixture("google_location_captcha.html");
  const captchaClass = classifySearchPageAccess({
    html: captchaHtml,
    pageUrl: "https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dtest",
  });
  assert.equal(captchaClass.classification, SEARCH_PAGE_CLASSIFICATIONS.CONFIRMED_CAPTCHA);
  assert.equal(captchaClass.blocked, true);

  // Genuine visible restriction without SERP
  const restrictionClass = classifySearchPageAccess({
    html: "<html><body><p>Our systems have detected unusual traffic from your computer network.</p></body></html>",
    pageUrl: "https://www.google.com/search?q=test",
  });
  assert.equal(restrictionClass.classification, SEARCH_PAGE_CLASSIFICATIONS.CONFIRMED_RESTRICTION);
  assert.equal(restrictionClass.blocked, true);

  // Consent interstitial
  const consentClass = classifySearchPageAccess({
    html: "<html><body><h1>Before you continue to Google</h1><button>Accept all</button><button>Reject all</button></body></html>",
    pageUrl: "https://consent.google.com/m?continue=https://www.google.com/search",
  });
  assert.equal(consentClass.classification, SEARCH_PAGE_CLASSIFICATIONS.CONSENT_INTERSTITIAL);
  assert.equal(consentClass.blocked, true);

  // Ambiguous / empty page
  const ambiguousClass = classifySearchPageAccess({
    html: "<html><body><div>Loading...</div></body></html>",
    pageUrl: "https://www.google.com/search?q=test",
  });
  assert.equal(ambiguousClass.classification, SEARCH_PAGE_CLASSIFICATIONS.AMBIGUOUS);
  assert.equal(ambiguousClass.eligibleForRanking, false);
  assert.equal(ambiguousClass.blocked, true);

  // Unexpected page
  const unexpectedClass = classifySearchPageAccess({
    html: "<html><body><div>Maps</div></body></html>",
    pageUrl: "https://www.google.com/maps",
  });
  assert.equal(unexpectedClass.classification, SEARCH_PAGE_CLASSIFICATIONS.UNEXPECTED_PAGE);
  assert.equal(unexpectedClass.blocked, true);
});

test("RC.6 background-tab GPS verification returns TAB_NOT_VISIBLE immediately instead of timing out", async () => {
  const mockChromeBg = createRc6MockChrome({ htmlRef: { current: "" }, tabActive: false });
  const tab = await mockChromeBg.tabs.create({ url: "https://www.google.com/search?q=tsr+comsupply" });
  const gpsRes = await verifyBrowserGeolocation({
    tabId: tab.id,
    expectedLatitude: 39.669264,
    expectedLongitude: -105.0003303,
    chromeApi: mockChromeBg,
  });
  assert.equal(gpsRes.permissionErrorCode, "TAB_NOT_VISIBLE");
  assert.match(gpsRes.lastError, /background/i);
});

test("RC.6 integrated workflow: incidental /sorry/index in script passes, search_freshness rejects pre-override page, Resume cannot clear genuine restriction", async () => {
  const htmlRef = {
    current: `
      <html>
        <head><script>var s = "/sorry/index";</script></head>
        <body>
          <div id="seoquake-toolbar" class="seoquake-bar"><a href="https://www.seoquake.com/"><h3>SQ</h3></a></div>
          <div id="search"><div class="MjjYud"><div class="yuRUbf"><a href="https://tsrcomsupply.com/"><h3>TSR ComSupply</h3></a></div></div></div>
          <div id="foot"><div id="Wprf1b">South Platte, Denver, CO - From your device</div></div>
        </body>
      </html>
    `,
  };
  const mockChrome = createRc6MockChrome({ htmlRef, tabActive: true, navigationStartMs: Date.now() + 5000 });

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

  const tab = await mockChrome.tabs.create({ url: "https://www.google.com/search?q=tsr+comsupply" });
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
        autoUpdateSheet: false,
      },
    },
    null,
    mockChrome
  );
  assert.equal(startRes.session.restrictionStatus, RESTRICTION_STATES.NOT_CHECKED);

  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId: tab.id } }, null, mockChrome);

  // Inspect normal page containing incidental /sorry/index script + SEOquake -> succeeds at position #1!
  const inspectOk = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(inspectOk.ok, true, inspectOk.error);
  assert.equal(inspectOk.session.currentPosition, 1);
  assert.equal(inspectOk.session.currentRankingUrl, "https://tsrcomsupply.com/");
  assert.equal(inspectOk.session.restrictionStatus, RESTRICTION_STATES.NORMAL);
  assert.equal(inspectOk.session.queue[0].status, TASK_STATUSES.RANKED);

  // Advance to Keyword 2 and simulate genuine CAPTCHA -> restrictionStatus becomes Search restricted
  await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_NEXT_KEYWORD }, null, mockChrome);
  mockChrome._tabs.get(tab.id).url = "https://www.google.com/search?q=telecom+distributor";
  htmlRef.current = readFixture("google_location_captcha.html");
  const capRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(capRes.ok, false);
  assert.equal(capRes.session.status, ASSISTED_STATES.CAPTCHA_PAUSED);
  assert.equal(capRes.session.restrictionStatus, RESTRICTION_STATES.SEARCH_RESTRICTED);
  assert.equal(capRes.diagnostics.failedStage, "captcha_check");

  // Resume without confirmAccessRestored cannot silently clear Search restricted
  const blockedResume = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_RESUME }, null, mockChrome);
  assert.equal(blockedResume.ok, false);
  assert.equal(blockedResume.restrictionActive, true);

  // Resume with confirmAccessRestored sets Verification required (never Normal) until inspected
  const confirmedResume = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.ASSISTED_RESUME, payload: { confirmAccessRestored: true } },
    null,
    mockChrome
  );
  assert.equal(confirmedResume.ok, true);
  assert.equal(confirmedResume.session.restrictionStatus, RESTRICTION_STATES.VERIFICATION_REQUIRED);
});

test("RC.6 google_location pauses workflow when displayed footer conflicts with expected client location", async () => {
  const htmlRef = {
    current: `<div id="search"><div class="MjjYud"><div class="yuRUbf"><a href="https://tsrcomsupply.com/"><h3>TSR</h3></a></div></div></div><div id="Wprf1b">Sydney, Australia - From your device</div>`,
  };
  const mockChrome = createRc6MockChrome({ htmlRef, tabActive: true });

  const cli = await handleRuntimeMessage(
    { type: MESSAGE_TYPES.CLIENT_CREATE, payload: { clientName: "Conflict Client", websiteDomain: "tsrcomsupply.com" } },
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

  const conflictRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.failedStage, "google_location");
  assert.equal(conflictRes.session.status, ASSISTED_STATES.PAUSED);
  assert.equal(conflictRes.session.restrictionStatus, RESTRICTION_STATES.VERIFICATION_REQUIRED);
});


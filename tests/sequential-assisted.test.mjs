import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { handleRuntimeMessage } from "../background/service-worker.js";
import { ASSISTED_STATES } from "../modules/jobs/sequential-assisted-runner.js";
import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import { calculateOrganicRanking } from "../modules/ranking/ranking-calculator.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8");
}

function createAssistedMockChrome({ htmlRef }) {
  const store = new Map();
  const tabs = new Map();
  let nextTabId = 10;

  return {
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
        const tab = tabs.get(tabId);
        return { ok: true, html: htmlRef.current, pageUrl: tab.url, title: tab.title || "" };
      },
    },
  };
}

test("Sequential Assisted Workflow: processes 1 keyword at a time on 1 tab, stops on match, pauses on CAPTCHA, and enforces controls", async () => {
  const htmlRef = { current: readFixture("serp_page1_rich.html") };
  const mockChrome = createAssistedMockChrome({ htmlRef });

  const searchTab = await mockChrome.tabs.create({
    url: "https://www.google.com/search?q=seo+agency+sydney&start=0",
    title: "seo agency sydney - Google Search",
  });

  const startRes = await handleRuntimeMessage(
    {
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: {
        targetDomain: "pos20.example.com",
        tabId: searchTab.id,
        keywords: [
          { keyword: "seo agency sydney", rowPosition: 7 },
          { keyword: "second keyword", rowPosition: 8 },
        ],
        searchDepth: 50,
        autoUpdateSheet: false,
      },
    },
    null,
    mockChrome
  );
  assert.equal(startRes.ok, true);
  assert.equal(startRes.session.status, ASSISTED_STATES.AWAITING_USER_SEARCH);

  const prematureNext = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_NEXT_KEYWORD }, null, mockChrome);
  assert.equal(prematureNext.ok, false);

  const p1 = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(p1.ok, true);
  assert.equal(p1.keywordFinished, false);
  assert.equal(p1.session.currentPageNumber, 2);
  assert.equal(p1.session.checkedResults, 10);

  mockChrome._tabs.get(searchTab.id).url = "https://www.google.com/search?q=seo+agency+sydney&start=10";
  htmlRef.current = readFixture("serp_page2_rich.html");
  const p2 = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(p2.ok, true);
  assert.equal(p2.keywordFinished, true);
  assert.equal(p2.session.status, ASSISTED_STATES.TARGET_FOUND);
  // Page 2 fixture includes 1 URL that also appeared on Page 1; genuine cross-page ranking slots are preserved (10 + 11 = 21)
  assert.equal(p2.session.currentPosition, 21);
  assert.equal(p2.session.currentRankingUrl, "https://www.pos20.example.com/sydney-seo");
  assert.equal(p2.session.queue[0].status, TASK_STATUSES.RANKED);

  const paused = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_PAUSE }, null, mockChrome);
  assert.equal(paused.session.status, ASSISTED_STATES.PAUSED);
  const resumed = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_RESUME }, null, mockChrome);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.session.status, ASSISTED_STATES.AWAITING_USER_SEARCH);

  const nextRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_NEXT_KEYWORD }, null, mockChrome);
  assert.equal(nextRes.ok, true);
  assert.equal(nextRes.session.currentIndex, 1);
  assert.equal(nextRes.session.currentPageNumber, 1);

  mockChrome._tabs.get(searchTab.id).url = "https://www.google.com/search?q=second+keyword&start=0";
  htmlRef.current = readFixture("google_location_captcha.html");
  const capRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE }, null, mockChrome);
  assert.equal(capRes.ok, false);
  assert.equal(capRes.captchaPaused, true);
  assert.equal(capRes.session.status, ASSISTED_STATES.CAPTCHA_PAUSED);
  assert.equal(capRes.session.queue[0].status, TASK_STATUSES.RANKED);
  assert.equal(capRes.session.queue[1].status, TASK_STATUSES.PENDING);

  const stopRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.ASSISTED_STOP }, null, mockChrome);
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.session.status, ASSISTED_STATES.STOPPED);
});

test("ranking-calculator skipped preceding page validation rejects incomplete page sequence", () => {
  const calcSkipped = calculateOrganicRanking({
    targetDomain: "example.com",
    requestedDepth: 50,
    pages: [{ pageNumber: 2, organicResults: [{ position: 1, url: "https://example.com/", title: "Ex" }] }],
  });
  assert.notEqual(calcSkipped.status, "Ranked");
  assert.match(calcSkipped.errorDetails || "", /Skipped or out-of-order SERP page/i);
});

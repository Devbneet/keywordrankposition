/**
 * Sequential Assisted Ranking Workflow (1 keyword at a time on 1 dedicated tab).
 * Simplified GS Location Changer Integration:
 * - Location & GPS are managed externally by GS Location Changer.
 * - startSession prepares the keyword queue & expected client location for reporting.
 * - attachSearchTab binds one user-selected Google Search tab (no Chrome debugger, no GPS override).
 * - inspectCurrentTabPage reads the permitted search page via the content script (chrome.tabs.sendMessage),
 *   validates domain/query/pagination/restrictions, checks Google's displayed location footer for conflicts,
 *   calculates organic ranking, persists immediately, and prepares a dry-run Google Sheet preview.
 */

import { inspectGoogleSearchHtml, SEARCH_PAGE_CLASSIFICATIONS } from "../location/google-location-verifier.js";
import { GOOGLE_LOCATION_STATUSES } from "../location/location-state.js";
import { normalizeDomain } from "../ranking/domain-matcher.js";
import { parseGoogleSerpHtml } from "../ranking/organic-parser.js";
import { calculateOrganicRanking } from "../ranking/ranking-calculator.js";
import { createCanonicalRankingResult, RANKING_STATUSES } from "../ranking/ranking-state.js";
import { TASK_STATUSES } from "./job-state.js";

export const ASSISTED_STORAGE_KEY = "dm_sequential_assisted_session";

export const ASSISTED_STATES = Object.freeze({
  IDLE: "Idle",
  AWAITING_TAB: "Awaiting search tab attachment",
  AWAITING_USER_SEARCH: "Awaiting search / page inspection",
  TARGET_FOUND: "Target website found",
  KEYWORD_COMPLETED: "Keyword completed",
  PAUSED: "Paused",
  CAPTCHA_PAUSED: "Search Blocked (CAPTCHA Paused)",
  RECOVERY_REQUIRED: "Recovery required",
  COMPLETED: "Completed",
  STOPPED: "Stopped",
});

export const EXECUTION_STATES = Object.freeze({
  READY: "Ready",
  STARTING: "Starting",
  SEARCHING: "Searching",
  WAITING_FOR_RESULTS: "Waiting for results",
  EXTRACTING_RANKINGS: "Extracting rankings",
  UPDATING_SPREADSHEET: "Updating spreadsheet",
  ADVANCING_KEYWORD: "Advancing keyword",
  PAUSED: "Paused",
  BLOCKED: "Blocked",
  COMPLETED: "Completed",
  STOPPED: "Stopped",
  FAILED: "Failed",
});

export const DIAGNOSTIC_STAGES = Object.freeze({
  SHEET_LOAD_FAILED: "SHEET_LOAD_FAILED",
  PROVIDER_NOT_CONFIGURED: "PROVIDER_NOT_CONFIGURED",
  PROVIDER_AUTHORIZATION_FAILED: "PROVIDER_AUTHORIZATION_FAILED",
  TAB_NAVIGATION_FAILED: "TAB_NAVIGATION_FAILED",
  CONTENT_SCRIPT_UNAVAILABLE: "CONTENT_SCRIPT_UNAVAILABLE",
  LOCATION_MISMATCH: "LOCATION_MISMATCH",
  SEARCH_RESTRICTED: "SEARCH_RESTRICTED",
  PAGINATION_FAILED: "PAGINATION_FAILED",
  PARSING_FAILED: "PARSING_FAILED",
  SHEET_UPDATE_FAILED: "SHEET_UPDATE_FAILED",
  SESSION_RECOVERY_REQUIRED: "SESSION_RECOVERY_REQUIRED",
});

export const RESTRICTION_STATES = Object.freeze({
  NOT_CHECKED: "Not checked",
  NORMAL: "Normal",
  VERIFICATION_REQUIRED: "Verification required",
  SEARCH_RESTRICTED: "Search restricted",
  AMBIGUOUS: "Ambiguous",
  PAUSED: "Paused",
});

function normalizeSearchQueryText(q) {
  return String(q || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

const SUPPORTED_GOOGLE_HOST_REGEX = /^(?:www\.)?google\.(?:com|com\.au|co\.uk|ca|co\.in|co\.nz)$/i;

function isSupportedGoogleHost(hostname) {
  return SUPPORTED_GOOGLE_HOST_REGEX.test(String(hostname || "").trim());
}

function isLocalMockOrigin(urlOrHost) {
  return /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(String(urlOrHost || "").trim());
}

export function validateSearchProviderAuthorization(auth) {
  const unavailableMsg =
    "Unattended search is unavailable: no supported authorized search provider is configured. Live automated Google scraping is disabled; configure a supported search source or use manual inspection.";
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
    return {
      authorized: false,
      diagnosticStage: DIAGNOSTIC_STAGES.PROVIDER_NOT_CONFIGURED,
      reason: unavailableMsg,
    };
  }
  const provider = String(auth.provider || "").trim();
  if (provider === "local_mock_search_provider") {
    const baseUrl = String(auth.searchBaseUrl || "").trim();
    if (!isLocalMockOrigin(baseUrl)) {
      return {
        authorized: false,
        diagnosticStage: DIAGNOSTIC_STAGES.PROVIDER_AUTHORIZATION_FAILED,
        reason: "Local mock search provider requires a localhost/127.0.0.1 searchBaseUrl and never unlocks live Google navigation.",
      };
    }
    return {
      authorized: true,
      isMockProvider: true,
      requiresLiveProbe: true,
      provider,
      credentialType: "local_test_harness",
      searchBaseUrl: baseUrl.replace(/\/+$/, ""),
    };
  }
  return {
    authorized: false,
    diagnosticStage: provider
      ? DIAGNOSTIC_STAGES.PROVIDER_AUTHORIZATION_FAILED
      : DIAGNOSTIC_STAGES.PROVIDER_NOT_CONFIGURED,
    reason: unavailableMsg,
  };
}

export async function verifySearchProviderAccess(auth, { fetchImpl = globalThis.fetch } = {}) {
  const pre = validateSearchProviderAuthorization(auth);
  if (!pre.authorized) return pre;

  if (typeof fetchImpl !== "function") {
    return {
      authorized: false,
      diagnosticStage: DIAGNOSTIC_STAGES.PROVIDER_AUTHORIZATION_FAILED,
      reason: "Unattended search is unavailable: HTTP verification client is unavailable.",
    };
  }

  try {
    if (pre.provider === "local_mock_search_provider") {
      const resp = await fetchImpl(`${pre.searchBaseUrl}/auth-status`);
      if (!resp?.ok) {
        return {
          authorized: false,
          diagnosticStage: DIAGNOSTIC_STAGES.PROVIDER_AUTHORIZATION_FAILED,
          reason: `Local mock search provider authorization check failed (HTTP ${resp?.status || "error"}).`,
        };
      }
      const data = await resp.json().catch(() => null);
      if (data?.authorized !== true) {
        return {
          authorized: false,
          diagnosticStage: DIAGNOSTIC_STAGES.PROVIDER_AUTHORIZATION_FAILED,
          reason: "Local mock search provider did not confirm authorization.",
        };
      }
      return { ...pre, verified: true };
    }
  } catch (err) {
    return {
      authorized: false,
      diagnosticStage: DIAGNOSTIC_STAGES.PROVIDER_AUTHORIZATION_FAILED,
      reason: `Search-provider authorization verification failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return {
    authorized: false,
    diagnosticStage: DIAGNOSTIC_STAGES.PROVIDER_NOT_CONFIGURED,
    reason: "Unsupported search provider.",
  };
}

export function createSearchProviderAdapter({ provider, searchBaseUrl = null, googleDomain = "google.com" } = {}) {
  const isMock = provider === "local_mock_search_provider" && isLocalMockOrigin(searchBaseUrl);
  const cleanMockBase = isMock ? String(searchBaseUrl).replace(/\/+$/, "") : null;
  const cleanDomain = String(googleDomain || "google.com").replace(/^www\./, "");
  return {
    provider: provider || null,
    isMock,
    searchBaseUrl: cleanMockBase,
    buildSearchUrl(keyword) {
      if (isMock && cleanMockBase) {
        return `${cleanMockBase}/search?q=${encodeURIComponent(keyword)}`;
      }
      return `https://www.${cleanDomain}/search?q=${encodeURIComponent(keyword)}`;
    },
    isAllowedNavigationUrl(rawUrl) {
      if (!rawUrl) return false;
      if (isMock && cleanMockBase) {
        // Mock authorization NEVER unlocks live Google navigation
        return String(rawUrl).toLowerCase().startsWith(cleanMockBase.toLowerCase());
      }
      return classifyGoogleTabUrl(rawUrl).eligible;
    },
  };
}

function classifyGoogleTabUrl(rawUrl, { authorizedSearchBaseUrl = null } = {}) {
  if (!rawUrl) return { eligible: false, kind: "none" };
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { eligible: false, kind: "unsupported_protocol" };
    }
    const matchesMockOrigin =
      Boolean(authorizedSearchBaseUrl) && rawUrl.toLowerCase().startsWith(authorizedSearchBaseUrl.toLowerCase());
    if (!isSupportedGoogleHost(parsed.hostname) && !matchesMockOrigin) {
      return { eligible: false, kind: "unrelated" };
    }
    const path = parsed.pathname.toLowerCase();
    if (path.startsWith("/search")) {
      return { eligible: true, kind: "search", parsed };
    }
    if (path === "/" || path === "/webhp" || path === "/webhp/") {
      return { eligible: true, kind: "homepage", parsed };
    }
    if (path.startsWith("/sorry")) {
      return { eligible: true, kind: "sorry", parsed };
    }
    return { eligible: false, kind: "other_google_service" };
  } catch {
    return { eligible: false, kind: "invalid_url" };
  }
}

function extractStartOffsetFromUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl, "https://www.google.com");
    const raw = u.searchParams.get("start");
    if (raw === null || raw === "") return 0;
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 ? num : null;
  } catch {
    return null;
  }
}

function parseIntendedLocationText(intendedLocation) {
  const raw = String(intendedLocation || "").trim();
  if (!raw) return { expectedLocation: "Managed by GS Location Changer", targetCity: "", targetState: "", country: "" };
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  return {
    expectedLocation: raw,
    targetCity: parts[0] || "",
    targetState: parts[1] || "",
    country: parts[2] || "",
  };
}

function validateGoogleSearchPageIdentity({
  pageUrl,
  expectedGoogleDomain,
  expectedKeyword,
  expectedPageNumber,
  seenStartOffsets = [],
  expectedNextStartOffset = null,
  authorizedSearchBaseUrl = null,
}) {
  if (!pageUrl) {
    return { ok: false, error: "Missing page URL on inspected tab." };
  }
  let parsed;
  try {
    parsed = new URL(pageUrl);
  } catch {
    return { ok: false, error: `Invalid page URL '${pageUrl}'.` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Inspected tab must use http(s)://." };
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const cleanExpectedDomain = String(expectedGoogleDomain || "google.com").toLowerCase().replace(/^www\./, "");
  const matchesMockOrigin =
    Boolean(authorizedSearchBaseUrl) && pageUrl.toLowerCase().startsWith(authorizedSearchBaseUrl.toLowerCase());
  if (authorizedSearchBaseUrl && !matchesMockOrigin) {
    return {
      ok: false,
      error: `Mock search provider cannot inspect non-mock URL '${pageUrl}'.`,
    };
  }
  if (!matchesMockOrigin && host !== cleanExpectedDomain && !host.endsWith(`.${cleanExpectedDomain}`)) {
    return {
      ok: false,
      error: `Inspected tab host '${host}' does not match configured Google domain '${cleanExpectedDomain}'.`,
    };
  }
  if (parsed.pathname.includes("/sorry/")) {
    return { ok: false, blocked: true, error: "Google returned a /sorry/ CAPTCHA verification page." };
  }
  if (!parsed.pathname.startsWith("/search")) {
    return {
      ok: false,
      error: `Inspected tab is not on a Google '/search' results page ('${parsed.pathname}').`,
    };
  }
  const urlQuery = normalizeSearchQueryText(parsed.searchParams.get("q"));
  const targetQuery = normalizeSearchQueryText(expectedKeyword);
  if (!urlQuery || urlQuery !== targetQuery) {
    return {
      ok: false,
      error: `Inspected page query '${urlQuery || "(none)"}' does not match current keyword '${targetQuery}'.`,
    };
  }

  const startParamRaw = parsed.searchParams.get("start");
  const startOffset = startParamRaw !== null ? Number(startParamRaw) : 0;
  if (Number.isFinite(startOffset) && expectedPageNumber === 1 && startOffset > 0) {
    return {
      ok: false,
      error: `Skipped first search page: expected page 1 (start=0), but tab is at start=${startOffset}.`,
    };
  }
  if (Number.isFinite(startOffset) && seenStartOffsets.includes(startOffset)) {
    return {
      ok: false,
      error: `Duplicate page inspection detected (start=${startOffset} was already inspected for this keyword).`,
    };
  }
  if (Number.isFinite(startOffset) && expectedPageNumber > 1) {
    if (expectedNextStartOffset !== null && expectedNextStartOffset !== undefined && Number.isFinite(expectedNextStartOffset)) {
      if (startOffset > expectedNextStartOffset) {
        return {
          ok: false,
          error: `Skipped search page: expected Page ${expectedPageNumber} (start=${expectedNextStartOffset}), but tab is at start=${startOffset}.`,
        };
      }
      if (startOffset < expectedNextStartOffset) {
        return {
          ok: false,
          error: `Out-of-order search page: expected Page ${expectedPageNumber} (start=${expectedNextStartOffset}), but tab is at start=${startOffset}.`,
        };
      }
    } else {
      const maxSeen = seenStartOffsets.length > 0 ? Math.max(...seenStartOffsets) : 0;
      if (startOffset <= maxSeen) {
        return {
          ok: false,
          error: `Out-of-order search page: expected next page after start=${maxSeen}, but tab is at start=${startOffset}.`,
        };
      }
      if (startOffset > maxSeen + 20) {
        return {
          ok: false,
          error: `Skipped search page: tab jumped from start=${maxSeen} to start=${startOffset}.`,
        };
      }
    }
  }

  return { ok: true, startOffset: Number.isFinite(startOffset) ? startOffset : 0 };
}

export function createSequentialAssistedRunner({
  chromeApi = globalThis.chrome,
  storageClient,
  clientStorage,
  historyStorage = null,
  sheetUpdater = null,
  sheetBackupManager = null,
  searchLock = null,
  fetchImpl = globalThis.fetch?.bind(globalThis),
} = {}) {
  if (!storageClient) {
    throw new Error("storageClient is required for createSequentialAssistedRunner.");
  }

  let activeOperation = null;
  let inFlightSheetWrite = false;
  const cancelledOperationIds = new Set();

  function buildSearchDiagnostics({
    tabId = null,
    operationId = null,
    pageUrl = "",
    expectedKeyword = "",
    classification = "",
    reason = "",
    evidenceCategory = "",
    failedStage = "",
  } = {}) {
    let origin = "";
    let pathname = "";
    let detectedKeyword = "";
    try {
      if (pageUrl) {
        const u = new URL(pageUrl);
        origin = u.origin;
        pathname = u.pathname;
        detectedKeyword = u.searchParams.get("q") || "";
      }
    } catch {
      // ignore invalid URL
    }
    return {
      tabId,
      operationId,
      origin,
      pathname,
      expectedKeyword,
      detectedKeyword,
      classification,
      reason,
      evidenceCategory,
      verifiedAt: new Date().toISOString(),
      failedStage,
    };
  }

  async function withTimeout(promise, timeoutMs, label) {
    let timerId = null;
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => {
          timerId = setTimeout(
            () => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)),
            timeoutMs
          );
        }),
      ]);
    } finally {
      if (timerId !== null) clearTimeout(timerId);
    }
  }

  function isOperationCancelled(op) {
    return !op || op.cancelled || cancelledOperationIds.has(op.operationId) || activeOperation?.operationId !== op.operationId;
  }

  async function assertOperationStillValid(op, expectedSessionId = null) {
    if (isOperationCancelled(op)) {
      throw Object.assign(new Error(`Operation '${op?.type || "unknown"}' was cancelled or superseded.`), {
        isCancelledOp: true,
      });
    }
    const latest = await loadSession();
    if (expectedSessionId && (!latest || latest.sessionId !== expectedSessionId || latest.status === ASSISTED_STATES.STOPPED)) {
      throw Object.assign(new Error("Session was stopped or replaced while operation was in progress."), {
        isCancelledOp: true,
      });
    }
    return latest;
  }

  async function withActionLock(operationType, fn, { timeoutMs = 25000, sessionId = null } = {}) {
    if (activeOperation) {
      const elapsed = Date.now() - activeOperation.startedAt;
      if (elapsed > (activeOperation.timeoutMs || 25000)) {
        activeOperation.cancelled = true;
        cancelledOperationIds.add(activeOperation.operationId);
        activeOperation = null;
      } else {
        return {
          ok: false,
          busy: true,
          activeOperation: {
            operationId: activeOperation.operationId,
            type: activeOperation.type,
            startedAt: activeOperation.startedAt,
          },
          error: `Assisted operation '${activeOperation.type}' is already in progress. Wait for it to finish or click Stop to cancel safely.`,
        };
      }
    }
    const op = {
      operationId: `op_${operationType}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      sessionId,
      type: operationType,
      startedAt: Date.now(),
      timeoutMs,
      cancelled: false,
    };
    activeOperation = op;
    try {
      return await fn(op);
    } catch (err) {
      if (err?.isCancelledOp) {
        return { ok: false, cancelled: true, error: err.message };
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (activeOperation?.operationId === op.operationId) {
        activeOperation = null;
      }
    }
  }

  async function loadSession() {
    const res = await withTimeout(storageClient.get(ASSISTED_STORAGE_KEY), 8000, "Storage read");
    return res?.[ASSISTED_STORAGE_KEY] || null;
  }

  async function saveSession(session) {
    const payload = {
      ...session,
      activeOperation: activeOperation
        ? { operationId: activeOperation.operationId, type: activeOperation.type, startedAt: activeOperation.startedAt }
        : null,
    };
    const res = await withTimeout(storageClient.set({ [ASSISTED_STORAGE_KEY]: payload }), 8000, "Storage write");
    if (res && res.ok === false) {
      return { ok: false, error: res.error || "Failed saving assisted session." };
    }
    return { ok: true, session: payload };
  }

  async function readSerpPageFromTab(tabId) {
    if (typeof chromeApi?.tabs?.sendMessage === "function") {
      try {
        const resp = await withTimeout(
          chromeApi.tabs.sendMessage(tabId, { type: "DM_READ_SERP_PAGE" }),
          8000,
          "Content script SERP read"
        );
        if (!resp || resp.ok === false) {
          throw Object.assign(new Error(resp?.error || "Content script failed reading search page."), {
            diagnosticStage: DIAGNOSTIC_STAGES.CONTENT_SCRIPT_UNAVAILABLE,
          });
        }
        if (resp.readyState === "loading") {
          throw Object.assign(new Error("Search page document is still loading."), {
            diagnosticStage: DIAGNOSTIC_STAGES.TAB_NAVIGATION_FAILED,
          });
        }
        return {
          html: resp.html || "",
          pageUrl: resp.pageUrl || "",
          readyState: resp.readyState || "complete",
          renderedResults: Array.isArray(resp.renderedResults) ? resp.renderedResults : null,
          nextPageUrl: resp.nextPageUrl || null,
          navigationStartMs: resp.navigationStartMs ?? null,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/receiving end does not exist|could not establish connection/i.test(msg)) {
          throw Object.assign(
            new Error(`Content script is unavailable on Tab #${tabId}. Refresh the search tab and click Resume.`),
            { diagnosticStage: DIAGNOSTIC_STAGES.CONTENT_SCRIPT_UNAVAILABLE }
          );
        }
        throw err;
      }
    }

    // Legacy test mock fallback only when chrome.tabs.sendMessage is absent
    if (typeof chromeApi?.debugger?.sendCommand === "function") {
      const evalRes = await withTimeout(
        chromeApi.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
          expression: `({ html: document.documentElement ? document.documentElement.outerHTML : "", pageUrl: window.location.href })`,
          returnByValue: true,
        }),
        8000,
        "SERP DOM evaluation"
      );
      return {
        html: evalRes?.result?.value?.html || "",
        pageUrl: evalRes?.result?.value?.pageUrl || "",
        navigationStartMs: evalRes?.result?.value?.navigationStartMs ?? null,
      };
    }

    throw new Error("chrome.tabs.sendMessage is unavailable to read the Google Search tab.");
  }

  async function getStatus() {
    const session = await loadSession();
    if (!session) return { ok: true, session: null, activeOperation: activeOperation ? { ...activeOperation } : null };

    let mutated = false;
    if (!activeOperation && session.activeOperation) {
      session.activeOperation = null;
      session.processingPageKey = null;
      if (
        session.status === ASSISTED_STATES.AWAITING_USER_SEARCH ||
        session.status === ASSISTED_STATES.AWAITING_TAB
      ) {
        session.status = ASSISTED_STATES.PAUSED;
        session.executionState = EXECUTION_STATES.PAUSED;
        session.failedStage = DIAGNOSTIC_STAGES.SESSION_RECOVERY_REQUIRED;
        session.lastError = "Previous operation was interrupted by extension reload/restart. Click Resume or Stop.";
      }
      mutated = true;
    }

    if (session.tabId !== null && session.tabId !== undefined && chromeApi?.tabs?.get) {
      try {
        const tab = await withTimeout(chromeApi.tabs.get(session.tabId), 4000, "Tab lookup");
        session.tabUrl = tab?.url || session.tabUrl;
      } catch {
        session.tabId = null;
        if (session.status === ASSISTED_STATES.AWAITING_USER_SEARCH) {
          session.status = ASSISTED_STATES.PAUSED;
          session.lastError = "Tracked search tab was closed. Select an eligible Google Search tab and click Resume.";
          mutated = true;
        }
      }
    }
    if (mutated) {
      await saveSession(session).catch(() => {});
    }
    return { ok: true, session, activeOperation: activeOperation ? { ...activeOperation } : null };
  }

  function releaseSearchLock() {
    if (searchLock && searchLock.owner === "assisted") {
      searchLock.owner = null;
    }
  }

  async function listEligibleSearchTabs() {
    if (!chromeApi?.tabs?.query) {
      return { ok: true, tabs: [] };
    }
    const allTabs = await chromeApi.tabs.query({});
    const eligible = (allTabs || [])
      .map((t) => ({ tab: t, info: classifyGoogleTabUrl(t.url || "") }))
      .filter((entry) => entry.info.eligible)
      .sort((a, b) => {
        const aScore = (a.tab.active ? 4 : 0) + (a.info.kind === "search" ? 2 : 0);
        const bScore = (b.tab.active ? 4 : 0) + (b.info.kind === "search" ? 2 : 0);
        if (bScore !== aScore) return bScore - aScore;
        return (b.tab.id || 0) - (a.tab.id || 0);
      })
      .map(({ tab: t, info }) => ({
        id: t.id,
        title: t.title || t.url,
        url: t.url,
        active: Boolean(t.active),
        kind: info.kind,
      }));
    return { ok: true, tabs: eligible };
  }

  async function attachSearchTab({ tabId } = {}) {
    return withActionLock("attachSearchTab", async (op) => {
      const session = await loadSession();
      if (!session) {
        return { ok: false, error: "Start an assisted session before selecting a search tab." };
      }
      op.sessionId = session.sessionId;
      const numericTabId = Number(tabId);
      if (!Number.isInteger(numericTabId)) {
        return { ok: false, error: "Valid numeric tabId is required." };
      }
      let tab;
      try {
        tab = await withTimeout(chromeApi.tabs.get(numericTabId), 5000, "Tab lookup");
      } catch {
        return { ok: false, error: `Selected tab #${numericTabId} no longer exists.` };
      }
      await assertOperationStillValid(op, session.sessionId);
      const tabInfo = classifyGoogleTabUrl(tab?.url || "");
      if (!tabInfo.eligible) {
        return { ok: false, error: "Selected tab is not a supported Google homepage or Google Search page." };
      }

      session.tabId = numericTabId;
      session.tabUrl = tab.url;
      session.locationMode = "external_gs_location_changer";
      session.browserGpsStatus = "External (GS Location Changer)";
      session.locationStatusLabel = `Expected: ${session.expectedLocation} · Location managed by GS Location Changer`;
      if (session.restrictionStatus !== RESTRICTION_STATES.SEARCH_RESTRICTED) {
        session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
      }
      session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
      session.executionState = EXECUTION_STATES.READY;
      session.lastError = null;
      session.manualInstruction = `Selected Tab #${numericTabId} for '${session.queue[session.currentIndex]?.keyword || ""}'.`;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    }, { timeoutMs: 15000 });
  }

  async function startSession({
    clientId = null,
    locationId = null,
    targetDomain = null,
    intendedLocation = "",
    searchProviderAuth = null,
    unattended = false,
    autoStart = false,
    autoApproveSandboxUpdates = false,
    sandboxConfirmation = null,
    directSheetConfig = null,
    tabId = null,
    keywords = [],
    searchDepth = 50,
    reportingDate = null,
    autoUpdateSheet = false,
    sheetMode = "dry-run",
  } = {}) {
    const startRes = await withActionLock("startSession", async () => {
      if (searchLock && searchLock.owner) {
        return { ok: false, error: `Cannot start assisted workflow while '${searchLock.owner}' is active.` };
      }
      const existing = await loadSession();
      if (
        existing &&
        (existing.status === ASSISTED_STATES.AWAITING_USER_SEARCH ||
          existing.status === ASSISTED_STATES.AWAITING_TAB ||
          existing.status === ASSISTED_STATES.TARGET_FOUND)
      ) {
        return { ok: false, error: "An assisted sequential ranking session is already active. Pause or stop it first." };
      }

      const isDirectMode = !clientId || clientId === "__direct_session__";
      let client = null;
      let location = null;

      if (!isDirectMode) {
        client = clientStorage ? await clientStorage.getClient(clientId) : null;
        if (!client) {
          return { ok: false, error: "Valid clientId is required to start sequential assisted workflow." };
        }
        const clientLocs = clientStorage ? await clientStorage.listLocationsByClient(clientId) : [];
        location = locationId
          ? clientLocs.find((l) => l.locationId === locationId) || null
          : clientLocs.length === 1
            ? clientLocs[0]
            : null;
        if (!location) {
          return { ok: false, error: "Explicit target location is required for sequential assisted workflow." };
        }
      }

      const rawDomain = isDirectMode ? targetDomain : client.websiteDomain;
      const cleanDomain = normalizeDomain(rawDomain);
      if (!cleanDomain) {
        return { ok: false, error: "Please enter a valid target website domain (e.g. tsrcomsupply.com)." };
      }

      const activeSheetConfig = isDirectMode ? (directSheetConfig || {}) : (client?.sheetConfig || {});

      const queue = (Array.isArray(keywords) ? keywords : [])
        .map((k, idx) => {
          const kwText = typeof k === "string" ? k.trim() : String(k?.keyword || "").trim();
          if (!kwText) return null;
          return {
            taskId: `ast_${idx + 1}_${k?.keywordId || idx}`,
            keywordId: k?.keywordId || null,
            keyword: kwText,
            keywordGroup: k?.keywordGroup || "Default",
            rowNumber: k?.rowNumber ?? k?.rowPosition ?? null,
            rowPosition: k?.rowPosition ?? k?.rowNumber ?? null,
            spreadsheetId: k?.spreadsheetId || activeSheetConfig?.spreadsheetId || null,
            worksheetId: k?.worksheetId ?? activeSheetConfig?.worksheetId ?? null,
            status: TASK_STATUSES.PENDING,
            position: null,
            rankingUrl: null,
            checkedResults: 0,
            verifiedEndOfResults: false,
            pendingPreview: null,
            sheetUpdateStatus: "Pending",
          };
        })
        .filter(Boolean);

      if (queue.length === 0) {
        return { ok: false, error: "At least one keyword is required." };
      }

      const providerAuthCheck = await verifySearchProviderAccess(searchProviderAuth, { fetchImpl });
      const authBaseUrl = providerAuthCheck.authorized ? providerAuthCheck.searchBaseUrl : null;
      if (unattended && !providerAuthCheck.authorized) {
        releaseSearchLock();
        return {
          ok: false,
          blocked: true,
          failedStage: providerAuthCheck.diagnosticStage || DIAGNOSTIC_STAGES.PROVIDER_NOT_CONFIGURED,
          diagnosticStage: providerAuthCheck.diagnosticStage || DIAGNOSTIC_STAGES.PROVIDER_NOT_CONFIGURED,
          error: providerAuthCheck.reason,
        };
      }

      let selectedTab = null;
      if (tabId !== null && tabId !== undefined && Number.isInteger(Number(tabId))) {
        try {
          const candidate = await withTimeout(chromeApi.tabs.get(Number(tabId)), 4000, "Tab lookup");
          if (classifyGoogleTabUrl(candidate?.url || "", { authorizedSearchBaseUrl: authBaseUrl }).eligible) {
            selectedTab = candidate;
          }
        } catch {
          selectedTab = null;
        }
      }
      if (!selectedTab) {
        const listed = await listEligibleSearchTabs().catch(() => ({ tabs: [] }));
        if (listed.tabs?.length > 0) {
          selectedTab = listed.tabs[0];
        }
      }

      if (searchLock) searchLock.owner = "assisted";

      const depth = Math.min(50, Math.max(10, Number(searchDepth) || 50));
      const resolvedClientId = isDirectMode ? "__direct_session__" : client.clientId;
      const sessionId = `assist_${resolvedClientId}_${Date.now()}`;
      const resolvedReportingDate = reportingDate || new Date().toISOString().slice(0, 10);
      const parsedIntended = parseIntendedLocationText(intendedLocation);
      const targetState = location ? (location.stateRegion || location.targetState || location.state || "") : parsedIntended.targetState;
      const expectedLocation = location
        ? [location.locationName || location.targetCity, targetState, location.country].filter(Boolean).join(", ")
        : parsedIntended.expectedLocation;

      const unattendedAuthorized = Boolean(providerAuthCheck.authorized);
      const authorizationNotice = unattendedAuthorized
        ? null
        : providerAuthCheck.reason;
      const sandboxAutoOk = Boolean(
        autoApproveSandboxUpdates &&
          sheetMode === "sandbox" &&
          sandboxConfirmation?.approved === true &&
          sandboxConfirmation?.spreadsheetId &&
          sandboxConfirmation.spreadsheetId === activeSheetConfig?.spreadsheetId &&
          String(sandboxConfirmation.worksheetId ?? "") === String(activeSheetConfig?.worksheetId ?? "") &&
          sandboxConfirmation.reportingDate === resolvedReportingDate &&
          (!sandboxConfirmation.keywordColumn || sandboxConfirmation.keywordColumn === activeSheetConfig?.keywordColumn) &&
          (!sandboxConfirmation.serpColumn || sandboxConfirmation.serpColumn === activeSheetConfig?.serpColumn) &&
          (!sandboxConfirmation.latestDateColumn || sandboxConfirmation.latestDateColumn === activeSheetConfig?.latestDateColumn)
      );

      const session = {
        sessionId,
        clientId: resolvedClientId,
        clientName: isDirectMode ? "Direct Session" : client.clientName,
        isDirectMode,
        unattendedRequested: Boolean(unattended),
        unattendedAuthorized,
        authorizedAutoSearch: unattendedAuthorized,
        searchProvider: unattendedAuthorized
          ? {
              provider: providerAuthCheck.provider,
              credentialType: providerAuthCheck.credentialType,
              searchBaseUrl: providerAuthCheck.searchBaseUrl || null,
            }
          : null,
        authorizationNotice,
        autoApproveSandboxUpdates: sandboxAutoOk,
        sandboxBinding: sandboxAutoOk ? { ...sandboxConfirmation } : null,
        isMockProvider: Boolean(providerAuthCheck.isMockProvider),
        executionState: unattendedAuthorized ? EXECUTION_STATES.STARTING : EXECUTION_STATES.READY,
        failedStage: null,
        processingPageKey: null,
        lastProcessedPageKey: null,
        directSheetConfig: isDirectMode ? activeSheetConfig : null,
        targetDomain: cleanDomain,
        locationId: location ? location.locationId : null,
        locationName: location ? location.locationName : (intendedLocation ? expectedLocation : "GS Location Changer"),
        expectedLocation,
        locationMode: "external_gs_location_changer",
        locationConfig: location
          ? {
              locationName: location.locationName,
              targetCity: location.targetCity || location.locationName,
              targetState,
              country: location.country || "",
              language: location.language || "",
              googleDomain: location.googleDomain || "google.com",
              latitude: Number(location.latitude),
              longitude: Number(location.longitude),
              accuracy: Number(location.accuracy) || 20,
            }
          : {
              locationName: expectedLocation,
              targetCity: parsedIntended.targetCity,
              targetState: parsedIntended.targetState,
              country: parsedIntended.country,
              language: "en-US",
              googleDomain: "google.com",
            },
        tabId: selectedTab ? selectedTab.id : null,
        tabUrl: selectedTab ? selectedTab.url : null,
        lastVerifiedAt: null,
        browserGpsStatus: "External (GS Location Changer)",
        googleLocationStatus: GOOGLE_LOCATION_STATUSES.UNVERIFIED,
        googleDisplayedLocation: null,
        googleLocationSource: null,
        restrictionStatus: RESTRICTION_STATES.NOT_CHECKED,
        searchDepth: depth,
        reportingDate: resolvedReportingDate,
        reusedDateColumnLabel: null,
        autoUpdateSheet: Boolean(autoUpdateSheet),
        sheetMode: sheetMode === "sandbox" ? "sandbox" : "dry-run",
        status: selectedTab ? ASSISTED_STATES.AWAITING_USER_SEARCH : ASSISTED_STATES.AWAITING_TAB,
        currentIndex: 0,
        currentPageNumber: 1,
        accumulatedPages: [],
        seenStartOffsets: [],
        expectedNextStartOffset: null,
        nextPageUrl: null,
        checkedResults: 0,
        currentPosition: null,
        currentRankingUrl: null,
        lastCompletedTask: null,
        locationStatusLabel: `Expected: ${expectedLocation} · External (GS Location Changer)`,
        sheetUpdateStatus: autoUpdateSheet ? "Preview will be prepared on completion" : "Disabled",
        lastError: null,
        manualInstruction: unattendedAuthorized
          ? `Authorized search (${providerAuthCheck.provider}) starting for '${queue[0].keyword}'.`
          : `Manual inspection mode active for '${queue[0].keyword}' (no unattended search provider configured).`,
        queue,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const saved = await saveSession(session);
      if (!saved.ok) {
        releaseSearchLock();
        return saved;
      }
      return { ok: true, session: saved.session };
    });

    if (!startRes?.ok || !autoStart || !startRes.session?.unattendedAuthorized) {
      return startRes;
    }

    const openRes = await openKeywordSearch({ userInitiated: false });
    if (!openRes?.ok) {
      const failed = {
        ...startRes.session,
        status: ASSISTED_STATES.STOPPED,
        executionState: EXECUTION_STATES.FAILED,
        failedStage: openRes?.failedStage || DIAGNOSTIC_STAGES.TAB_NAVIGATION_FAILED,
        lastError: openRes?.error || "Failed to initiate first keyword search.",
        updatedAt: new Date().toISOString(),
      };
      releaseSearchLock();
      await saveSession(failed).catch(() => {});
      return {
        ok: false,
        failedStage: failed.failedStage,
        diagnosticStage: failed.failedStage,
        error: failed.lastError,
        session: failed,
      };
    }
    return { ok: true, startedNavigation: true, session: openRes.session };
  }

  async function prepareSheetPreviewForTask(session, completedTask) {
    if (!session.autoUpdateSheet || !sheetUpdater) {
      return { status: session.autoUpdateSheet ? "Sheet updater unavailable" : "Disabled" };
    }
    if (completedTask.status !== TASK_STATUSES.RANKED && completedTask.status !== TASK_STATUSES.NOT_FOUND) {
      return { status: "Skipped (result not eligible for Sheet update)" };
    }
    if (!completedTask.rowPosition) {
      return { status: "Skipped (missing spreadsheet row reference)" };
    }

    const jobStub = {
      jobId: session.sessionId,
      clientId: session.clientId,
      locationId: session.locationId,
    };

    const explicitHeaderUsed = session.reusedDateColumnLabel || "";
    const prevRes = await sheetUpdater.generatePreview({
      clientId: session.clientId,
      locationId: session.locationId,
      job: jobStub,
      tasks: [completedTask],
      reportingDate: session.reportingDate,
      explicitHeaderLabel: explicitHeaderUsed,
      directSheetConfig: session.directSheetConfig || null,
    });
    if (!prevRes?.ok) {
      return { status: `Preview failed: ${prevRes?.error || "Unknown error"}` };
    }

    if (!session.reusedDateColumnLabel && prevRes.preview?.dateHeaderLabel) {
      session.reusedDateColumnLabel = prevRes.preview.dateHeaderLabel;
    }

    completedTask.pendingPreview = { ...prevRes.preview, explicitHeaderUsed };
    completedTask.preWriteSnapshotFingerprint = prevRes.snapshot?.structureFingerprint || null;

    return {
      status: `Preview ready (col ${prevRes.preview?.targetDateColumn || "H"} · ${prevRes.preview?.dateAction || "REUSE"} — awaiting explicit approval)`,
      preview: prevRes.preview,
    };
  }

  async function approveSheetUpdate({
    approved = false,
    taskId = null,
    sessionId = null,
    planFingerprint = null,
    spreadsheetId = null,
    worksheetId = null,
    reportingDate = null,
    mode = "dry-run",
  } = {}) {
    return withActionLock("approveSheetUpdate", async (op) => {
      if (inFlightSheetWrite) {
        return {
          ok: false,
          busy: true,
          error: "A previous Google Sheet write is still settling. Wait for it to complete before starting another write.",
        };
      }
      if (approved !== true) {
        return { ok: false, error: "Explicit user approval (approved: true) is required." };
      }
      if (mode === "dry-run") {
        return { ok: false, error: "Dry-Run Preview Only mode cannot execute spreadsheet writes." };
      }
      if (mode === "production") {
        return { ok: false, error: "Production spreadsheet writes remain disabled until sandbox verification is signed off." };
      }
      if (mode !== "sandbox") {
        return { ok: false, error: `Unsupported spreadsheet update mode '${mode}'.` };
      }

      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      op.sessionId = session.sessionId;
      if (!sessionId || sessionId !== session.sessionId) {
        return { ok: false, error: "Approval sessionId is missing or does not match the active assisted session." };
      }

      const targetTask = taskId
        ? session.queue.find((t) => t.taskId === taskId)
        : null;
      if (!taskId || !targetTask || !targetTask.pendingPreview) {
        return { ok: false, error: "Valid taskId with a pending spreadsheet update preview is required." };
      }
      const preview = targetTask.pendingPreview;
      if (!planFingerprint || preview.planFingerprint !== planFingerprint) {
        return { ok: false, error: "Approval planFingerprint is missing or does not match the current preview." };
      }
      if (!spreadsheetId || preview.spreadsheetId !== spreadsheetId) {
        return { ok: false, error: "Approval spreadsheetId does not match the previewed spreadsheet." };
      }
      if (String(worksheetId ?? "") !== String(preview.worksheetId ?? "")) {
        return { ok: false, error: "Approval worksheetId does not match the previewed worksheet." };
      }
      const expectedDate = preview.reportingDate || session.reportingDate;
      if (!reportingDate || reportingDate !== expectedDate) {
        return { ok: false, error: `Approval reportingDate '${reportingDate || ""}' does not match preview date '${expectedDate}'.` };
      }
      if (!sheetBackupManager || !sheetUpdater) {
        return { ok: false, error: "Backup manager or sheet updater is unavailable." };
      }

      const bkpRes = await withTimeout(
        sheetBackupManager.createAndVerifyBackup({
          clientId: session.clientId,
          spreadsheetId: preview.spreadsheetId,
          worksheetId: preview.worksheetId,
          worksheetName: preview.worksheetName,
          jobId: session.sessionId,
          approvedPlanFingerprint: preview.planFingerprint,
          preWriteSnapshotFingerprint: targetTask.preWriteSnapshotFingerprint || null,
        }),
        20000,
        "Spreadsheet backup"
      );
      if (!bkpRes?.ok) {
        return { ok: false, error: `Backup failed: ${bkpRes?.error || "Unknown error"}` };
      }

      let execRes;
      inFlightSheetWrite = true;
      try {
        execRes = await withTimeout(
          sheetUpdater.executeApprovedUpdate({
            clientId: session.clientId,
            locationId: session.locationId,
            job: { jobId: session.sessionId, clientId: session.clientId, locationId: session.locationId },
            tasks: [targetTask],
            approvedPreview: preview,
            approvalConfirmation: true,
            backupId: bkpRes.backup.backupId,
            reportingDate: expectedDate,
            explicitHeaderLabel: session.reusedDateColumnLabel || "",
            mode,
            dryRun: false,
            directSheetConfig: session.directSheetConfig || null,
          }),
          25000,
          "Spreadsheet batch update"
        );
      } finally {
        inFlightSheetWrite = false;
      }

      targetTask.sheetUpdateStatus = execRes?.ok
        ? `Updated row ${targetTask.rowPosition} in col ${preview.targetDateColumn}`
        : `Update blocked/failed: ${execRes?.error || "Unknown error"}`;
      if (execRes?.ok) {
        targetTask.pendingPreview = null;
      }
      session.sheetUpdateStatus = targetTask.sheetUpdateStatus;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ...execRes, session };
    }, { timeoutMs: 50000 });
  }

  async function inspectCurrentTabPage(payload = {}) {
    if (
      payload &&
      ((payload.htmlOverride !== undefined && payload.htmlOverride !== null) ||
        (payload.pageUrlOverride !== undefined && payload.pageUrlOverride !== null) ||
        payload.isFixtureTest === true)
    ) {
      return {
        ok: false,
        error: "Fixture/manual HTML overrides are blocked from live runtime inspection.",
      };
    }

    return withActionLock("inspectCurrentTabPage", async (op) => {
      const session = await loadSession();
      if (!session) {
        return { ok: false, error: "No active sequential assisted session." };
      }
      op.sessionId = session.sessionId;
      if (
        session.status === ASSISTED_STATES.PAUSED ||
        session.status === ASSISTED_STATES.CAPTCHA_PAUSED ||
        session.status === ASSISTED_STATES.RECOVERY_REQUIRED ||
        session.status === ASSISTED_STATES.COMPLETED ||
        session.status === ASSISTED_STATES.STOPPED
      ) {
        return { ok: false, error: `Session is '${session.status}'. Resume or resolve before inspecting.`, session };
      }

      const currentTask = session.queue[session.currentIndex];
      if (!currentTask) {
        session.status = ASSISTED_STATES.COMPLETED;
        releaseSearchLock();
        await saveSession(session);
        return { ok: true, session };
      }
      if (currentTask.status === TASK_STATUSES.RANKED || currentTask.status === TASK_STATUSES.NOT_FOUND) {
        return {
          ok: false,
          error: `Keyword '${currentTask.keyword}' is already completed (${currentTask.status}). Click 'Next Keyword' to proceed.`,
          session,
        };
      }

      if (session.tabId === null || session.tabId === undefined) {
        return {
          ok: false,
          error: "No search tab selected. Choose an open Google Search tab and click 'Attach Selected Tab' first.",
          session,
        };
      }

      // Stage: Verify tracked tab still exists
      let liveTab;
      try {
        liveTab = await withTimeout(chromeApi.tabs.get(session.tabId), 5000, "Tab lookup");
      } catch {
        await assertOperationStillValid(op, session.sessionId);
        session.status = ASSISTED_STATES.PAUSED;
        session.executionState = EXECUTION_STATES.PAUSED;
        session.failedStage = DIAGNOSTIC_STAGES.TAB_NAVIGATION_FAILED;
        session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.TAB_NAVIGATION_FAILED}] Dedicated Tab #${session.tabId} was closed. Click Resume to reopen.`;
        await saveSession(session);
        return { ok: false, failedStage: DIAGNOSTIC_STAGES.TAB_NAVIGATION_FAILED, error: session.lastError, session };
      }
      await assertOperationStillValid(op, session.sessionId);

      // Deduplicate same page processing across event handler & loop
      const candidatePageUrl = liveTab?.url || "";
      const candidatePageKey = `${session.sessionId}::${session.currentIndex}::${session.currentPageNumber}::${candidatePageUrl}`;
      if (payload?.dedupeNavigation && session.lastProcessedPageKey === candidatePageKey) {
        return { ok: true, deduplicated: true, session };
      }

      session.executionState = EXECUTION_STATES.EXTRACTING_RANKINGS;

      // Stage: Read existing permitted search page DOM via content script (no Chrome debugger)
      let pageHtml = "";
      let pageUrl = candidatePageUrl;
      let renderedResults = null;
      let renderedNextPageUrl = null;
      try {
        const readRes = await readSerpPageFromTab(session.tabId);
        await assertOperationStillValid(op, session.sessionId);
        pageHtml = readRes.html || "";
        pageUrl = readRes.pageUrl || pageUrl;
        renderedResults = Array.isArray(readRes.renderedResults) ? readRes.renderedResults : null;
        renderedNextPageUrl = readRes.nextPageUrl || null;
      } catch (err) {
        if (err?.isCancelledOp) throw err;
        await assertOperationStillValid(op, session.sessionId);
        const stage = err?.diagnosticStage || DIAGNOSTIC_STAGES.CONTENT_SCRIPT_UNAVAILABLE;
        session.status = ASSISTED_STATES.PAUSED;
        session.executionState = EXECUTION_STATES.PAUSED;
        session.failedStage = stage;
        session.lastError = `[Stage: ${stage}] ${err instanceof Error ? err.message : String(err)}`;
        await saveSession(session);
        return { ok: false, failedStage: stage, error: session.lastError, session };
      }

      // Stage: Verify Google search URL, domain, query identity, and pagination sequence
      const pageIdCheck = validateGoogleSearchPageIdentity({
        pageUrl,
        expectedGoogleDomain: session.locationConfig.googleDomain,
        expectedKeyword: currentTask.keyword,
        expectedPageNumber: session.currentPageNumber,
        seenStartOffsets: session.seenStartOffsets || [],
        expectedNextStartOffset: session.expectedNextStartOffset ?? null,
        authorizedSearchBaseUrl: session.searchProvider?.searchBaseUrl || null,
      });
      if (!pageIdCheck.ok) {
        session.lastDiagnostics = buildSearchDiagnostics({
          tabId: session.tabId,
          operationId: op.operationId,
          pageUrl,
          expectedKeyword: currentTask.keyword,
          classification: pageIdCheck.blocked ? SEARCH_PAGE_CLASSIFICATIONS.CONFIRMED_CAPTCHA : SEARCH_PAGE_CLASSIFICATIONS.UNEXPECTED_PAGE,
          reason: pageIdCheck.error,
          evidenceCategory: "url_identity",
          failedStage: "page_identity",
        });
        if (pageIdCheck.blocked) {
          session.status = ASSISTED_STATES.CAPTCHA_PAUSED;
          session.executionState = EXECUTION_STATES.BLOCKED;
          session.failedStage = DIAGNOSTIC_STAGES.SEARCH_RESTRICTED;
          session.restrictionStatus = RESTRICTION_STATES.SEARCH_RESTRICTED;
          session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.SEARCH_RESTRICTED}] ${pageIdCheck.error}`;
          await saveSession(session);
          return { ok: false, failedStage: DIAGNOSTIC_STAGES.SEARCH_RESTRICTED, diagnostics: session.lastDiagnostics, captchaPaused: true, error: session.lastError, session };
        }
        session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
        session.failedStage = DIAGNOSTIC_STAGES.PAGINATION_FAILED;
        session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.PAGINATION_FAILED}] ${pageIdCheck.error}`;
        await saveSession(session);
        return { ok: false, failedStage: DIAGNOSTIC_STAGES.PAGINATION_FAILED, diagnostics: session.lastDiagnostics, error: session.lastError, session };
      }

      const htmlParsed = parseGoogleSerpHtml({ html: pageHtml, pageUrl });
      const parsed =
        !htmlParsed.blocked && renderedResults !== null
          ? {
              ...htmlParsed,
              ok: true,
              parsingError: null,
              results: renderedResults,
              nextPageUrl: renderedNextPageUrl || htmlParsed.nextPageUrl || null,
              extractionSource: "rendered_dom",
            }
          : htmlParsed;
      if (parsed.blocked) {
        const cls = parsed.classification || SEARCH_PAGE_CLASSIFICATIONS.CONFIRMED_CAPTCHA;
        const isConfirmedRestriction =
          cls === SEARCH_PAGE_CLASSIFICATIONS.CONFIRMED_CAPTCHA ||
          cls === SEARCH_PAGE_CLASSIFICATIONS.CONFIRMED_RESTRICTION;
        session.restrictionStatus = isConfirmedRestriction
          ? RESTRICTION_STATES.SEARCH_RESTRICTED
          : cls === SEARCH_PAGE_CLASSIFICATIONS.AMBIGUOUS
            ? RESTRICTION_STATES.AMBIGUOUS
            : RESTRICTION_STATES.VERIFICATION_REQUIRED;
        session.status = isConfirmedRestriction ? ASSISTED_STATES.CAPTCHA_PAUSED : ASSISTED_STATES.PAUSED;
        session.executionState = isConfirmedRestriction ? EXECUTION_STATES.BLOCKED : EXECUTION_STATES.PAUSED;
        session.failedStage = DIAGNOSTIC_STAGES.SEARCH_RESTRICTED;
        session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.SEARCH_RESTRICTED}] [${cls}] ${parsed.blockReason || "CAPTCHA or access restriction detected."}`;
        session.lastDiagnostics = buildSearchDiagnostics({
          tabId: session.tabId,
          operationId: op.operationId,
          pageUrl,
          expectedKeyword: currentTask.keyword,
          classification: cls,
          reason: parsed.blockReason,
          evidenceCategory: parsed.evidenceCategory || "dom_classification",
          failedStage: DIAGNOSTIC_STAGES.SEARCH_RESTRICTED,
        });
        session.manualInstruction = isConfirmedRestriction
          ? "Search provider displayed a CAPTCHA or traffic warning. No automatic retry will run. Preserve completed results; resolve access manually before resuming."
          : "Search page could not be verified as normal results. Check the tab and resolve any prompt/interstitial before resuming.";
        await saveSession(session);
        return {
          ok: false,
          failedStage: DIAGNOSTIC_STAGES.SEARCH_RESTRICTED,
          classification: cls,
          diagnostics: session.lastDiagnostics,
          captchaPaused: isConfirmedRestriction,
          error: session.lastError,
          session,
        };
      }

      // Stage: Inspect Google displayed location footer (passive check; pause on conflict)
      const googleFooter = inspectGoogleSearchHtml({
        html: pageHtml,
        pageUrl,
        targetCity: session.locationConfig.targetCity || (session.isDirectMode ? "" : session.locationConfig.locationName),
        targetState: session.locationConfig.targetState || "",
        targetCountry: session.locationConfig.country,
      });
      const hasExpectedLocation = Boolean(session.locationConfig?.targetCity || session.locationConfig?.country);
      session.googleDisplayedLocation = googleFooter.detectedLocation || "Unavailable on page";
      session.googleLocationSource = googleFooter.locationSource || "External (GS Location Changer)";
      const effectiveGoogleStatus = session.isDirectMode
        ? (hasExpectedLocation && googleFooter.status === GOOGLE_LOCATION_STATUSES.MISMATCH
            ? GOOGLE_LOCATION_STATUSES.MISMATCH
            : googleFooter.detectedLocation
              ? "External (GS Location Changer)"
              : GOOGLE_LOCATION_STATUSES.UNAVAILABLE)
        : googleFooter.status;
      session.googleLocationStatus = effectiveGoogleStatus;
      session.lastVerifiedAt = new Date().toISOString();

      if ((!session.isDirectMode || hasExpectedLocation) && googleFooter.status === GOOGLE_LOCATION_STATUSES.MISMATCH) {
        session.status = ASSISTED_STATES.PAUSED;
        session.executionState = EXECUTION_STATES.PAUSED;
        session.failedStage = DIAGNOSTIC_STAGES.LOCATION_MISMATCH;
        session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
        session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.LOCATION_MISMATCH}] ${googleFooter.error || `Displayed Google location '${googleFooter.detectedLocation}' conflicts with intended location '${session.expectedLocation}'. Update GS Location Changer and reload the search page.`}`;
        session.locationStatusLabel = `Conflict: ${googleFooter.detectedLocation} vs ${session.expectedLocation}`;
        session.lastDiagnostics = buildSearchDiagnostics({
          tabId: session.tabId,
          operationId: op.operationId,
          pageUrl,
          expectedKeyword: currentTask.keyword,
          classification: googleFooter.status,
          reason: session.lastError,
          evidenceCategory: "google_footer",
          failedStage: DIAGNOSTIC_STAGES.LOCATION_MISMATCH,
        });
        await saveSession(session);
        return { ok: false, failedStage: DIAGNOSTIC_STAGES.LOCATION_MISMATCH, locationConflict: true, diagnostics: session.lastDiagnostics, error: session.lastError, session };
      }

      if (!parsed.ok || parsed.parsingError) {
        session.status = ASSISTED_STATES.PAUSED;
        session.executionState = EXECUTION_STATES.PAUSED;
        session.failedStage = DIAGNOSTIC_STAGES.PARSING_FAILED;
        session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.PARSING_FAILED}] ${parsed.parsingError || "Failed parsing search results."}`;
        session.manualInstruction = "Search page parsing failed. Reload the search tab and click Resume.";
        await saveSession(session);
        return { ok: false, failedStage: DIAGNOSTIC_STAGES.PARSING_FAILED, error: session.lastError, session };
      }

      if (parsed.results.length === 0 && !parsed.confirmedEmpty) {
        session.status = ASSISTED_STATES.PAUSED;
        session.executionState = EXECUTION_STATES.PAUSED;
        session.failedStage = DIAGNOSTIC_STAGES.PARSING_FAILED;
        session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.PARSING_FAILED}] Extracted 0 organic results from search page (not a confirmed empty SERP). Ensure results finished loading before advancing.`;
        session.manualInstruction = "0 organic results were extracted on this page. Ensure results loaded completely, then click Resume.";
        await saveSession(session);
        return { ok: false, failedStage: DIAGNOSTIC_STAGES.PARSING_FAILED, zeroResults: true, error: session.lastError, session };
      }

      session.lastProcessedPageKey = candidatePageKey;

      session.restrictionStatus = RESTRICTION_STATES.NORMAL;
      session.lastDiagnostics = null;
      session.locationStatusLabel = googleFooter.detectedLocation
        ? `Expected: ${session.expectedLocation} | Google: ${googleFooter.detectedLocation} (${googleFooter.locationSource || "footer"})`
        : `Expected: ${session.expectedLocation} | Google footer unavailable (GS Location Changer)`;

      session.seenStartOffsets = [...(session.seenStartOffsets || []), pageIdCheck.startOffset];
      session.nextPageUrl = parsed.nextPageUrl || null;
      session.expectedNextStartOffset = parsed.nextPageUrl ? extractStartOffsetFromUrl(parsed.nextPageUrl) : null;
      const pageEntry = { ...parsed, pageNumber: session.currentPageNumber, pageUrl };
      session.accumulatedPages.push(pageEntry);

      const calc = calculateOrganicRanking({
        pages: session.accumulatedPages,
        targetDomain: session.targetDomain,
        requestedDepth: session.searchDepth,
      });

      session.checkedResults = calc.checkedResults;

      if (calc.status === RANKING_STATUSES.RANKED || calc.status === RANKING_STATUSES.NOT_FOUND) {
        const isRanked = calc.status === RANKING_STATUSES.RANKED;
        const locationEvidence = {
          mode: "external_gs_location_changer",
          expectedLocation: session.expectedLocation,
          googleDisplayedLocation: session.googleDisplayedLocation,
          googleLocationSource: session.googleLocationSource,
          googleLocationSourceType: googleFooter.locationSourceType || "unknown",
          googleLocationStatus: effectiveGoogleStatus,
        };

        currentTask.status = isRanked ? TASK_STATUSES.RANKED : TASK_STATUSES.NOT_FOUND;
        currentTask.position = isRanked ? calc.position : null;
        currentTask.rankingUrl = isRanked ? calc.rankingUrl : null;
        currentTask.checkedResults = calc.checkedResults;
        currentTask.actualVerifiedDepth = calc.checkedResults;
        currentTask.verifiedEndOfResults = Boolean(calc.verifiedEndOfResults);
        currentTask.sourceMode = "assisted_external_location";
        currentTask.locationMode = "external_gs_location_changer";
        currentTask.locationEvidence = locationEvidence;
        currentTask.browserGpsStatus = "External (GS Location Changer)";
        currentTask.googleLocationStatus = effectiveGoogleStatus;
        currentTask.googleLocationSource = googleFooter.locationSource || "External (GS Location Changer)";
        currentTask.googleLocationSourceType = googleFooter.locationSourceType || "unknown";
        currentTask.googleDetectedLocation = session.googleDisplayedLocation;
        currentTask.isMockResult = Boolean(session.isMockProvider);
        currentTask.isLiveVerified = !session.isMockProvider;
        currentTask.clientId = session.clientId;
        currentTask.locationId = session.locationId;
        currentTask.jobId = session.sessionId;
        currentTask.targetDomain = session.targetDomain;
        currentTask.checkedAt = new Date().toISOString();

        const resultRec = createCanonicalRankingResult({
          ...currentTask,
          resultId: `${session.sessionId}::${currentTask.taskId}`,
        });

        if (clientStorage?.saveResultsBatch) {
          const sr = await withTimeout(
            clientStorage.saveResultsBatch([{ ...resultRec, recordKey: resultRec.resultId }]),
            8000,
            "Client results save"
          );
          await assertOperationStillValid(op, session.sessionId);
          if (!sr?.ok) {
            session.status = ASSISTED_STATES.RECOVERY_REQUIRED;
            session.lastError = `[Stage: persist_results] ${sr?.error || "Failed saving keyword result to clientStorage."}`;
            await saveSession(session);
            return { ok: false, failedStage: "persist_results", persistenceFailed: true, error: session.lastError, session };
          }
        }
        if (historyStorage?.saveRankingHistoryBatch) {
          const hr = await withTimeout(
            historyStorage.saveRankingHistoryBatch([resultRec]),
            8000,
            "History results save"
          );
          await assertOperationStillValid(op, session.sessionId);
          if (!hr?.ok) {
            session.status = ASSISTED_STATES.RECOVERY_REQUIRED;
            session.lastError = `[Stage: persist_history] ${hr?.error || "Failed saving keyword result to historyStorage."}`;
            await saveSession(session);
            return { ok: false, failedStage: "persist_history", persistenceFailed: true, error: session.lastError, session };
          }
        }

        session.executionState = EXECUTION_STATES.UPDATING_SPREADSHEET;
        const sheetRes = await prepareSheetPreviewForTask(session, currentTask);
        await assertOperationStillValid(op, session.sessionId);
        currentTask.sheetUpdateStatus = sheetRes.status;
        session.sheetUpdateStatus = sheetRes.status;

        if (
          payload?.autoExecuteSandbox === true &&
          session.autoApproveSandboxUpdates === true &&
          session.sheetMode === "sandbox" &&
          currentTask.pendingPreview &&
          sheetBackupManager &&
          sheetUpdater
        ) {
          const preview = currentTask.pendingPreview;
          const bkpRes = await withTimeout(
            sheetBackupManager.createAndVerifyBackup({
              clientId: session.clientId,
              spreadsheetId: preview.spreadsheetId,
              worksheetId: preview.worksheetId,
              worksheetName: preview.worksheetName,
              jobId: session.sessionId,
              approvedPlanFingerprint: preview.planFingerprint,
              preWriteSnapshotFingerprint: currentTask.preWriteSnapshotFingerprint || null,
            }),
            20000,
            "Spreadsheet backup"
          );
          if (!bkpRes?.ok) {
            currentTask.sheetUpdateStatus = `Sandbox backup failed: ${bkpRes?.error || "Unknown error"}`;
            session.sheetUpdateStatus = currentTask.sheetUpdateStatus;
            session.status = ASSISTED_STATES.PAUSED;
            session.executionState = EXECUTION_STATES.PAUSED;
            session.failedStage = DIAGNOSTIC_STAGES.SHEET_UPDATE_FAILED;
            session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.SHEET_UPDATE_FAILED}] ${currentTask.sheetUpdateStatus}`;
            session.updatedAt = new Date().toISOString();
            await saveSession(session);
            return {
              ok: false,
              failedStage: DIAGNOSTIC_STAGES.SHEET_UPDATE_FAILED,
              error: session.lastError,
              session,
            };
          } else {
            inFlightSheetWrite = true;
            let execRes;
            try {
              execRes = await withTimeout(
                sheetUpdater.executeApprovedUpdate({
                  clientId: session.clientId,
                  locationId: session.locationId,
                  job: { jobId: session.sessionId, clientId: session.clientId, locationId: session.locationId },
                  tasks: [currentTask],
                  approvedPreview: preview,
                  approvalConfirmation: true,
                  backupId: bkpRes.backup.backupId,
                  reportingDate: session.reportingDate,
                  explicitHeaderLabel: preview.explicitHeaderUsed ?? "",
                  mode: "sandbox",
                  dryRun: false,
                  directSheetConfig: session.directSheetConfig || null,
                }),
                25000,
                "Spreadsheet batch update"
              );
              currentTask.sheetUpdateStatus = execRes?.ok
                ? `Updated row ${currentTask.rowPosition} in col ${preview.targetDateColumn} (sandbox)`
                : `Sandbox update blocked: ${execRes?.error || "Unknown error"}`;
              if (execRes?.ok) {
                currentTask.pendingPreview = null;
              }
              session.sheetUpdateStatus = currentTask.sheetUpdateStatus;
            } finally {
              inFlightSheetWrite = false;
            }
            if (!execRes?.ok) {
              session.status = ASSISTED_STATES.PAUSED;
              session.executionState = EXECUTION_STATES.PAUSED;
              session.failedStage = DIAGNOSTIC_STAGES.SHEET_UPDATE_FAILED;
              session.lastError = `[Stage: ${DIAGNOSTIC_STAGES.SHEET_UPDATE_FAILED}] ${currentTask.sheetUpdateStatus}`;
              session.updatedAt = new Date().toISOString();
              await saveSession(session);
              return {
                ok: false,
                failedStage: DIAGNOSTIC_STAGES.SHEET_UPDATE_FAILED,
                error: session.lastError,
                session,
              };
            }
          }
        }

        session.currentPosition = currentTask.position;
        session.currentRankingUrl = currentTask.rankingUrl;
        session.lastCompletedTask = {
          keyword: currentTask.keyword,
          status: currentTask.status,
          position: currentTask.position,
          rankingUrl: currentTask.rankingUrl,
          sheetUpdateStatus: currentTask.sheetUpdateStatus,
        };
        session.lastError = null;

        const shouldAutoAdvance = Boolean(payload?.autoAdvance);
        if (shouldAutoAdvance) {
          session.executionState = EXECUTION_STATES.ADVANCING_KEYWORD;
          const nextIdx = session.currentIndex + 1;
          if (nextIdx >= session.queue.length) {
            session.status = ASSISTED_STATES.COMPLETED;
            session.executionState = EXECUTION_STATES.COMPLETED;
            session.manualInstruction = `Completed all ${session.queue.length} keywords. Last result: '${currentTask.keyword}' (${isRanked ? `#${currentTask.position}` : "NA"}).`;
            releaseSearchLock();
          } else {
            session.currentIndex = nextIdx;
            session.currentPageNumber = 1;
            session.accumulatedPages = [];
            session.seenStartOffsets = [];
            session.expectedNextStartOffset = null;
            session.nextPageUrl = null;
            session.checkedResults = 0;
            session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
            session.executionState = EXECUTION_STATES.READY;
            session.manualInstruction = `Recorded '${currentTask.keyword}' (${isRanked ? `#${currentTask.position}` : "NA"}). Advancing to '${session.queue[nextIdx].keyword}'.`;
          }
        } else {
          session.status = isRanked ? ASSISTED_STATES.TARGET_FOUND : ASSISTED_STATES.KEYWORD_COMPLETED;
          session.executionState = EXECUTION_STATES.ADVANCING_KEYWORD;
          session.manualInstruction = isRanked
            ? `Target found at organic position #${currentTask.position}.`
            : `Confirmed Not Found within ${calc.checkedResults} verified results.`;
        }
        session.updatedAt = new Date().toISOString();
        await saveSession(session);
        return { ok: true, keywordFinished: true, autoAdvanced: shouldAutoAdvance, result: currentTask, session };
      }

      session.currentPageNumber += 1;
      session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
      session.lastError = null;
      session.manualInstruction = parsed.nextPageUrl
        ? `Checked ${calc.checkedResults}/${session.searchDepth} organic results. Click 'Next' on Google (Page ${session.currentPageNumber}) in Tab #${session.tabId}.`
        : `Checked ${calc.checkedResults}/${session.searchDepth} organic results (no Next button detected). Scroll/navigate or click 'Skip' if incomplete.`;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return {
        ok: true,
        keywordFinished: false,
        needsNextPage: Boolean(parsed.nextPageUrl),
        nextPageUrl: parsed.nextPageUrl || null,
        session,
      };
    }, { timeoutMs: 25000 });
  }

  async function skipKeyword() {
    return withActionLock("skipKeyword", async () => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      const cur = session.queue[session.currentIndex];
      if (!cur) return { ok: false, error: "No current keyword to skip." };

      if (cur.status !== TASK_STATUSES.RANKED && cur.status !== TASK_STATUSES.NOT_FOUND) {
        cur.status = TASK_STATUSES.INCOMPLETE_SEARCH;
        cur.skippedByUser = true;
        cur.sheetUpdateStatus = "Skipped (incomplete — never written as NA)";
        cur.checkedAt = new Date().toISOString();
      }
      session.status = ASSISTED_STATES.KEYWORD_COMPLETED;
      session.sheetUpdateStatus = cur.sheetUpdateStatus;
      session.manualInstruction = `Skipped '${cur.keyword}' as Incomplete Search. Click 'Next Keyword' to continue.`;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    });
  }

  async function nextKeyword() {
    return withActionLock("nextKeyword", async () => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      if (session.status === ASSISTED_STATES.RECOVERY_REQUIRED) {
        return { ok: false, error: "Resolve persistence recovery before advancing to the next keyword.", session };
      }

      const cur = session.queue[session.currentIndex];
      if (cur && cur.status === TASK_STATUSES.PENDING) {
        return {
          ok: false,
          error: "Complete or skip the current keyword before advancing to the next keyword.",
          session,
        };
      }

      const nextIdx = session.currentIndex + 1;
      if (nextIdx >= session.queue.length) {
        session.status = ASSISTED_STATES.COMPLETED;
        session.manualInstruction = "All keywords in the sequential assisted queue are completed.";
        session.updatedAt = new Date().toISOString();
        releaseSearchLock();
        await saveSession(session);
        return { ok: true, completed: true, session };
      }

      session.currentIndex = nextIdx;
      session.currentPageNumber = 1;
      session.accumulatedPages = [];
      session.seenStartOffsets = [];
      session.expectedNextStartOffset = null;
      session.nextPageUrl = null;
      session.checkedResults = 0;
      session.currentPosition = null;
      session.currentRankingUrl = null;
      session.status = session.tabId !== null ? ASSISTED_STATES.AWAITING_USER_SEARCH : ASSISTED_STATES.AWAITING_TAB;
      session.lastError = null;
      session.manualInstruction = `Search '${session.queue[nextIdx].keyword}' in Tab #${session.tabId ?? "?"}, then click 'Inspect Current Page'.`;
      session.updatedAt = new Date().toISOString();

      await saveSession(session);
      return { ok: true, completed: false, session };
    });
  }

  async function pauseSession() {
    return withActionLock("pauseSession", async () => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      if (session.status === ASSISTED_STATES.CAPTCHA_PAUSED) {
        return { ok: true, session };
      }
      session.status = ASSISTED_STATES.PAUSED;
      session.executionState = EXECUTION_STATES.PAUSED;
      if (session.restrictionStatus !== RESTRICTION_STATES.SEARCH_RESTRICTED) {
        session.restrictionStatus = RESTRICTION_STATES.PAUSED;
      }
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    });
  }

  async function resumeSession({ confirmAccessRestored = false, autoResume = false } = {}) {
    const res = await withActionLock("resumeSession", async (op) => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      op.sessionId = session.sessionId;
      if (
        (session.status === ASSISTED_STATES.CAPTCHA_PAUSED ||
          session.restrictionStatus === RESTRICTION_STATES.SEARCH_RESTRICTED) &&
        confirmAccessRestored !== true
      ) {
        return {
          ok: false,
          restrictionActive: true,
          error:
            "Search restriction is still active. Resolve the Google CAPTCHA or access gate in Chrome first, then confirm access is restored before resuming.",
          session,
        };
      }
      if (session.tabId === null || session.tabId === undefined) {
        session.status = ASSISTED_STATES.AWAITING_TAB;
        await saveSession(session);
        return { ok: false, error: "Select an eligible Google Search tab before resuming.", session };
      }
      if (chromeApi?.tabs?.get) {
        try {
          const tab = await withTimeout(chromeApi.tabs.get(session.tabId), 4000, "Tab lookup");
          session.tabUrl = tab?.url || session.tabUrl;
        } catch {
          session.tabId = null;
          session.status = ASSISTED_STATES.AWAITING_TAB;
          await saveSession(session);
          return { ok: false, error: "Tracked search tab was closed. Select an eligible Google Search tab first.", session };
        }
      }
      if (searchLock && !searchLock.owner) searchLock.owner = "assisted";
      session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
      session.executionState = EXECUTION_STATES.READY;
      session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
      session.failedStage = null;
      session.lastError = null;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    }, { timeoutMs: 15000 });

    if (!res?.ok || !autoResume || !res.session?.unattendedAuthorized) {
      return res;
    }
    const navRes = res.session.nextPageUrl
      ? await openNextPageSearch()
      : await openKeywordSearch({ userInitiated: false });
    if (!navRes?.ok) {
      const failed = {
        ...res.session,
        status: ASSISTED_STATES.PAUSED,
        executionState: EXECUTION_STATES.FAILED,
        failedStage: navRes?.failedStage || DIAGNOSTIC_STAGES.TAB_NAVIGATION_FAILED,
        lastError: navRes?.error || "Failed to resume search navigation.",
        updatedAt: new Date().toISOString(),
      };
      await saveSession(failed).catch(() => {});
      return {
        ok: false,
        failedStage: failed.failedStage,
        diagnosticStage: failed.failedStage,
        error: failed.lastError,
        session: failed,
      };
    }
    return { ok: true, resumedNavigation: true, session: navRes.session };
  }

  async function stopSession() {
    if (inFlightSheetWrite || (activeOperation && activeOperation.type === "approveSheetUpdate")) {
      if (activeOperation) activeOperation.cancelled = true;
      return {
        ok: false,
        busy: true,
        error: "A spreadsheet write is currently in progress. Stop will complete after the write finishes to prevent spreadsheet corruption.",
      };
    }

    const cancelledInFlight = Boolean(activeOperation);
    if (activeOperation) {
      activeOperation.cancelled = true;
      cancelledOperationIds.add(activeOperation.operationId);
      activeOperation = null;
    }

    const session = await loadSession().catch(() => null);
    if (!session) {
      releaseSearchLock();
      return { ok: true, cancelledInFlight, session: null };
    }

    session.status = ASSISTED_STATES.STOPPED;
    session.executionState = EXECUTION_STATES.STOPPED;
    session.activeOperation = null;
    session.processingPageKey = null;
    session.cancellationRequestedAt = new Date().toISOString();
    session.lastError = null;
    session.manualInstruction = "Session stopped safely. Completed results were preserved. Click Start to run a new session.";
    session.updatedAt = new Date().toISOString();
    releaseSearchLock();
    await saveSession(session).catch(() => {});
    return { ok: true, cancelledInFlight, session };
  }

  async function openKeywordSearch({ userInitiated = true } = {}) {
    return withActionLock("openKeywordSearch", async (op) => {
      const session = await loadSession();
      if (!session) {
        return { ok: false, error: "Start a ranking check before searching a keyword." };
      }
      op.sessionId = session.sessionId;
      if (
        session.status === ASSISTED_STATES.PAUSED ||
        session.status === ASSISTED_STATES.CAPTCHA_PAUSED ||
        session.status === ASSISTED_STATES.RECOVERY_REQUIRED ||
        session.status === ASSISTED_STATES.COMPLETED ||
        session.status === ASSISTED_STATES.STOPPED
      ) {
        return { ok: false, error: `Session is '${session.status}'. Resume or start a new check first.`, session };
      }
      if (!userInitiated && session.unattendedAuthorized !== true) {
        return {
          ok: false,
          authorizationRequired: true,
          error:
            session.authorizationNotice ||
            "Unattended Google searching is unavailable: no verified search-provider authorization is present.",
          session,
        };
      }
      const currentTask = session.queue[session.currentIndex];
      if (!currentTask) {
        return { ok: false, error: "No remaining keywords in queue.", session };
      }

      const adapter = createSearchProviderAdapter({
        provider: session.searchProvider?.provider,
        searchBaseUrl: session.searchProvider?.searchBaseUrl || null,
        googleDomain: session.locationConfig?.googleDomain || "google.com",
      });
      const searchUrl = adapter.buildSearchUrl(currentTask.keyword);
      if (!adapter.isAllowedNavigationUrl(searchUrl)) {
        return {
          ok: false,
          failedStage: DIAGNOSTIC_STAGES.PROVIDER_AUTHORIZATION_FAILED,
          error: "Blocked navigation: search URL is outside the authorized provider scope.",
          session,
        };
      }
      session.executionState = EXECUTION_STATES.SEARCHING;

      let targetTab = null;
      if (session.tabId !== null && session.tabId !== undefined && chromeApi?.tabs?.get) {
        try {
          const existing = await withTimeout(chromeApi.tabs.get(session.tabId), 4000, "Tab lookup");
          if (
            classifyGoogleTabUrl(existing?.url || "", {
              authorizedSearchBaseUrl: session.searchProvider?.searchBaseUrl || null,
            }).eligible
          ) {
            targetTab = existing;
          }
        } catch {
          targetTab = null;
        }
      }
      if (!targetTab) {
        const listed = await listEligibleSearchTabs().catch(() => ({ tabs: [] }));
        if (listed.tabs?.length > 0) {
          targetTab = listed.tabs[0];
        }
      }

      if (targetTab && chromeApi?.tabs?.update) {
        const updated = await withTimeout(
          chromeApi.tabs.update(targetTab.id, { url: searchUrl, active: true }),
          5000,
          "Tab search navigation"
        );
        session.tabId = updated?.id ?? targetTab.id;
        session.tabUrl = updated?.url || searchUrl;
      } else if (chromeApi?.tabs?.create) {
        const created = await withTimeout(
          chromeApi.tabs.create({ url: searchUrl, active: true }),
          5000,
          "Tab create"
        );
        session.tabId = created?.id ?? null;
        session.tabUrl = created?.url || searchUrl;
      } else {
        return { ok: false, error: "Chrome tabs API unavailable to open Google Search." };
      }

      session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
      session.executionState = EXECUTION_STATES.WAITING_FOR_RESULTS;
      session.lastError = null;
      session.manualInstruction = `Searching '${currentTask.keyword}' in Tab #${session.tabId}... Results will be inspected automatically when loaded.`;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, searchUrl, session };
    }, { timeoutMs: 15000 });
  }

  async function openNextPageSearch() {
    return withActionLock("openNextPageSearch", async (op) => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential session." };
      op.sessionId = session.sessionId;
      if (session.unattendedAuthorized !== true) {
        return {
          ok: false,
          authorizationRequired: true,
          error:
            session.authorizationNotice ||
            "Unattended pagination requires verified search-provider authorization.",
          session,
        };
      }
      if (!session.nextPageUrl || session.tabId === null || session.tabId === undefined) {
        return { ok: false, error: "No next-page URL or tracked tab available for pagination.", session };
      }
      if (!chromeApi?.tabs?.update) {
        return { ok: false, error: "Chrome tabs.update API unavailable for pagination.", session };
      }
      const updated = await withTimeout(
        chromeApi.tabs.update(session.tabId, { url: session.nextPageUrl, active: true }),
        5000,
        "Tab pagination navigation"
      );
      session.tabUrl = updated?.url || session.nextPageUrl;
      session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, nextPageUrl: session.nextPageUrl, session };
    }, { timeoutMs: 15000 });
  }

  async function handleTabNavigationComplete({ tabId, url } = {}) {
    const session = await loadSession().catch(() => null);
    if (
      !session ||
      session.controllerMode === "loop" ||
      session.tabId !== tabId ||
      session.status !== ASSISTED_STATES.AWAITING_USER_SEARCH
    ) {
      return { ok: true, ignored: true };
    }
    const info = classifyGoogleTabUrl(url || "", {
      authorizedSearchBaseUrl: session.searchProvider?.searchBaseUrl || null,
    });
    if (!info.eligible) {
      session.status = ASSISTED_STATES.PAUSED;
      session.executionState = EXECUTION_STATES.PAUSED;
      session.failedStage = DIAGNOSTIC_STAGES.TAB_NAVIGATION_FAILED;
      session.lastError = `Tracked search tab navigated to an unrelated page (${url || "unknown"}). Return to search or click Resume.`;
      session.tabUrl = url || session.tabUrl;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: false, navigatedAway: true, session };
    }
    session.tabUrl = url || session.tabUrl;
    if (info.kind === "homepage") {
      await saveSession(session);
      return { ok: true, ignored: true, session };
    }
    const currentTask = session.queue[session.currentIndex];
    if (!currentTask) {
      return { ok: true, ignored: true };
    }
    if (info.kind === "search") {
      const urlQ = normalizeSearchQueryText(info.parsed?.searchParams.get("q"));
      const targetQ = normalizeSearchQueryText(currentTask.keyword);
      if (urlQ && urlQ !== targetQ) {
        session.manualInstruction = `Tab #${tabId} is showing '${urlQ}' instead of '${currentTask.keyword}'.`;
        await saveSession(session);
        return { ok: true, queryMismatch: true, session };
      }
    }
    const inspectRes = await inspectCurrentTabPage({
      autoAdvance: true,
      dedupeNavigation: true,
      autoExecuteSandbox: Boolean(session.unattendedAuthorized && session.autoApproveSandboxUpdates),
    });
    if (session.unattendedAuthorized === true && inspectRes?.ok) {
      if (inspectRes.needsNextPage && inspectRes.nextPageUrl) {
        const pageNav = await openNextPageSearch();
        return { ...inspectRes, nextPageTriggered: pageNav.ok, session: pageNav.session || inspectRes.session };
      }
      if (
        inspectRes.autoAdvanced &&
        inspectRes.session?.status === ASSISTED_STATES.AWAITING_USER_SEARCH
      ) {
        const nextNav = await openKeywordSearch({ userInitiated: false });
        return { ...inspectRes, nextKeywordTriggered: nextNav.ok, session: nextNav.session || inspectRes.session };
      }
    }
    return inspectRes;
  }

  async function runUnattendedLoop() {
    let session = await loadSession();
    if (!session) {
      return { ok: false, error: "No active sequential session." };
    }
    if (session.unattendedAuthorized !== true) {
      return {
        ok: false,
        authorizationUnavailable: true,
        error:
          session.authorizationNotice ||
          "Unattended Google searching is unavailable: no verified search-provider authorization is present.",
        session,
      };
    }

    session.controllerMode = "loop";
    await saveSession(session);

    let steps = 0;
    try {
      while (true) {
        steps += 1;
        session = await loadSession();
        if (
          !session ||
          session.status === ASSISTED_STATES.COMPLETED ||
          session.status === ASSISTED_STATES.STOPPED
        ) {
          return { ok: true, completed: session?.status === ASSISTED_STATES.COMPLETED, steps, session };
        }
        if (
          session.status === ASSISTED_STATES.PAUSED ||
          session.status === ASSISTED_STATES.CAPTCHA_PAUSED ||
          session.status === ASSISTED_STATES.RECOVERY_REQUIRED
        ) {
          return { ok: false, paused: true, steps, error: session.lastError, session };
        }

        if ((session.accumulatedPages || []).length === 0) {
          const openRes = await openKeywordSearch({ userInitiated: false });
          if (!openRes?.ok) {
            return { ok: false, steps, ...openRes };
          }
        }

        const stepRes = await inspectCurrentTabPage({
          autoAdvance: true,
          dedupeNavigation: true,
          autoExecuteSandbox: Boolean(session.autoApproveSandboxUpdates),
        });
        if (!stepRes?.ok) {
          return { ok: false, steps, ...stepRes };
        }
        if (stepRes.deduplicated) {
          return {
            ok: false,
            failedStage: DIAGNOSTIC_STAGES.PAGINATION_FAILED,
            error: "Loop aborted: duplicate page state detected without progress.",
            steps,
            session: stepRes.session,
          };
        }
        if (stepRes.session?.status === ASSISTED_STATES.COMPLETED) {
          return { ok: true, completed: true, steps, session: stepRes.session };
        }
        if (stepRes.needsNextPage && stepRes.nextPageUrl) {
          const nextPageRes = await openNextPageSearch();
          if (!nextPageRes?.ok) {
            return { ok: false, steps, ...nextPageRes };
          }
        }
      }
    } finally {
      const latest = await loadSession().catch(() => null);
      if (latest && latest.controllerMode === "loop") {
        latest.controllerMode = "event_driven";
        await saveSession(latest).catch(() => {});
      }
    }
  }

  async function handleTabRemoved({ tabId } = {}) {
    const session = await loadSession().catch(() => null);
    if (!session || session.tabId !== tabId) {
      return { ok: true, ignored: true };
    }
    session.tabId = null;
    session.tabUrl = null;
    if (session.status === ASSISTED_STATES.AWAITING_USER_SEARCH) {
      session.status = ASSISTED_STATES.PAUSED;
      session.lastError = `Tracked Google Search tab #${tabId} was closed. Click Resume or select/open a Google tab.`;
    }
    session.updatedAt = new Date().toISOString();
    await saveSession(session);
    return { ok: true, tabClosed: true, session };
  }

  return {
    getStatus,
    listEligibleSearchTabs,
    attachSearchTab,
    openKeywordSearch,
    openNextPageSearch,
    runUnattendedLoop,
    handleTabNavigationComplete,
    handleTabRemoved,
    startSession,
    inspectCurrentTabPage,
    skipKeyword,
    nextKeyword,
    approveSheetUpdate,
    pauseSession,
    resumeSession,
    stopSession,
  };
}

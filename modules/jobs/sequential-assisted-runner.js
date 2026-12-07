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

function validateGoogleSearchPageIdentity({
  pageUrl,
  expectedGoogleDomain,
  expectedKeyword,
  expectedPageNumber,
  seenStartOffsets = [],
  accumulatedOrganicCount = 0,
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
  if (host !== cleanExpectedDomain && !host.endsWith(`.${cleanExpectedDomain}`)) {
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
  if (Number.isFinite(startOffset) && expectedPageNumber > 1 && startOffset > accumulatedOrganicCount) {
    return {
      ok: false,
      error: `Skipped search page: expected Page ${expectedPageNumber} (around start=${accumulatedOrganicCount}), but tab is at start=${startOffset}.`,
    };
  }
  if (Number.isFinite(startOffset) && seenStartOffsets.includes(startOffset)) {
    return {
      ok: false,
      error: `Duplicate page inspection detected (start=${startOffset} was already inspected for this keyword).`,
    };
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
          throw new Error(resp?.error || "Content script failed reading search page.");
        }
        return {
          html: resp.html || "",
          pageUrl: resp.pageUrl || "",
          navigationStartMs: resp.navigationStartMs ?? null,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/receiving end does not exist|could not establish connection/i.test(msg)) {
          throw new Error(
            `Content script is not active on Tab #${tabId}. Refresh that Google Search tab once in Chrome, then click 'Inspect Current Page'.`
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
      if (
        session.status === ASSISTED_STATES.AWAITING_USER_SEARCH ||
        session.status === ASSISTED_STATES.AWAITING_TAB
      ) {
        session.status = ASSISTED_STATES.PAUSED;
        session.lastError = "Previous assisted operation was interrupted by extension reload/restart. Click Resume or Stop.";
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
      .filter((t) => {
        try {
          const u = new URL(t.url || "");
          return (u.protocol === "https:" || u.protocol === "http:") && u.hostname.includes("google.") && u.pathname.startsWith("/search");
        } catch {
          return false;
        }
      })
      .map((t) => ({ id: t.id, title: t.title || t.url, url: t.url, active: Boolean(t.active) }));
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
      if (!tab?.url || !/google\.[^/]+\/search/i.test(tab.url)) {
        return { ok: false, error: "Selected tab is not a Google Search results page (/search)." };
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
      session.lastError = null;
      session.manualInstruction = `Selected Tab #${numericTabId}. Search '${session.queue[session.currentIndex]?.keyword || ""}' with GS Location Changer active, then click 'Inspect Current Page'.`;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    }, { timeoutMs: 15000 });
  }

  async function startSession({
    clientId = null,
    locationId = null,
    targetDomain = null,
    directSheetConfig = null,
    tabId = null,
    keywords = [],
    searchDepth = 50,
    reportingDate = null,
    autoUpdateSheet = false,
    sheetMode = "dry-run",
  } = {}) {
    return withActionLock("startSession", async () => {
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

      let selectedTab = null;
      if (tabId !== null && tabId !== undefined && Number.isInteger(Number(tabId))) {
        try {
          const candidate = await withTimeout(chromeApi.tabs.get(Number(tabId)), 4000, "Tab lookup");
          if (candidate?.url && /google\.[^/]+\/search/i.test(candidate.url)) {
            selectedTab = candidate;
          }
        } catch {
          selectedTab = null;
        }
      }

      if (searchLock) searchLock.owner = "assisted";

      const depth = Math.min(50, Math.max(10, Number(searchDepth) || 50));
      const resolvedClientId = isDirectMode ? "__direct_session__" : client.clientId;
      const sessionId = `assist_${resolvedClientId}_${Date.now()}`;
      const resolvedReportingDate = reportingDate || new Date().toISOString().slice(0, 10);
      const targetState = location ? (location.stateRegion || location.targetState || location.state || "") : "";
      const expectedLocation = location
        ? [location.locationName || location.targetCity, targetState, location.country].filter(Boolean).join(", ")
        : "Managed by GS Location Changer";

      const session = {
        sessionId,
        clientId: resolvedClientId,
        clientName: isDirectMode ? "Direct Session" : client.clientName,
        isDirectMode,
        directSheetConfig: isDirectMode ? activeSheetConfig : null,
        targetDomain: cleanDomain,
        locationId: location ? location.locationId : null,
        locationName: location ? location.locationName : "GS Location Changer",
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
              locationName: "GS Location Changer",
              targetCity: "",
              targetState: "",
              country: "",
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
        checkedResults: 0,
        currentPosition: null,
        currentRankingUrl: null,
        locationStatusLabel: `Expected: ${expectedLocation} · External (GS Location Changer)`,
        sheetUpdateStatus: autoUpdateSheet ? "Preview will be prepared on completion" : "Disabled",
        lastError: null,
        manualInstruction: selectedTab
          ? `Search '${queue[0].keyword}' in Tab #${selectedTab.id} with GS Location Changer configured, then click 'Inspect Current Page'.`
          : `Select an open Google Search tab in the dropdown and click 'Attach Selected Tab' (set location externally in GS Location Changer).`,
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

    const prevRes = await sheetUpdater.generatePreview({
      clientId: session.clientId,
      locationId: session.locationId,
      job: jobStub,
      tasks: [completedTask],
      reportingDate: session.reportingDate,
      explicitHeaderLabel: session.reusedDateColumnLabel || "",
      directSheetConfig: session.directSheetConfig || null,
    });
    if (!prevRes?.ok) {
      return { status: `Preview failed: ${prevRes?.error || "Unknown error"}` };
    }

    if (!session.reusedDateColumnLabel && prevRes.preview?.dateHeaderLabel) {
      session.reusedDateColumnLabel = prevRes.preview.dateHeaderLabel;
    }

    completedTask.pendingPreview = prevRes.preview;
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
        session.lastError = `[Stage: tab_lookup] Dedicated Tab #${session.tabId} was closed. Select a Google Search tab and click Resume.`;
        await saveSession(session);
        return { ok: false, failedStage: "tab_lookup", error: session.lastError, session };
      }
      await assertOperationStillValid(op, session.sessionId);

      // Stage: Read existing permitted search page DOM via content script (no Chrome debugger)
      let pageHtml = "";
      let pageUrl = liveTab?.url || "";
      try {
        const readRes = await readSerpPageFromTab(session.tabId);
        await assertOperationStillValid(op, session.sessionId);
        pageHtml = readRes.html || "";
        pageUrl = readRes.pageUrl || pageUrl;
      } catch (err) {
        if (err?.isCancelledOp) throw err;
        await assertOperationStillValid(op, session.sessionId);
        session.status = ASSISTED_STATES.PAUSED;
        session.lastError = `[Stage: read_page] ${err instanceof Error ? err.message : String(err)}`;
        await saveSession(session);
        return { ok: false, failedStage: "read_page", error: session.lastError, session };
      }

      // Stage: Verify Google search URL, domain, query identity, and pagination sequence
      const pageIdCheck = validateGoogleSearchPageIdentity({
        pageUrl,
        expectedGoogleDomain: session.locationConfig.googleDomain,
        expectedKeyword: currentTask.keyword,
        expectedPageNumber: session.currentPageNumber,
        seenStartOffsets: session.seenStartOffsets || [],
        accumulatedOrganicCount: session.checkedResults || 0,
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
          session.restrictionStatus = RESTRICTION_STATES.SEARCH_RESTRICTED;
          session.lastError = `[Stage: page_identity] ${pageIdCheck.error}`;
          await saveSession(session);
          return { ok: false, failedStage: "page_identity", diagnostics: session.lastDiagnostics, captchaPaused: true, error: session.lastError, session };
        }
        session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
        session.lastError = `[Stage: page_identity] ${pageIdCheck.error}`;
        await saveSession(session);
        return { ok: false, failedStage: "page_identity", diagnostics: session.lastDiagnostics, error: session.lastError, session };
      }

      const parsed = parseGoogleSerpHtml({ html: pageHtml, pageUrl });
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
        session.lastError = `[Stage: captcha_check] [${cls}] ${parsed.blockReason || "CAPTCHA or access restriction detected."}`;
        session.lastDiagnostics = buildSearchDiagnostics({
          tabId: session.tabId,
          operationId: op.operationId,
          pageUrl,
          expectedKeyword: currentTask.keyword,
          classification: cls,
          reason: parsed.blockReason,
          evidenceCategory: parsed.evidenceCategory || "dom_classification",
          failedStage: "captcha_check",
        });
        session.manualInstruction = isConfirmedRestriction
          ? "Google displayed a CAPTCHA or traffic warning. No automatic retry will run. Preserve completed results; resolve access manually before resuming."
          : "Search page could not be verified as normal Google results. Check the tab and resolve any prompt/interstitial before retrying.";
        await saveSession(session);
        return {
          ok: false,
          failedStage: "captcha_check",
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
        targetCity: session.locationConfig.targetCity || session.locationConfig.locationName,
        targetState: session.locationConfig.targetState || "",
        targetCountry: session.locationConfig.country,
      });
      session.googleDisplayedLocation = googleFooter.detectedLocation || "Unavailable on page";
      session.googleLocationSource = googleFooter.locationSource || "External (GS Location Changer)";
      const effectiveGoogleStatus = session.isDirectMode
        ? (googleFooter.detectedLocation ? "External (GS Location Changer)" : GOOGLE_LOCATION_STATUSES.UNAVAILABLE)
        : googleFooter.status;
      session.googleLocationStatus = effectiveGoogleStatus;
      session.lastVerifiedAt = new Date().toISOString();

      if (!session.isDirectMode && googleFooter.status === GOOGLE_LOCATION_STATUSES.MISMATCH) {
        session.status = ASSISTED_STATES.PAUSED;
        session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
        session.lastError = `[Stage: google_location] ${googleFooter.error || `Displayed Google location '${googleFooter.detectedLocation}' conflicts with expected '${session.expectedLocation}'. Update GS Location Changer and refresh the tab.`}`;
        session.locationStatusLabel = `Conflict: ${googleFooter.detectedLocation} vs ${session.expectedLocation}`;
        session.lastDiagnostics = buildSearchDiagnostics({
          tabId: session.tabId,
          operationId: op.operationId,
          pageUrl,
          expectedKeyword: currentTask.keyword,
          classification: googleFooter.status,
          reason: session.lastError,
          evidenceCategory: "google_footer",
          failedStage: "google_location",
        });
        await saveSession(session);
        return { ok: false, failedStage: "google_location", diagnostics: session.lastDiagnostics, error: session.lastError, session };
      }

      session.restrictionStatus = RESTRICTION_STATES.NORMAL;
      session.lastDiagnostics = null;
      session.locationStatusLabel = googleFooter.detectedLocation
        ? `Expected: ${session.expectedLocation} | Google: ${googleFooter.detectedLocation} (${googleFooter.locationSource || "footer"})`
        : `Expected: ${session.expectedLocation} | Google footer unavailable (GS Location Changer)`;

      session.seenStartOffsets = [...(session.seenStartOffsets || []), pageIdCheck.startOffset];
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
        currentTask.isLiveVerified = true;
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

        const sheetRes = await prepareSheetPreviewForTask(session, currentTask);
        await assertOperationStillValid(op, session.sessionId);
        currentTask.sheetUpdateStatus = sheetRes.status;
        session.sheetUpdateStatus = sheetRes.status;
        session.currentPosition = currentTask.position;
        session.currentRankingUrl = currentTask.rankingUrl;
        session.status = isRanked ? ASSISTED_STATES.TARGET_FOUND : ASSISTED_STATES.KEYWORD_COMPLETED;
        session.lastError = null;
        session.manualInstruction = isRanked
          ? `Target found at organic position #${currentTask.position}. Review preview or click 'Next Keyword'.`
          : `Confirmed Not Found within ${calc.checkedResults} verified results. Click 'Next Keyword' to proceed.`;
        session.updatedAt = new Date().toISOString();
        await saveSession(session);
        return { ok: true, keywordFinished: true, result: currentTask, session };
      }

      session.currentPageNumber += 1;
      session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
      session.lastError = null;
      session.manualInstruction = parsed.nextPageUrl
        ? `Checked ${calc.checkedResults}/${session.searchDepth} organic results. Navigate to page ${session.currentPageNumber} in Tab #${session.tabId}, then click 'Inspect Current Page'.`
        : `Checked ${calc.checkedResults}/${session.searchDepth} organic results (no Next button detected). Scroll/navigate or click 'Skip Keyword' if incomplete.`;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, keywordFinished: false, session };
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
      if (session.restrictionStatus !== RESTRICTION_STATES.SEARCH_RESTRICTED) {
        session.restrictionStatus = RESTRICTION_STATES.PAUSED;
      }
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    });
  }

  async function resumeSession({ confirmAccessRestored = false } = {}) {
    return withActionLock("resumeSession", async (op) => {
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
      session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
      session.lastError = null;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    }, { timeoutMs: 15000 });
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
    session.activeOperation = null;
    session.cancellationRequestedAt = new Date().toISOString();
    session.lastError = null;
    session.manualInstruction = "Session stopped safely. Completed results were preserved. Click 'Start Assisted' to start a new session.";
    session.updatedAt = new Date().toISOString();
    releaseSearchLock();
    await saveSession(session).catch(() => {});
    return { ok: true, cancelledInFlight, session };
  }

  return {
    getStatus,
    listEligibleSearchTabs,
    attachSearchTab,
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

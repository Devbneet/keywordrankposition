/**
 * Sequential Assisted Ranking Workflow (1 keyword at a time on 1 dedicated tab).
 * Separates session preparation from live ranking verification:
 * - startSession prepares the keyword queue & location config without initiating any Google search.
 * - attachSearchTab lets the user select an existing Google Search tab & attach debugger/GPS override.
 * - inspectCurrentTabPage validates tab, debugger, query identity, pagination order, fresh GPS,
 *   and Google location footer on the currently loaded page, stopping on match or CAPTCHA.
 * - Spreadsheet updates default to Dry-Run Preview Only and require explicit approval bound to planFingerprint.
 */

import { verifyBrowserGeolocation } from "../location/geolocation-verifier.js";
import { inspectGoogleSearchHtml, SEARCH_PAGE_CLASSIFICATIONS } from "../location/google-location-verifier.js";
import { GOOGLE_LOCATION_STATUSES, LOCATION_STATES } from "../location/location-state.js";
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
  locationController,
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
        // Reclaim stale timed-out operation lock safely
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

  async function getStatus() {
    const session = await loadSession();
    if (!session) return { ok: true, session: null, activeOperation: activeOperation ? { ...activeOperation } : null };

    // Recover cleanly if a previous service-worker session left stale activeOperation metadata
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

    // Revalidate tracked tab existence and debugger attachment on status read / reload
    if (session.tabId !== null && session.tabId !== undefined && chromeApi?.tabs?.get) {
      try {
        const tab = await withTimeout(chromeApi.tabs.get(session.tabId), 4000, "Tab lookup");
        session.tabUrl = tab?.url || session.tabUrl;
      } catch {
        session.tabId = null;
        session.debuggerAttached = false;
        if (session.status === ASSISTED_STATES.AWAITING_USER_SEARCH) {
          session.status = ASSISTED_STATES.PAUSED;
          session.lastError = "Tracked search tab was closed. Attach an eligible Google Search tab and click Resume.";
          mutated = true;
        }
      }
      if (session.tabId !== null && chromeApi?.debugger?.getTargets) {
        const targets = await withTimeout(chromeApi.debugger.getTargets(), 4000, "Debugger targets")
          .catch(() => []);
        const attached = targets.some((t) => t.tabId === session.tabId && t.attached);
        if (session.debuggerAttached !== attached) {
          session.debuggerAttached = attached;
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
        return { ok: false, error: "Start an assisted session before attaching a search tab." };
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

      const targets = (await withTimeout(chromeApi.debugger?.getTargets?.(), 5000, "Debugger targets").catch(() => [])) || [];
      const alreadyAttached = targets.some((t) => t.tabId === numericTabId && t.attached);
      if (!alreadyAttached && chromeApi.debugger?.attach) {
        try {
          await withTimeout(chromeApi.debugger.attach({ tabId: numericTabId }, "1.3"), 8000, "Debugger attach");
        } catch (err) {
          return {
            ok: false,
            error: `Debugger attachment failed on Tab #${numericTabId}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      await assertOperationStillValid(op, session.sessionId);

      try {
        await withTimeout(
          chromeApi.debugger.sendCommand({ tabId: numericTabId }, "Emulation.setGeolocationOverride", {
            latitude: session.locationConfig.latitude,
            longitude: session.locationConfig.longitude,
            accuracy: session.locationConfig.accuracy || 20,
          }),
          8000,
          "Geolocation override"
        );
      } catch (err) {
        return {
          ok: false,
          error: `Failed setting GPS override on Tab #${numericTabId}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      await assertOperationStillValid(op, session.sessionId);

      const gpsCheck = await withTimeout(
        verifyBrowserGeolocation({
          tabId: numericTabId,
          expectedLatitude: session.locationConfig.latitude,
          expectedLongitude: session.locationConfig.longitude,
          chromeApi,
        }),
        14000,
        "Browser GPS verification"
      );
      await assertOperationStillValid(op, session.sessionId);

      session.tabId = numericTabId;
      session.tabUrl = tab.url;
      session.locationAppliedAt = new Date().toISOString();
      session.lastVerifiedAt = gpsCheck.lastVerifiedAt || new Date().toISOString();
      session.debuggerAttached = gpsCheck.state !== LOCATION_STATES.DEBUGGER_DISCONNECTED;
      session.browserGpsStatus = gpsCheck.state;
      session.reportedCoords = gpsCheck.reportedCoords || null;
      if (session.restrictionStatus !== RESTRICTION_STATES.SEARCH_RESTRICTED) {
        session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
      }
      session.locationStatusLabel = gpsCheck.state === LOCATION_STATES.GPS_VERIFIED
        ? `GPS verified (${gpsCheck.reportedCoords?.latitude}, ${gpsCheck.reportedCoords?.longitude})`
        : gpsCheck.lastError || gpsCheck.state;
      if (gpsCheck.state === LOCATION_STATES.GPS_VERIFIED) {
        session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
        session.lastError = null;
        session.manualInstruction = `Attached Tab #${numericTabId}. Click 'Inspect Current Page' to verify Google location & organic rankings.`;
      } else {
        session.lastError = gpsCheck.lastError || `GPS check returned '${gpsCheck.state}'.`;
      }
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: gpsCheck.state === LOCATION_STATES.GPS_VERIFIED, session, gpsCheck, error: session.lastError };
    }, { timeoutMs: 30000 });
  }

  async function startSession({
    clientId,
    locationId,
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

      const client = clientId && clientStorage ? await clientStorage.getClient(clientId) : null;
      if (!client) {
        return { ok: false, error: "Valid clientId is required to start sequential assisted workflow." };
      }
      const clientLocs = clientStorage ? await clientStorage.listLocationsByClient(clientId) : [];
      const location = locationId
        ? clientLocs.find((l) => l.locationId === locationId) || null
        : clientLocs.length === 1
          ? clientLocs[0]
          : null;
      if (!location) {
        return { ok: false, error: "Explicit target location is required for sequential assisted workflow." };
      }

      const cleanDomain = normalizeDomain(client.websiteDomain);
      if (!cleanDomain) {
        return { ok: false, error: "Client has an invalid website domain." };
      }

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
            spreadsheetId: k?.spreadsheetId || client.sheetConfig?.spreadsheetId || null,
            worksheetId: k?.worksheetId ?? client.sheetConfig?.worksheetId ?? null,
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

      // Separate session preparation from live Google search verification:
      // Reuse an existing attached tab ONLY if its applied location matches the selected client location.
      const locState = locationController ? await locationController.getStatus({ reverifyGps: false }) : null;
      const locMatchesSelected = Boolean(
        locState?.config &&
        locState.config.country === location.country &&
        Math.abs((locState.config.latitude ?? 999) - Number(location.latitude)) < 0.01 &&
        Math.abs((locState.config.longitude ?? 999) - Number(location.longitude)) < 0.01
      );
      const hasAttachedTab = Boolean(
        locMatchesSelected && locState?.debuggerAttached && locState?.tabId !== null && locState?.tabId !== undefined
      );

      if (searchLock) searchLock.owner = "assisted";

      const depth = Math.min(50, Math.max(10, Number(searchDepth) || 50));
      const sessionId = `assist_${clientId}_${Date.now()}`;
      const resolvedReportingDate = reportingDate || new Date().toISOString().slice(0, 10);

      const session = {
        sessionId,
        clientId: client.clientId,
        clientName: client.clientName,
        targetDomain: cleanDomain,
        locationId: location.locationId,
        locationName: location.locationName,
        locationConfig: {
          locationName: location.locationName,
          targetCity: location.targetCity || location.locationName,
          targetState: location.stateRegion || location.targetState || location.state || "",
          country: location.country || "",
          language: location.language || "",
          googleDomain: location.googleDomain || "google.com",
          latitude: Number(location.latitude),
          longitude: Number(location.longitude),
          accuracy: Number(location.accuracy) || 20,
        },
        tabId: hasAttachedTab ? locState.tabId : null,
        tabUrl: hasAttachedTab ? locState.tabUrl : null,
        locationAppliedAt: hasAttachedTab ? (locState.lastVerifiedAt || new Date().toISOString()) : null,
        lastVerifiedAt: hasAttachedTab ? (locState.lastVerifiedAt || null) : null,
        debuggerAttached: hasAttachedTab,
        browserGpsStatus: hasAttachedTab ? locState.browserGpsStatus : LOCATION_STATES.NOT_CONFIGURED,
        googleLocationStatus: GOOGLE_LOCATION_STATUSES.UNVERIFIED,
        googleDetectedLocation: null,
        googleLocationSource: null,
        restrictionStatus: RESTRICTION_STATES.NOT_CHECKED,
        reportedCoords: hasAttachedTab ? locState.reportedCoords : null,
        searchDepth: depth,
        reportingDate: resolvedReportingDate,
        reusedDateColumnLabel: null,
        autoUpdateSheet: Boolean(autoUpdateSheet),
        sheetMode: sheetMode === "sandbox" ? "sandbox" : "dry-run",
        status: hasAttachedTab ? ASSISTED_STATES.AWAITING_USER_SEARCH : ASSISTED_STATES.AWAITING_TAB,
        currentIndex: 0,
        currentPageNumber: 1,
        accumulatedPages: [],
        seenStartOffsets: [],
        checkedResults: 0,
        currentPosition: null,
        currentRankingUrl: null,
        locationStatusLabel: hasAttachedTab
          ? `${locState.browserGpsStatus} / ${locState.googleLocationStatus || "Unverified"}`
          : "Awaiting search tab attachment",
        sheetUpdateStatus: autoUpdateSheet ? "Preview will be prepared on completion" : "Disabled",
        lastError: null,
        manualInstruction: hasAttachedTab
          ? `Search '${queue[0].keyword}' in Tab #${locState.tabId}, then click 'Inspect Current Page'.`
          : `Open Google Search for '${queue[0].keyword}', attach the tab, and click 'Inspect Current Page'.`,
        queue,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const saved = await saveSession(session);
      if (!saved.ok) {
        releaseSearchLock();
        return saved;
      }
      return { ok: true, session };
    });
  }

  async function prepareSheetPreviewForTask(session, completedTask) {
    if (!session.autoUpdateSheet || !sheetUpdater) {
      return { status: "Skipped (auto-preview disabled)" };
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
      (payload.htmlOverride !== undefined && payload.htmlOverride !== null ||
        payload.pageUrlOverride !== undefined && payload.pageUrlOverride !== null ||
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
          error: "No search tab attached. Select an eligible Google Search tab and click 'Attach Selected Tab' first.",
          session,
        };
      }
      if (!session.locationAppliedAt) {
        return {
          ok: false,
          error: `Location override has not been applied to Tab #${session.tabId}. Click 'Attach Selected Tab' first.`,
          session,
        };
      }

      // Stage: Verify tracked tab still exists & debugger is attached
      let liveTab;
      try {
        liveTab = await withTimeout(chromeApi.tabs.get(session.tabId), 5000, "Tab lookup");
      } catch {
        await assertOperationStillValid(op, session.sessionId);
        session.status = ASSISTED_STATES.PAUSED;
        session.debuggerAttached = false;
        session.lastError = `[Stage: tab_lookup] Dedicated Tab #${session.tabId} was closed. Attach a Google Search tab and click Resume.`;
        await saveSession(session);
        return { ok: false, failedStage: "tab_lookup", error: session.lastError, session };
      }
      await assertOperationStillValid(op, session.sessionId);

      if (chromeApi?.debugger?.getTargets) {
        const targets = await withTimeout(chromeApi.debugger.getTargets(), 5000, "Debugger targets").catch(() => []);
        await assertOperationStillValid(op, session.sessionId);
        const attached = targets.some((t) => t.tabId === session.tabId && t.attached);
        if (!attached) {
          session.status = ASSISTED_STATES.PAUSED;
          session.debuggerAttached = false;
          session.browserGpsStatus = LOCATION_STATES.DEBUGGER_DISCONNECTED;
          session.lastError = `[Stage: debugger_check] Debugger disconnected from Tab #${session.tabId}. Re-attach the tab and click Resume.`;
          await saveSession(session);
          return { ok: false, failedStage: "debugger_check", error: session.lastError, session };
        }
      }

      // Stage: Live browser GPS verification on the tracked tab
      const gpsCheck = await withTimeout(
        verifyBrowserGeolocation({
          tabId: session.tabId,
          expectedLatitude: session.locationConfig.latitude,
          expectedLongitude: session.locationConfig.longitude,
          chromeApi,
        }),
        14000,
        "Browser GPS verification"
      );
      await assertOperationStillValid(op, session.sessionId);

      session.browserGpsStatus = gpsCheck.state;
      session.reportedCoords = gpsCheck.reportedCoords || null;
      session.lastVerifiedAt = gpsCheck.lastVerifiedAt || new Date().toISOString();
      if (gpsCheck.state !== LOCATION_STATES.GPS_VERIFIED) {
        session.status = ASSISTED_STATES.PAUSED;
        session.lastError = `[Stage: gps_verification] ${gpsCheck.lastError || `Browser GPS check returned '${gpsCheck.state}'.`}`;
        session.locationStatusLabel = session.lastError;
        session.lastDiagnostics = buildSearchDiagnostics({
          tabId: session.tabId,
          operationId: op.operationId,
          pageUrl: liveTab?.url || session.tabUrl || "",
          expectedKeyword: currentTask.keyword,
          classification: gpsCheck.permissionErrorCode || gpsCheck.state,
          reason: session.lastError,
          evidenceCategory: "geolocation_probe",
          failedStage: "gps_verification",
        });
        await saveSession(session);
        return { ok: false, failedStage: "gps_verification", diagnostics: session.lastDiagnostics, error: session.lastError, gpsCheck, session };
      }

      // Stage: Read existing permitted search page DOM & document navigation timing
      let pageHtml = "";
      let pageUrl = liveTab?.url || "";
      let navigationStartMs = null;
      try {
        const evalRes = await withTimeout(
          chromeApi.debugger.sendCommand({ tabId: session.tabId }, "Runtime.evaluate", {
            expression: `({ html: document.documentElement ? document.documentElement.outerHTML : "", pageUrl: window.location.href, navigationStartMs: typeof performance !== "undefined" ? performance.timeOrigin : null })`,
            returnByValue: true,
          }),
          10000,
          "SERP DOM evaluation"
        );
        await assertOperationStillValid(op, session.sessionId);
        pageHtml = evalRes?.result?.value?.html || "";
        pageUrl = evalRes?.result?.value?.pageUrl || pageUrl;
        navigationStartMs = evalRes?.result?.value?.navigationStartMs ?? null;
      } catch (err) {
        if (err?.isCancelledOp) throw err;
        await assertOperationStillValid(op, session.sessionId);
        session.status = ASSISTED_STATES.PAUSED;
        session.debuggerAttached = false;
        session.lastError = `[Stage: read_page] Failed reading Tab #${session.tabId}: ${err instanceof Error ? err.message : String(err)}`;
        await saveSession(session);
        return { ok: false, failedStage: "read_page", error: session.lastError, session };
      }

      // Stage: Freshness check — reject search documents loaded before GPS location override was applied
      const appliedMs = session.locationAppliedAt ? Date.parse(session.locationAppliedAt) : NaN;
      if (Number.isFinite(navigationStartMs) && Number.isFinite(appliedMs) && navigationStartMs + 500 < appliedMs) {
        session.status = ASSISTED_STATES.PAUSED;
        session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
        session.lastError = `[Stage: search_freshness] This Google Search page was loaded before the location override was applied. Refresh or re-run the search in Tab #${session.tabId}, then click 'Inspect Current Page'.`;
        session.lastDiagnostics = buildSearchDiagnostics({
          tabId: session.tabId,
          operationId: op.operationId,
          pageUrl,
          expectedKeyword: currentTask.keyword,
          classification: "Stale pre-location document",
          reason: session.lastError,
          evidenceCategory: "navigation_timing",
          failedStage: "search_freshness",
        });
        await saveSession(session);
        return { ok: false, failedStage: "search_freshness", diagnostics: session.lastDiagnostics, error: session.lastError, session };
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

      const googleFooter = inspectGoogleSearchHtml({
        html: pageHtml,
        pageUrl,
        targetCity: session.locationConfig.targetCity || session.locationConfig.locationName,
        targetState: session.locationConfig.targetState || "",
        targetCountry: session.locationConfig.country,
      });
      if (googleFooter.status !== GOOGLE_LOCATION_STATUSES.MATCHED || !googleFooter.strictRankingEligible) {
        session.status = ASSISTED_STATES.PAUSED;
        session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
        session.googleLocationStatus = googleFooter.status;
        session.googleDetectedLocation = googleFooter.detectedLocation || null;
        session.googleLocationSource = googleFooter.locationSource || null;
        session.lastError = `[Stage: google_location] ${googleFooter.error || googleFooter.warning || "Google location mismatch/unavailable on search page."}`;
        session.locationStatusLabel = `${googleFooter.status}: ${session.lastError}`;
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
      session.googleLocationStatus = GOOGLE_LOCATION_STATUSES.MATCHED;
      session.googleDetectedLocation = googleFooter.detectedLocation;
      session.googleLocationSource = googleFooter.locationSource;
      session.lastDiagnostics = null;
      session.locationStatusLabel = `GPS verified / ${googleFooter.detectedLocation} (${googleFooter.locationSourceType})`;
      if (locationController?.recordLiveCheckVerification) {
        await locationController.recordLiveCheckVerification({
          tabId: session.tabId,
          pageUrl,
          gpsCheck,
          googleFooterCheck: googleFooter,
        });
        await assertOperationStillValid(op, session.sessionId);
      }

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
        currentTask.status = isRanked ? TASK_STATUSES.RANKED : TASK_STATUSES.NOT_FOUND;
        currentTask.position = isRanked ? calc.position : null;
        currentTask.rankingUrl = isRanked ? calc.rankingUrl : null;
        currentTask.checkedResults = calc.checkedResults;
        currentTask.actualVerifiedDepth = calc.checkedResults;
        currentTask.verifiedEndOfResults = Boolean(calc.verifiedEndOfResults);
        currentTask.sourceMode = "live_google";
        currentTask.browserGpsStatus = "GPS verified";
        currentTask.googleLocationStatus = "Google location matched";
        currentTask.googleLocationSource = googleFooter.locationSource;
        currentTask.googleLocationSourceType = googleFooter.locationSourceType;
        currentTask.googleDetectedLocation = googleFooter.detectedLocation;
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

        // Strict persistence validation before marking keyword completed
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
    }, { timeoutMs: 35000 });
  }

  async function skipKeyword() {
    return withActionLock("skipKeyword", async () => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      const cur = session.queue[session.currentIndex];
      if (!cur) return { ok: false, error: "No current keyword to skip." };

      // Never overwrite a previously valid ranking or mark skipped as NA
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
        return { ok: false, error: "Attach an eligible Google Search tab before resuming.", session };
      }
      const gpsCheck = await withTimeout(
        verifyBrowserGeolocation({
          tabId: session.tabId,
          expectedLatitude: session.locationConfig.latitude,
          expectedLongitude: session.locationConfig.longitude,
          chromeApi,
        }),
        14000,
        "Browser GPS verification"
      );
      await assertOperationStillValid(op, session.sessionId);
      if (gpsCheck.state !== LOCATION_STATES.GPS_VERIFIED) {
        return { ok: false, error: gpsCheck.lastError || `GPS check returned '${gpsCheck.state}'.`, session };
      }
      if (searchLock && !searchLock.owner) searchLock.owner = "assisted";
      session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
      session.browserGpsStatus = gpsCheck.state;
      session.reportedCoords = gpsCheck.reportedCoords || null;
      session.lastVerifiedAt = gpsCheck.lastVerifiedAt || new Date().toISOString();
      // Never mark Normal from GPS alone; require fresh page inspection
      session.restrictionStatus = RESTRICTION_STATES.VERIFICATION_REQUIRED;
      session.lastError = null;
      session.locationStatusLabel = `GPS verified (${gpsCheck.reportedCoords?.latitude}, ${gpsCheck.reportedCoords?.longitude})`;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    }, { timeoutMs: 20000 });
  }

  // Lock-free safe cancellation & recovery so Stop always works even when an operation is stuck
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

    if (session.tabId !== null && session.tabId !== undefined && chromeApi?.debugger?.detach) {
      await withTimeout(
        chromeApi.debugger.detach({ tabId: session.tabId }).catch(() => {}),
        3000,
        "Debugger detach"
      ).catch(() => {});
    }

    session.status = ASSISTED_STATES.STOPPED;
    session.debuggerAttached = false;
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

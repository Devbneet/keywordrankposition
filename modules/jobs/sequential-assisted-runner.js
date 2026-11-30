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
import { inspectGoogleSearchHtml } from "../location/google-location-verifier.js";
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

  let inFlightAction = false;

  async function withActionLock(fn) {
    if (inFlightAction) {
      return { ok: false, error: "Another assisted workflow operation is already in progress." };
    }
    inFlightAction = true;
    try {
      return await fn();
    } finally {
      inFlightAction = false;
    }
  }

  async function loadSession() {
    const res = await storageClient.get(ASSISTED_STORAGE_KEY);
    return res?.[ASSISTED_STORAGE_KEY] || null;
  }

  async function saveSession(session) {
    const res = await storageClient.set({ [ASSISTED_STORAGE_KEY]: session });
    if (res && res.ok === false) {
      return { ok: false, error: res.error || "Failed saving assisted session." };
    }
    return { ok: true, session };
  }

  async function getStatus() {
    const session = await loadSession();
    if (!session) return { ok: true, session: null };

    // Revalidate tracked tab existence and debugger attachment on status read / reload
    if (session.tabId !== null && session.tabId !== undefined && chromeApi?.tabs?.get) {
      try {
        const tab = await chromeApi.tabs.get(session.tabId);
        session.tabUrl = tab?.url || session.tabUrl;
      } catch {
        session.tabId = null;
        session.debuggerAttached = false;
        if (session.status === ASSISTED_STATES.AWAITING_USER_SEARCH) {
          session.status = ASSISTED_STATES.PAUSED;
          session.lastError = "Tracked search tab was closed. Attach an eligible Google Search tab and click Resume.";
        }
      }
      if (session.tabId !== null && chromeApi?.debugger?.getTargets) {
        const targets = await chromeApi.debugger.getTargets().catch(() => []);
        const attached = targets.some((t) => t.tabId === session.tabId && t.attached);
        session.debuggerAttached = attached;
      }
    }
    return { ok: true, session };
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
    return withActionLock(async () => {
      const session = await loadSession();
      if (!session) {
        return { ok: false, error: "Start an assisted session before attaching a search tab." };
      }
      const numericTabId = Number(tabId);
      if (!Number.isInteger(numericTabId)) {
        return { ok: false, error: "Valid numeric tabId is required." };
      }
      let tab;
      try {
        tab = await chromeApi.tabs.get(numericTabId);
      } catch {
        return { ok: false, error: `Selected tab #${numericTabId} no longer exists.` };
      }
      if (!tab?.url || !/google\.[^/]+\/search/i.test(tab.url)) {
        return { ok: false, error: "Selected tab is not a Google Search results page (/search)." };
      }

      const targets = (await chromeApi.debugger?.getTargets?.().catch(() => [])) || [];
      const alreadyAttached = targets.some((t) => t.tabId === numericTabId && t.attached);
      if (!alreadyAttached && chromeApi.debugger?.attach) {
        try {
          await chromeApi.debugger.attach({ tabId: numericTabId }, "1.3");
        } catch (err) {
          return {
            ok: false,
            error: `Debugger attachment failed on Tab #${numericTabId}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      try {
        await chromeApi.debugger.sendCommand({ tabId: numericTabId }, "Emulation.setGeolocationOverride", {
          latitude: session.locationConfig.latitude,
          longitude: session.locationConfig.longitude,
          accuracy: session.locationConfig.accuracy || 20,
        });
      } catch (err) {
        return {
          ok: false,
          error: `Failed setting GPS override on Tab #${numericTabId}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const gpsCheck = await verifyBrowserGeolocation({
        tabId: numericTabId,
        expectedLatitude: session.locationConfig.latitude,
        expectedLongitude: session.locationConfig.longitude,
        chromeApi,
      });

      session.tabId = numericTabId;
      session.tabUrl = tab.url;
      session.debuggerAttached = gpsCheck.state !== LOCATION_STATES.DEBUGGER_DISCONNECTED;
      session.browserGpsStatus = gpsCheck.state;
      session.reportedCoords = gpsCheck.reportedCoords || null;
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
    });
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
    return withActionLock(async () => {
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
      // Reuse an existing attached tab if available, otherwise let the user attach an eligible Google Search tab.
      const locState = locationController ? await locationController.getStatus({ reverifyGps: false }) : null;
      const hasAttachedTab = Boolean(locState?.debuggerAttached && locState?.tabId !== null && locState?.tabId !== undefined);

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
          targetState: location.targetState || "",
          country: location.country || "United States",
          language: location.language || "en-US",
          googleDomain: location.googleDomain || "google.com",
          latitude: Number(location.latitude),
          longitude: Number(location.longitude),
          accuracy: Number(location.accuracy) || 20,
        },
        tabId: hasAttachedTab ? locState.tabId : null,
        tabUrl: hasAttachedTab ? locState.tabUrl : null,
        debuggerAttached: hasAttachedTab,
        browserGpsStatus: hasAttachedTab ? locState.browserGpsStatus : LOCATION_STATES.NOT_CONFIGURED,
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

  async function approveSheetUpdate({ taskId = null, planFingerprint = null, mode = "sandbox" } = {}) {
    return withActionLock(async () => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      if (mode === "production") {
        return { ok: false, error: "Production spreadsheet writes remain disabled until sandbox verification is signed off." };
      }

      const targetTask = taskId
        ? session.queue.find((t) => t.taskId === taskId)
        : session.queue[session.currentIndex];
      if (!targetTask || !targetTask.pendingPreview) {
        return { ok: false, error: "No pending spreadsheet update preview found for this keyword." };
      }
      if (planFingerprint && targetTask.pendingPreview.planFingerprint !== planFingerprint) {
        return { ok: false, error: "Approved planFingerprint does not match the current preview." };
      }
      if (!sheetBackupManager || !sheetUpdater) {
        return { ok: false, error: "Backup manager or sheet updater is unavailable." };
      }

      const bkpRes = await sheetBackupManager.createAndVerifyBackup({
        clientId: session.clientId,
        spreadsheetId: targetTask.pendingPreview.spreadsheetId,
        worksheetId: targetTask.pendingPreview.worksheetId,
        worksheetName: targetTask.pendingPreview.worksheetName,
        jobId: session.sessionId,
        approvedPlanFingerprint: targetTask.pendingPreview.planFingerprint,
        preWriteSnapshotFingerprint: targetTask.preWriteSnapshotFingerprint || null,
      });
      if (!bkpRes?.ok) {
        return { ok: false, error: `Backup failed: ${bkpRes?.error || "Unknown error"}` };
      }

      const execRes = await sheetUpdater.executeApprovedUpdate({
        clientId: session.clientId,
        locationId: session.locationId,
        job: { jobId: session.sessionId, clientId: session.clientId, locationId: session.locationId },
        tasks: [targetTask],
        approvedPreview: targetTask.pendingPreview,
        approvalConfirmation: true,
        backupId: bkpRes.backup.backupId,
        reportingDate: session.reportingDate,
        explicitHeaderLabel: session.reusedDateColumnLabel || "",
        mode,
        dryRun: false,
      });

      targetTask.sheetUpdateStatus = execRes?.ok
        ? `Updated row ${targetTask.rowPosition} in col ${targetTask.pendingPreview.targetDateColumn}`
        : `Update blocked/failed: ${execRes?.error || "Unknown error"}`;
      session.sheetUpdateStatus = targetTask.sheetUpdateStatus;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ...execRes, session };
    });
  }

  async function inspectCurrentTabPage({ htmlOverride = null, pageUrlOverride = null, isFixtureTest = false } = {}) {
    return withActionLock(async () => {
      const session = await loadSession();
      if (!session) {
        return { ok: false, error: "No active sequential assisted session." };
      }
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
          error: "No search tab attached. Select an eligible Google Search tab and click 'Attach Search Tab' first.",
          session,
        };
      }

      // Verify tracked tab still exists & debugger is attached
      let liveTab;
      try {
        liveTab = await chromeApi.tabs.get(session.tabId);
      } catch {
        session.status = ASSISTED_STATES.PAUSED;
        session.debuggerAttached = false;
        session.lastError = `Dedicated Tab #${session.tabId} was closed. Attach a Google Search tab and click Resume.`;
        await saveSession(session);
        return { ok: false, error: session.lastError, session };
      }

      if (chromeApi?.debugger?.getTargets) {
        const targets = await chromeApi.debugger.getTargets().catch(() => []);
        const attached = targets.some((t) => t.tabId === session.tabId && t.attached);
        if (!attached) {
          session.status = ASSISTED_STATES.PAUSED;
          session.debuggerAttached = false;
          session.browserGpsStatus = LOCATION_STATES.DEBUGGER_DISCONNECTED;
          session.lastError = `Debugger disconnected from Tab #${session.tabId}. Re-attach the tab and click Resume.`;
          await saveSession(session);
          return { ok: false, error: session.lastError, session };
        }
      }

      // Live browser GPS verification on the tracked tab
      const gpsCheck = await verifyBrowserGeolocation({
        tabId: session.tabId,
        expectedLatitude: session.locationConfig.latitude,
        expectedLongitude: session.locationConfig.longitude,
        chromeApi,
      });
      session.browserGpsStatus = gpsCheck.state;
      session.reportedCoords = gpsCheck.reportedCoords || null;
      if (gpsCheck.state !== LOCATION_STATES.GPS_VERIFIED) {
        session.status = ASSISTED_STATES.PAUSED;
        session.lastError = gpsCheck.lastError || `Browser GPS check returned '${gpsCheck.state}'.`;
        session.locationStatusLabel = session.lastError;
        await saveSession(session);
        return { ok: false, error: session.lastError, gpsCheck, session };
      }

      let pageHtml = htmlOverride;
      let pageUrl = pageUrlOverride || liveTab?.url || "";
      if (typeof pageHtml !== "string") {
        try {
          const evalRes = await chromeApi.debugger.sendCommand({ tabId: session.tabId }, "Runtime.evaluate", {
            expression: `({ html: document.documentElement ? document.documentElement.outerHTML : "", pageUrl: window.location.href })`,
            returnByValue: true,
          });
          pageHtml = evalRes?.result?.value?.html || "";
          pageUrl = evalRes?.result?.value?.pageUrl || pageUrl;
        } catch (err) {
          session.status = ASSISTED_STATES.PAUSED;
          session.debuggerAttached = false;
          session.lastError = `Failed reading Tab #${session.tabId}: ${err instanceof Error ? err.message : String(err)}`;
          await saveSession(session);
          return { ok: false, error: session.lastError, session };
        }
      } else if (!isFixtureTest) {
        // Reject manually supplied HTML through the live verification pathway
        return {
          ok: false,
          error: "Manually supplied HTML cannot be used in live verification mode.",
          session,
        };
      }

      // Verify Google search URL, domain, query identity, and pagination sequence
      const pageIdCheck = validateGoogleSearchPageIdentity({
        pageUrl,
        expectedGoogleDomain: session.locationConfig.googleDomain,
        expectedKeyword: currentTask.keyword,
        expectedPageNumber: session.currentPageNumber,
        seenStartOffsets: session.seenStartOffsets || [],
        accumulatedOrganicCount: session.checkedResults || 0,
      });
      if (!pageIdCheck.ok) {
        if (pageIdCheck.blocked) {
          session.status = ASSISTED_STATES.CAPTCHA_PAUSED;
          session.lastError = pageIdCheck.error;
          await saveSession(session);
          return { ok: false, captchaPaused: true, error: pageIdCheck.error, session };
        }
        session.lastError = pageIdCheck.error;
        await saveSession(session);
        return { ok: false, error: pageIdCheck.error, session };
      }

      const parsed = parseGoogleSerpHtml({ html: pageHtml, pageUrl });
      if (parsed.blocked) {
        session.status = ASSISTED_STATES.CAPTCHA_PAUSED;
        session.lastError = parsed.blockReason || "CAPTCHA or unusual traffic detected.";
        session.manualInstruction =
          "Google displayed a CAPTCHA or traffic warning. No automatic retry will run. Preserve completed results; resolve access manually before resuming.";
        await saveSession(session);
        return { ok: false, captchaPaused: true, error: session.lastError, session };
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
        session.lastError = googleFooter.error || googleFooter.warning || "Google location mismatch/unavailable on search page.";
        session.locationStatusLabel = `${googleFooter.status}: ${session.lastError}`;
        await saveSession(session);
        return { ok: false, error: session.lastError, session };
      }

      session.locationStatusLabel = `GPS verified / ${googleFooter.detectedLocation} (${googleFooter.locationSourceType})`;
      if (locationController?.recordLiveCheckVerification) {
        await locationController.recordLiveCheckVerification({
          tabId: session.tabId,
          pageUrl,
          gpsCheck,
          googleFooterCheck: googleFooter,
        });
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
          const sr = await clientStorage.saveResultsBatch([{ ...resultRec, recordKey: resultRec.resultId }]);
          if (!sr?.ok) {
            session.status = ASSISTED_STATES.RECOVERY_REQUIRED;
            session.lastError = sr?.error || "Failed saving keyword result to clientStorage.";
            await saveSession(session);
            return { ok: false, persistenceFailed: true, error: session.lastError, session };
          }
        }
        if (historyStorage?.saveRankingHistoryBatch) {
          const hr = await historyStorage.saveRankingHistoryBatch([resultRec]);
          if (!hr?.ok) {
            session.status = ASSISTED_STATES.RECOVERY_REQUIRED;
            session.lastError = hr?.error || "Failed saving keyword result to historyStorage.";
            await saveSession(session);
            return { ok: false, persistenceFailed: true, error: session.lastError, session };
          }
        }

        const sheetRes = await prepareSheetPreviewForTask(session, currentTask);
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
    });
  }

  async function skipKeyword() {
    return withActionLock(async () => {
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
    return withActionLock(async () => {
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
    return withActionLock(async () => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      if (session.status === ASSISTED_STATES.CAPTCHA_PAUSED) {
        return { ok: true, session };
      }
      session.status = ASSISTED_STATES.PAUSED;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    });
  }

  async function resumeSession() {
    return withActionLock(async () => {
      const session = await loadSession();
      if (!session) return { ok: false, error: "No active sequential assisted session." };
      if (session.tabId === null || session.tabId === undefined) {
        session.status = ASSISTED_STATES.AWAITING_TAB;
        await saveSession(session);
        return { ok: false, error: "Attach an eligible Google Search tab before resuming.", session };
      }
      const gpsCheck = await verifyBrowserGeolocation({
        tabId: session.tabId,
        expectedLatitude: session.locationConfig.latitude,
        expectedLongitude: session.locationConfig.longitude,
        chromeApi,
      });
      if (gpsCheck.state !== LOCATION_STATES.GPS_VERIFIED) {
        return { ok: false, error: gpsCheck.lastError || `GPS check returned '${gpsCheck.state}'.`, session };
      }
      if (searchLock && !searchLock.owner) searchLock.owner = "assisted";
      session.status = ASSISTED_STATES.AWAITING_USER_SEARCH;
      session.browserGpsStatus = gpsCheck.state;
      session.reportedCoords = gpsCheck.reportedCoords || null;
      session.lastError = null;
      session.locationStatusLabel = `GPS verified (${gpsCheck.reportedCoords?.latitude}, ${gpsCheck.reportedCoords?.longitude})`;
      session.updatedAt = new Date().toISOString();
      await saveSession(session);
      return { ok: true, session };
    });
  }

  async function stopSession() {
    return withActionLock(async () => {
      const session = await loadSession();
      if (!session) return { ok: true, session: null };
      session.status = ASSISTED_STATES.STOPPED;
      session.updatedAt = new Date().toISOString();
      releaseSearchLock();
      await saveSession(session);
      return { ok: true, session };
    });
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

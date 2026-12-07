import { TASK_STATUSES } from "../modules/jobs/job-state.js";
import { parseKeywordTextInput } from "../modules/jobs/keyword-queue.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const PREFS_STORAGE_KEY = "dm_simplified_prefs";

const authBadgeEl = document.getElementById("sp-auth-badge");
const connectBtn = document.getElementById("btn-sp-connect");
const disconnectBtn = document.getElementById("btn-sp-disconnect");
const sheetUrlInput = document.getElementById("sp-sheet-url");
const loadSheetBtn = document.getElementById("btn-sp-load-sheet");
const worksheetSelect = document.getElementById("sp-worksheet-select");
const kwStatusEl = document.getElementById("sp-kw-status");
const depthBadgeEl = document.getElementById("sp-depth-badge");

const colKwInput = document.getElementById("sp-col-kw");
const colSerpInput = document.getElementById("sp-col-serp");
const colDateInput = document.getElementById("sp-col-date");
const subsetSelect = document.getElementById("sp-subset-select");
const sheetModeSelect = document.getElementById("sp-sheet-mode");
const customKwWrap = document.getElementById("sp-custom-kw-wrap");
const customKwInput = document.getElementById("sp-custom-kw");
const autoSheetChk = document.getElementById("sp-auto-sheet");
const enableWriteBtn = document.getElementById("btn-sp-enable-write");
const sandboxIdInput = document.getElementById("sp-sandbox-id");
const registerSandboxBtn = document.getElementById("btn-sp-register-sandbox");

const domainInput = document.getElementById("sp-domain");
const depthSelect = document.getElementById("sp-depth");
const intendedLocationInput = document.getElementById("sp-intended-location");
const confirmGsLocChk = document.getElementById("sp-confirm-gs-loc");
const googleLocEl = document.getElementById("sp-google-loc");

const tabSelect = document.getElementById("sp-tab-select");
const refreshTabsBtn = document.getElementById("btn-sp-refresh-tabs");
const attachTabBtn = document.getElementById("btn-sp-attach-tab");
const bannerEl = document.getElementById("sp-banner");

const startBtn = document.getElementById("btn-sp-start");
const contextualActionsEl = document.getElementById("sp-contextual-actions");
const searchKwBtn = document.getElementById("btn-sp-search-kw");
const inspectBtn = document.getElementById("btn-sp-inspect");
const nextBtn = document.getElementById("btn-sp-next");
const skipBtn = document.getElementById("btn-sp-skip");
const pauseBtn = document.getElementById("btn-sp-pause");
const resumeBtn = document.getElementById("btn-sp-resume");
const stopBtn = document.getElementById("btn-sp-stop");

const progressCountsEl = document.getElementById("sp-progress-counts");
const progressPctEl = document.getElementById("sp-progress-pct");
const progressFillEl = document.getElementById("sp-progress-fill");
const curKwEl = document.getElementById("sp-cur-kw");
const curRankEl = document.getElementById("sp-cur-rank");
const curUrlEl = document.getElementById("sp-cur-url");
const sheetStatusEl = document.getElementById("sp-sheet-status");
const approveSheetBtn = document.getElementById("btn-sp-approve-sheet");
const recentCountEl = document.getElementById("sp-recent-count");
const recentTbody = document.getElementById("sp-recent-tbody");

let loadedSheetResult = null;
let loadedWorksheets = [];
let loadedKeywords = [];
let reportingDateValue = new Date().toISOString().slice(0, 10);
let activeSession = null;
let inFlightOp = null;
let writeAccessEnabled = false;

function setBanner(type, text) {
  if (!text) {
    bannerEl.className = "sp-banner hidden";
    bannerEl.textContent = "";
    return;
  }
  bannerEl.className = `sp-banner sp-banner-${type || "info"}`;
  bannerEl.textContent = text;
}

async function savePrefs() {
  const prefs = {
    sheetUrl: sheetUrlInput.value.trim(),
    worksheetId: worksheetSelect.value || "",
    worksheetName: worksheetSelect.options[worksheetSelect.selectedIndex]?.textContent || "",
    worksheets: loadedWorksheets,
    loadedKeywords,
    loadedSheetResult: loadedSheetResult
      ? {
          spreadsheetId: loadedSheetResult.spreadsheetId,
          worksheet: loadedSheetResult.worksheet || null,
          preview: loadedSheetResult.preview ? { worksheetName: loadedSheetResult.preview.worksheetName, columnMap: loadedSheetResult.preview.columnMap } : null,
        }
      : null,
    reportingDate: reportingDateValue,
    keywordColumn: colKwInput.value.trim().toUpperCase() || "C",
    serpColumn: colSerpInput.value.trim().toUpperCase() || "G",
    latestDateColumn: colDateInput.value.trim().toUpperCase() || "H",
    targetDomain: domainInput.value.trim(),
    intendedLocation: intendedLocationInput?.value.trim() || "",
    confirmGsLoc: Boolean(confirmGsLocChk?.checked),
    searchDepth: Number(depthSelect.value) || 50,
    subset: subsetSelect.value || "all",
    sheetMode: sheetModeSelect.value || "dry-run",
    autoUpdateSheet: Boolean(autoSheetChk.checked),
  };
  await chrome.storage.local.set({ [PREFS_STORAGE_KEY]: prefs }).catch(() => {});
}

async function loadPrefs() {
  const res = await chrome.storage.local.get(PREFS_STORAGE_KEY).catch(() => ({}));
  const p = res?.[PREFS_STORAGE_KEY];
  if (!p) return null;
  if (p.sheetUrl) sheetUrlInput.value = p.sheetUrl;
  if (p.keywordColumn) colKwInput.value = p.keywordColumn;
  if (p.serpColumn) colSerpInput.value = p.serpColumn;
  if (p.latestDateColumn) colDateInput.value = p.latestDateColumn;
  if (p.targetDomain) domainInput.value = p.targetDomain;
  if (p.intendedLocation && intendedLocationInput) intendedLocationInput.value = p.intendedLocation;
  if (typeof p.confirmGsLoc === "boolean" && confirmGsLocChk) confirmGsLocChk.checked = p.confirmGsLoc;
  if (p.searchDepth) depthSelect.value = String(p.searchDepth);
  if (p.reportingDate) reportingDateValue = p.reportingDate;
  if (p.subset) subsetSelect.value = p.subset;
  if (p.sheetMode) sheetModeSelect.value = p.sheetMode;
  if (typeof p.autoUpdateSheet === "boolean") autoSheetChk.checked = p.autoUpdateSheet;
  if (Array.isArray(p.worksheets) && p.worksheets.length > 0) {
    loadedWorksheets = p.worksheets;
    worksheetSelect.replaceChildren();
    for (const ws of loadedWorksheets) {
      worksheetSelect.appendChild(new Option(ws.title, ws.sheetId));
    }
    if (p.worksheetId && [...worksheetSelect.options].some((o) => o.value === String(p.worksheetId))) {
      worksheetSelect.value = String(p.worksheetId);
    }
  }
  if (Array.isArray(p.loadedKeywords) && p.loadedKeywords.length > 0) {
    loadedKeywords = p.loadedKeywords;
    kwStatusEl.textContent = `${loadedKeywords.length} keywords loaded`;
  }
  if (p.loadedSheetResult) {
    loadedSheetResult = p.loadedSheetResult;
  }
  customKwWrap.classList.toggle("hidden", subsetSelect.value !== "custom");
  depthBadgeEl.textContent = `Depth: Top ${depthSelect.value}`;
  return p;
}

async function refreshAuthStatus() {
  const res = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.SHEETS_GET_AUTH_STATUS });
  const connected = Boolean(res?.connected || res?.status === "Connected");
  writeAccessEnabled = Boolean(res?.writeAccessEnabled);
  authBadgeEl.textContent = connected ? "Connected" : "Not connected";
  authBadgeEl.className = `sp-pill ${connected ? "sp-pill-ok" : "sp-pill-neutral"}`;
  connectBtn.classList.toggle("hidden", connected);
  disconnectBtn.classList.toggle("hidden", !connected);
  enableWriteBtn.textContent = writeAccessEnabled ? "Disable Write Access" : "Enable Write Access";
  return connected;
}

async function refreshTabs(selectedTabId = null) {
  const res = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_LIST_TABS });
  const prev = selectedTabId ?? tabSelect.value;
  tabSelect.replaceChildren(new Option("Auto-detect active Google tab...", ""));
  for (const t of res?.tabs || []) {
    const tid = t.id ?? t.tabId;
    tabSelect.appendChild(new Option(`Tab #${tid}: ${t.title || t.url}`, String(tid)));
  }
  if (prev && [...tabSelect.options].some((o) => o.value === String(prev))) {
    tabSelect.value = String(prev);
  } else if ((res?.tabs || []).length > 0) {
    const preferredId = res.tabs[0].id ?? res.tabs[0].tabId;
    tabSelect.value = String(preferredId);
  }
}

async function loadSelectedWorksheet(preferredWsId = "") {
  const sheetUrlOrId = sheetUrlInput.value.trim();
  if (!sheetUrlOrId) return;
  const selOpt = worksheetSelect.options[worksheetSelect.selectedIndex];
  const worksheetId = preferredWsId || worksheetSelect.value || "";
  const worksheetName = selOpt?.value ? selOpt.textContent.replace(/\s*\(gid=.*\)$/, "") : "";

  const res = await chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.SHEETS_PREVIEW_AND_READ,
    payload: {
      sheetUrlOrId,
      worksheetId,
      worksheetName,
      columnConfig: {
        keywordColumn: colKwInput.value.trim().toUpperCase() || "C",
        serpColumn: colSerpInput.value.trim().toUpperCase() || "G",
        latestDateColumn: colDateInput.value.trim().toUpperCase() || "H",
      },
    },
  });

  if (!res?.ok) {
    setBanner("error", res?.error || "Could not read keywords from worksheet.");
    return;
  }

  loadedSheetResult = res;
  loadedKeywords = res.importedKeywords || [];
  const p = res.preview;
  if (p?.columnMap) {
    if (p.columnMap.keywordColumn) colKwInput.value = p.columnMap.keywordColumn;
    if (p.columnMap.serpColumn) colSerpInput.value = p.columnMap.serpColumn;
    if (p.columnMap.latestDateColumn) colDateInput.value = p.columnMap.latestDateColumn;
  }
  kwStatusEl.textContent = `${loadedKeywords.length} keywords loaded successfully`;
  setBanner("ok", `${loadedKeywords.length} keywords loaded from '${p?.worksheetName || worksheetName || "Sheet"}'.`);
  await savePrefs();
}

async function loadSpreadsheet(preferredWsId = "") {
  const sheetUrlOrId = sheetUrlInput.value.trim();
  if (!sheetUrlOrId) {
    return setBanner("error", "Enter a Google Sheet URL first.");
  }
  setBanner("info", "Loading spreadsheet worksheets...");
  const wsRes = await chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.SHEETS_LIST_WORKSHEETS,
    payload: { sheetUrlOrId },
  });
  if (!wsRes?.ok) {
    return setBanner("error", wsRes?.error || "Failed loading Google Sheet.");
  }
  loadedWorksheets = wsRes.worksheets || [];
  worksheetSelect.replaceChildren();
  for (const ws of loadedWorksheets) {
    worksheetSelect.appendChild(new Option(ws.title, ws.sheetId));
  }
  const targetId = preferredWsId || wsRes.urlGid || loadedWorksheets[0]?.sheetId || "";
  if (targetId && [...worksheetSelect.options].some((o) => o.value === String(targetId))) {
    worksheetSelect.value = String(targetId);
  }
  await refreshAuthStatus();
  await loadSelectedWorksheet(worksheetSelect.value);
}

function getSelectedKeywords() {
  const subset = subsetSelect.value;
  if (subset === "custom") {
    return parseKeywordTextInput(customKwInput.value);
  }
  if (subset === "first3") return loadedKeywords.slice(0, 3);
  if (subset === "first5") return loadedKeywords.slice(0, 5);
  return loadedKeywords;
}

function renderSession(session) {
  activeSession = session || null;
  if (!session) {
    progressCountsEl.textContent = "0 / 0 keywords";
    progressPctEl.textContent = "0%";
    progressFillEl.style.width = "0%";
    curKwEl.textContent = "-";
    curRankEl.textContent = "-";
    curUrlEl.textContent = "-";
    sheetStatusEl.textContent = "-";
    googleLocEl.textContent = "";
    approveSheetBtn.classList.add("hidden");
    recentCountEl.textContent = "0";
    recentTbody.replaceChildren();
    startBtn.disabled = Boolean(inFlightOp);
    contextualActionsEl?.classList.add("hidden");
    if (searchKwBtn) searchKwBtn.disabled = true;
    inspectBtn.disabled = true;
    nextBtn.disabled = true;
    skipBtn.disabled = true;
    pauseBtn.disabled = true;
    resumeBtn.disabled = true;
    stopBtn.disabled = !inFlightOp;
    return;
  }

  const queue = session.queue || [];
  const total = queue.length;
  const completed = queue.filter(
    (q) => q.status === TASK_STATUSES.RANKED || q.status === TASK_STATUSES.NOT_FOUND || q.status === TASK_STATUSES.INCOMPLETE_SEARCH
  ).length;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const curTask = queue[session.currentIndex] || null;
  const displayResult =
    typeof session.currentPosition === "number"
      ? { position: session.currentPosition, rankingUrl: session.currentRankingUrl, status: curTask?.status }
      : session.lastCompletedTask || null;

  progressCountsEl.textContent = `${completed} / ${total} keywords`;
  progressPctEl.textContent = `${pct}%`;
  progressFillEl.style.width = `${pct}%`;
  curKwEl.textContent = curTask?.keyword || "-";
  curRankEl.textContent =
    typeof displayResult?.position === "number"
      ? `#${displayResult.position}`
      : displayResult?.status === TASK_STATUSES.NOT_FOUND
        ? "NA"
        : "-";
  curUrlEl.textContent = displayResult?.rankingUrl || "-";
  sheetStatusEl.textContent = session.sheetUpdateStatus || "-";
  googleLocEl.textContent = session.googleDisplayedLocation
    ? `Google page location: ${session.googleDisplayedLocation}`
    : "";

  const st = session.status || "Idle";
  const isFinished = st === "Completed" || st === "Stopped";
  const isPaused = st === "Paused" || st.includes("CAPTCHA") || st === "Recovery required";
  const isReadyNext = st === "Target website found" || st === "Keyword completed";
  const isAwaiting = st === "Awaiting search / page inspection" || st === "Awaiting search tab attachment";
  const busy = Boolean(inFlightOp);

  startBtn.disabled = busy || (!isFinished && st !== "Idle");
  const showManualFallback = !isFinished && st !== "Idle" && session.unattendedAuthorized !== true;
  contextualActionsEl?.classList.toggle("hidden", !showManualFallback);
  if (searchKwBtn) {
    searchKwBtn.disabled = busy || !isAwaiting;
    searchKwBtn.textContent = curTask?.keyword ? `Search: ${curTask.keyword}` : "Search Current Keyword";
  }
  attachTabBtn.disabled = busy || isFinished;
  inspectBtn.disabled = busy || !isAwaiting || !session.tabId;
  nextBtn.disabled = busy || !isReadyNext;
  skipBtn.disabled = busy || isFinished || st === "Idle";
  pauseBtn.disabled = busy || (!isAwaiting && !isReadyNext);
  resumeBtn.disabled = busy || !isPaused;
  stopBtn.disabled = isFinished && !busy;

  const pendingPreview = curTask?.pendingPreview || null;
  const canApproveSandbox = Boolean(pendingPreview?.planFingerprint && sheetModeSelect.value === "sandbox");
  approveSheetBtn.classList.toggle("hidden", !canApproveSandbox);
  approveSheetBtn.disabled = busy || !canApproveSandbox;

  const finishedRows = queue.filter((q) => q.status !== TASK_STATUSES.PENDING);
  recentCountEl.textContent = String(finishedRows.length);
  recentTbody.replaceChildren();
  for (const r of finishedRows.slice().reverse().slice(0, 20)) {
    const tr = document.createElement("tr");
    const posText = typeof r.position === "number" ? `#${r.position}` : r.status === TASK_STATUSES.NOT_FOUND ? "NA" : "Skipped";
    for (const val of [r.keyword, posText, r.rankingUrl || "-", r.sheetUpdateStatus || "-"]) {
      const td = document.createElement("td");
      td.textContent = val;
      td.title = val;
      tr.appendChild(td);
    }
    recentTbody.appendChild(tr);
  }

  if (session.tabId && [...tabSelect.options].some((o) => o.value === String(session.tabId))) {
    tabSelect.value = String(session.tabId);
  }

  if (session.lastError) setBanner("error", session.lastError);
  else if (session.manualInstruction) setBanner("info", session.manualInstruction);
  else if (session.authorizationNotice) setBanner("info", session.authorizationNotice);
}

async function runAction(label, fn) {
  if (inFlightOp) return;
  inFlightOp = label;
  renderSession(activeSession);
  try {
    await fn();
  } finally {
    inFlightOp = null;
    renderSession(activeSession);
  }
}

connectBtn.addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.SHEETS_CONNECT });
  await refreshAuthStatus();
  setBanner(res?.ok ? "ok" : "error", res?.ok ? "Google account connected." : res?.error || "Connection failed.");
});

disconnectBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.SHEETS_DISCONNECT });
  await refreshAuthStatus();
  setBanner("info", "Google account disconnected.");
});

loadSheetBtn.addEventListener("click", () => loadSpreadsheet());
worksheetSelect.addEventListener("change", () => loadSelectedWorksheet(worksheetSelect.value));
subsetSelect.addEventListener("change", () => {
  customKwWrap.classList.toggle("hidden", subsetSelect.value !== "custom");
  savePrefs();
});
depthSelect.addEventListener("change", () => {
  depthBadgeEl.textContent = `Depth: Top ${depthSelect.value}`;
  savePrefs();
});
domainInput.addEventListener("change", savePrefs);
intendedLocationInput?.addEventListener("change", savePrefs);
confirmGsLocChk?.addEventListener("change", savePrefs);
sheetModeSelect.addEventListener("change", () => {
  savePrefs();
  renderSession(activeSession);
});

enableWriteBtn.addEventListener("click", async () => {
  if (writeAccessEnabled) {
    await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.SHEETS_DISABLE_WRITE });
  } else {
    if (!window.confirm("Enable Google Sheets write access for authorized Sandbox updates?")) return;
    await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.SHEETS_ENABLE_WRITE, payload: { userConfirmed: true } });
  }
  await refreshAuthStatus();
});

registerSandboxBtn.addEventListener("click", async () => {
  const raw = sandboxIdInput.value.trim();
  const m = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/.exec(raw);
  const spreadsheetId = m ? m[1] : raw;
  if (!spreadsheetId) return setBanner("error", "Enter a Sandbox Spreadsheet ID.");
  if (!window.confirm(`Confirm '${spreadsheetId}' is a test/sandbox copy and NOT a live client sheet?`)) return;
  const res = await chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.SHEETS_REGISTER_SANDBOX,
    payload: { spreadsheetId, label: "Side Panel Sandbox", ownerConfirmed: true },
  });
  setBanner(res?.ok ? "ok" : "error", res?.ok ? `Authorized sandbox sheet ${spreadsheetId}.` : res?.error || "Failed.");
});

refreshTabsBtn.addEventListener("click", () => refreshTabs());
attachTabBtn.addEventListener("click", async () => {
  const tabId = Number(tabSelect.value);
  if (!Number.isInteger(tabId) || tabId <= 0) return setBanner("error", "Select an open Google Search tab first.");
  await runAction("Selecting tab", async () => {
    const res = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_ATTACH_TAB, payload: { tabId } });
    if (res?.session) renderSession(res.session);
    if (!res?.ok) setBanner("error", res?.error || "Could not attach tab.");
  });
});

startBtn.addEventListener("click", async () => {
  const keywords = getSelectedKeywords();
  if (keywords.length === 0) return setBanner("error", "Load keywords from Google Sheets or enter custom keywords first.");
  const targetDomain = domainInput.value.trim();
  if (!targetDomain) return setBanner("error", "Enter your target website domain first.");
  const intendedLocation = intendedLocationInput?.value.trim() || "";
  if (intendedLocation && confirmGsLocChk && !confirmGsLocChk.checked) {
    const ok = window.confirm(`Confirm GS Location Changer is set to '${intendedLocation}' before starting?`);
    if (!ok) return;
    confirmGsLocChk.checked = true;
  }
  await savePrefs();

  await runAction("Starting check", async () => {
    const selOpt = worksheetSelect.options[worksheetSelect.selectedIndex];
    const directSheetConfig = loadedSheetResult
      ? {
          sheetUrl: sheetUrlInput.value.trim(),
          spreadsheetId: loadedSheetResult.spreadsheetId,
          worksheetId: worksheetSelect.value || loadedSheetResult.worksheet?.sheetId || "",
          worksheetName: selOpt?.textContent || loadedSheetResult.worksheet?.title || "Sheet1",
          keywordColumn: colKwInput.value.trim().toUpperCase() || "C",
          serpColumn: colSerpInput.value.trim().toUpperCase() || "G",
          latestDateColumn: colDateInput.value.trim().toUpperCase() || "H",
        }
      : null;

    const res = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.ASSISTED_START,
      payload: {
        targetDomain,
        intendedLocation,
        directSheetConfig,
        tabId: tabSelect.value ? Number(tabSelect.value) : null,
        keywords,
        searchDepth: Number(depthSelect.value) || 50,
        reportingDate: reportingDateValue,
        autoUpdateSheet: Boolean(autoSheetChk.checked && directSheetConfig),
        sheetMode: sheetModeSelect.value || "dry-run",
      },
    });
    if (res?.session) renderSession(res.session);
    if (!res?.ok) setBanner("error", res?.error || "Could not start ranking check.");
  });
});

searchKwBtn?.addEventListener("click", async () => {
  await runAction("Opening search", async () => {
    const res = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.ASSISTED_OPEN_KEYWORD_SEARCH,
      payload: { userInitiated: true },
    });
    if (res?.session) renderSession(res.session);
    if (!res?.ok && res?.error) setBanner("error", res.error);
  });
});

inspectBtn.addEventListener("click", async () => {
  await runAction("Inspecting page", async () => {
    const res = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.ASSISTED_INSPECT_PAGE,
      payload: { autoAdvance: true },
    });
    if (res?.session) renderSession(res.session);
    if (!res?.ok && res?.error) setBanner("error", res.error);
  });
});

nextBtn.addEventListener("click", async () => {
  await runAction("Next keyword", async () => {
    const res = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_NEXT_KEYWORD });
    if (res?.session) renderSession(res.session);
    if (!res?.ok && res?.error) setBanner("error", res.error);
  });
});

skipBtn.addEventListener("click", async () => {
  await runAction("Skipping keyword", async () => {
    const res = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_SKIP_KEYWORD });
    if (res?.session) renderSession(res.session);
    if (!res?.ok && res?.error) setBanner("error", res.error);
  });
});

pauseBtn.addEventListener("click", async () => {
  await runAction("Pausing", async () => {
    const res = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_PAUSE });
    if (res?.session) renderSession(res.session);
  });
});

resumeBtn.addEventListener("click", async () => {
  const isRestricted =
    activeSession?.status === "Search Blocked (CAPTCHA Paused)" ||
    activeSession?.restrictionStatus === "Search restricted";
  const confirmAccessRestored = isRestricted
    ? window.confirm("Confirm you have resolved the Google CAPTCHA / restriction in Chrome before resuming?")
    : false;
  if (isRestricted && !confirmAccessRestored) return;
  await runAction("Resuming", async () => {
    const res = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.ASSISTED_RESUME,
      payload: { confirmAccessRestored },
    });
    if (res?.session) renderSession(res.session);
    if (!res?.ok && res?.error) setBanner("error", res.error);
  });
});

stopBtn.addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_STOP });
  inFlightOp = null;
  if (res?.session) renderSession(res.session);
  if (res?.ok) setBanner("ok", "Ranking check stopped. Completed results were saved.");
  else if (res?.error) setBanner("error", res.error);
});

approveSheetBtn.addEventListener("click", async () => {
  const curTask = activeSession?.queue?.[activeSession.currentIndex] || null;
  const preview = curTask?.pendingPreview || null;
  if (!activeSession || !curTask || !preview) return;
  await runAction("Updating sheet", async () => {
    const res = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.ASSISTED_APPROVE_SHEET_UPDATE,
      payload: {
        approved: true,
        sessionId: activeSession.sessionId,
        taskId: curTask.taskId,
        planFingerprint: preview.planFingerprint,
        spreadsheetId: preview.spreadsheetId,
        worksheetId: preview.worksheetId,
        reportingDate: preview.reportingDate || activeSession.reportingDate,
        mode: sheetModeSelect.value || "dry-run",
      },
    });
    if (res?.session) renderSession(res.session);
    setBanner(res?.ok ? "ok" : "error", res?.ok ? "Sandbox Google Sheet updated." : res?.error || "Sheet update failed.");
  });
});

if (chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === MESSAGE_TYPES.ASSISTED_SESSION_UPDATED && message.session) {
      renderSession(message.session);
    }
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  const prefs = await loadPrefs();
  const [connected] = await Promise.all([refreshAuthStatus(), refreshTabs()]);
  const statusRes = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_GET_STATUS });
  if (statusRes?.session) renderSession(statusRes.session);
  if (prefs?.sheetUrl && connected && loadedKeywords.length === 0) {
    await loadSpreadsheet(prefs.worksheetId || "");
  }
});


/**
 * Background Service Worker for Digital Minds Rank Checker (Chrome Side Panel MV3).
 * Coordinates Chrome Side Panel behavior, Google OAuth & Sheets read/backup/update,
 * sequential assisted ranking (content script + GS Location Changer), and health checks.
 */

import { createClientStorage } from "../modules/clients/client-storage.js";
import { createHistoryStorage } from "../modules/history/history-storage.js";
import { createSequentialAssistedRunner } from "../modules/jobs/sequential-assisted-runner.js";
import { createActivityLogger, LOG_CATEGORIES } from "../modules/logging/activity-logger.js";
import { createGoogleAuthClient } from "../modules/sheets/google-auth.js";
import { createSheetBackupManager } from "../modules/sheets/sheet-backup-manager.js";
import { createSheetReader } from "../modules/sheets/sheet-reader.js";
import { applyConfirmedSheetSync } from "../modules/sheets/sheet-sync.js";
import { createSheetUpdater } from "../modules/sheets/sheet-updater.js";
import { createSheetsApiClient } from "../modules/sheets/sheets-api-client.js";
import { createSheetsWriteClient } from "../modules/sheets/sheets-write-client.js";
import { createUpdateJournal } from "../modules/sheets/update-journal.js";
import { createStorageClient, STORAGE_KEYS } from "../modules/storage/storage.js";
import { buildHealthReport } from "../utils/health.js";
import { MESSAGE_TYPES } from "../utils/messages.js";

const SANDBOX_REGISTRY_KEY = "dm_trusted_sandbox_sheets";
const SERVICES_CACHE = new WeakMap();

function getOrCreateServices(chromeApi = globalThis.chrome, { fetchImpl = globalThis.fetch } = {}) {
  const useCache = fetchImpl === globalThis.fetch && chromeApi && typeof chromeApi === "object";
  if (useCache && SERVICES_CACHE.has(chromeApi)) {
    return SERVICES_CACHE.get(chromeApi);
  }
  const storage = createStorageClient(chromeApi.storage.local);
  const clientStorage = createClientStorage({ storageClient: storage });
  const historyStorage = createHistoryStorage({ storageClient: storage });
  const activityLogger = createActivityLogger({ storageClient: storage });

  const googleAuthClient = createGoogleAuthClient({
    identityApi: chromeApi?.identity,
    runtimeApi: chromeApi?.runtime,
    storageClient: storage,
  });
  const sheetsApiClient = createSheetsApiClient({ authClient: googleAuthClient, fetchImpl });
  const sheetReader = createSheetReader({ sheetsApiClient, clientStorage });
  const sheetBackupManager = createSheetBackupManager({ sheetsApiClient, storageClient: storage });
  const updateJournal = createUpdateJournal({ clientStorage });

  async function loadTrustedSandboxList() {
    const res = await storage.get(SANDBOX_REGISTRY_KEY);
    return Array.isArray(res?.[SANDBOX_REGISTRY_KEY]) ? res[SANDBOX_REGISTRY_KEY] : [];
  }

  const sheetsWriteClient = createSheetsWriteClient({
    authClient: googleAuthClient,
    fetchImpl,
    sandboxAllowlist: [],
    loadTrustedSandboxAllowlist: async () => {
      const list = await loadTrustedSandboxList();
      return list.map((entry) => entry?.spreadsheetId).filter(Boolean);
    },
    productionWritesEnabled: false,
  });

  const sheetUpdater = createSheetUpdater({
    authClient: googleAuthClient,
    sheetReader,
    sheetsApiClient,
    sheetsWriteClient,
    backupManager: sheetBackupManager,
    updateJournal,
    clientStorage,
  });

  const searchLock = { owner: null };
  const sequentialAssistedRunner = createSequentialAssistedRunner({
    chromeApi,
    storageClient: storage,
    clientStorage,
    historyStorage,
    sheetUpdater,
    sheetBackupManager,
    searchLock,
    fetchImpl,
  });

  const services = {
    storage,
    clientStorage,
    activityLogger,
    googleAuthClient,
    sheetReader,
    sheetBackupManager,
    sheetUpdater,
    loadTrustedSandboxList,
    sequentialAssistedRunner,
  };
  if (useCache) {
    SERVICES_CACHE.set(chromeApi, services);
  }
  return services;
}

export async function handleRuntimeMessage(message, _sender, chromeApi = globalThis.chrome, options = {}) {
  if (!message || typeof message.type !== "string") {
    return { ok: false, error: "Invalid message payload." };
  }

  const {
    storage,
    clientStorage,
    activityLogger,
    googleAuthClient,
    sheetReader,
    sheetBackupManager,
    sheetUpdater,
    loadTrustedSandboxList,
    sequentialAssistedRunner,
  } = getOrCreateServices(chromeApi, options);

  switch (message.type) {
    case MESSAGE_TYPES.HEALTH_CHECK: {
      const selfTest = await storage.pingStorage();
      return buildHealthReport({
        version: chromeApi.runtime.getManifest().version,
        storageOk: selfTest.ok,
      });
    }

    case MESSAGE_TYPES.STORAGE_SELF_TEST:
      return storage.pingStorage();

    case MESSAGE_TYPES.ASSISTED_GET_STATUS:
      return sequentialAssistedRunner.getStatus();

    case MESSAGE_TYPES.ASSISTED_START: {
      const p = message.payload || {};
      return sequentialAssistedRunner.startSession({
        ...p,
        autoStart: p.autoStart !== false,
      });
    }

    case MESSAGE_TYPES.ASSISTED_LIST_TABS:
      return sequentialAssistedRunner.listEligibleSearchTabs();

    case MESSAGE_TYPES.ASSISTED_ATTACH_TAB:
      return sequentialAssistedRunner.attachSearchTab(message.payload || {});

    case MESSAGE_TYPES.ASSISTED_OPEN_KEYWORD_SEARCH:
      return sequentialAssistedRunner.openKeywordSearch(message.payload || { userInitiated: true });

    case MESSAGE_TYPES.ASSISTED_RUN_UNATTENDED:
      return sequentialAssistedRunner.runUnattendedLoop(message.payload || {});

    case MESSAGE_TYPES.ASSISTED_INSPECT_PAGE: {
      const p = message.payload || {};
      if (
        (p.htmlOverride !== undefined && p.htmlOverride !== null) ||
        (p.pageUrlOverride !== undefined && p.pageUrlOverride !== null) ||
        p.isFixtureTest === true
      ) {
        return { ok: false, error: "Fixture/manual HTML overrides are not permitted in runtime assisted inspection." };
      }
      return sequentialAssistedRunner.inspectCurrentTabPage({ autoAdvance: Boolean(p.autoAdvance) });
    }

    case MESSAGE_TYPES.ASSISTED_NEXT_KEYWORD:
      return sequentialAssistedRunner.nextKeyword();

    case MESSAGE_TYPES.ASSISTED_SKIP_KEYWORD:
      return sequentialAssistedRunner.skipKeyword();

    case MESSAGE_TYPES.ASSISTED_APPROVE_SHEET_UPDATE:
      return sequentialAssistedRunner.approveSheetUpdate(message.payload || {});

    case MESSAGE_TYPES.ASSISTED_PAUSE:
      return sequentialAssistedRunner.pauseSession();

    case MESSAGE_TYPES.ASSISTED_RESUME: {
      const p = message.payload || {};
      return sequentialAssistedRunner.resumeSession({
        ...p,
        autoResume: p.autoResume !== false,
      });
    }

    case MESSAGE_TYPES.ASSISTED_STOP:
      return sequentialAssistedRunner.stopSession();

    case MESSAGE_TYPES.SHEETS_GET_AUTH_STATUS:
      return googleAuthClient.getStatus();

    case MESSAGE_TYPES.SHEETS_CONNECT:
      return googleAuthClient.connect();

    case MESSAGE_TYPES.SHEETS_DISCONNECT:
      return googleAuthClient.disconnect();

    case MESSAGE_TYPES.SHEETS_TEST_CONNECTION:
      return googleAuthClient.testConnection({
        spreadsheetId: message.payload?.spreadsheetId || "",
      });

    case MESSAGE_TYPES.SHEETS_LIST_WORKSHEETS:
      return sheetReader.listWorksheets({
        sheetUrlOrId: message.payload?.sheetUrlOrId || "",
      });

    case MESSAGE_TYPES.SHEETS_PREVIEW_AND_READ: {
      const p = message.payload || {};
      const client = p.clientId && p.clientId !== "__direct_session__" ? await clientStorage.getClient(p.clientId) : null;
      return sheetReader.readAndAnalyzeSheet({
        clientId: p.clientId || "__direct_session__",
        locationId: p.locationId || null,
        sheetUrlOrId: p.sheetUrlOrId || client?.sheetConfig?.sheetUrl || client?.sheetConfig?.spreadsheetId || "",
        worksheetId: p.worksheetId ?? client?.sheetConfig?.worksheetId ?? "",
        worksheetName: p.worksheetName ?? client?.sheetConfig?.worksheetName ?? "",
        columnConfig: p.columnConfig || client?.sheetConfig || {},
        excludedRowNumbers: p.excludedRowNumbers || [],
      });
    }

    case MESSAGE_TYPES.SHEETS_APPLY_CONFIRMED_SYNC:
      return applyConfirmedSheetSync({
        clientStorage,
        clientId: message.payload?.clientId,
        incomingKeywords: message.payload?.incomingKeywords || [],
        snapshot: message.payload?.snapshot,
        confirmed: Boolean(message.payload?.confirmed),
      });

    case MESSAGE_TYPES.SHEETS_ENABLE_WRITE:
      return googleAuthClient.enableWriteAccess({
        userConfirmed: Boolean(message.payload?.userConfirmed),
      });

    case MESSAGE_TYPES.SHEETS_DISABLE_WRITE:
      return googleAuthClient.disableWriteAccess();

    case MESSAGE_TYPES.SHEETS_BACKUP_CREATE: {
      const p = message.payload || {};
      return sheetBackupManager.createAndVerifyBackup({
        clientId: p.clientId,
        spreadsheetId: p.spreadsheetId,
        worksheetId: p.worksheetId,
        worksheetName: p.worksheetName,
        jobId: p.jobId || null,
        approvedPlanFingerprint: p.approvedPlanFingerprint || null,
        preWriteSnapshotFingerprint: p.preWriteSnapshotFingerprint || null,
      });
    }

    case MESSAGE_TYPES.SHEETS_BACKUP_LIST:
      return {
        ok: true,
        backups: await sheetBackupManager.listBackupsForClient(message.payload?.clientId),
      };

    case MESSAGE_TYPES.SHEETS_UPDATE_PREVIEW: {
      const p = message.payload || {};
      const clientJobs = p.clientId ? await clientStorage.listJobsByClient(p.clientId) : [];
      const job = p.job || clientJobs.find((j) => j.jobId === p.jobId) || clientJobs[0];
      const allClientResults = p.clientId ? await clientStorage.listResultsByClient(p.clientId) : [];
      const tasks = p.tasks || (job ? allClientResults.filter((r) => r.jobId === job.jobId) : []);
      return sheetUpdater.generatePreview({
        clientId: p.clientId,
        locationId: p.locationId || null,
        job,
        tasks,
        reportingDate: p.reportingDate || new Date().toISOString().slice(0, 10),
        explicitHeaderLabel: p.explicitHeaderLabel || "",
        backupId: p.backupId || null,
        directSheetConfig: p.directSheetConfig || null,
      });
    }

    case MESSAGE_TYPES.SHEETS_UPDATE_EXECUTE: {
      const p = message.payload || {};
      return sheetUpdater.executeApprovedUpdate({
        clientId: p.clientId,
        locationId: p.locationId || null,
        job: p.job,
        tasks: p.tasks || [],
        approvedPreview: p.approvedPreview,
        approvalConfirmation: Boolean(p.approvalConfirmation),
        backupId: p.backupId,
        reportingDate: p.reportingDate,
        explicitHeaderLabel: p.explicitHeaderLabel || "",
        mode: p.mode || "dry-run",
        dryRun: p.mode === "dry-run" || p.dryRun === true,
        productionApproved: Boolean(p.productionApproved),
        directSheetConfig: p.directSheetConfig || null,
      });
    }

    case MESSAGE_TYPES.SHEETS_UPDATE_JOURNAL_LIST:
      return {
        ok: true,
        journal: await clientStorage.listUpdateJournalByClient(message.payload?.clientId),
      };

    case MESSAGE_TYPES.SHEETS_REGISTER_SANDBOX: {
      const p = message.payload || {};
      if (p.ownerConfirmed !== true) {
        return {
          ok: false,
          error: "Explicit owner confirmation (ownerConfirmed: true) is required to register a sandbox spreadsheet.",
        };
      }
      const sid = String(p.spreadsheetId || "").trim();
      if (!sid || !/^[a-zA-Z0-9-_]{10,}$/.test(sid)) {
        return { ok: false, error: "Valid Google Spreadsheet ID is required to register a sandbox sheet." };
      }
      const list = await loadTrustedSandboxList();
      const filtered = list.filter((e) => e?.spreadsheetId !== sid);
      const entry = {
        spreadsheetId: sid,
        label: String(p.label || "Authorized Sandbox Sheet").trim(),
        registeredAt: new Date().toISOString(),
      };
      const next = [entry, ...filtered];
      await storage.set({ [SANDBOX_REGISTRY_KEY]: next });
      await activityLogger.logEvent({
        category: LOG_CATEGORIES.SHEET_SYNC,
        level: "info",
        message: `Registered trusted sandbox spreadsheet '${sid}'.`,
      });
      return { ok: true, entry, sandboxSheets: next };
    }

    case MESSAGE_TYPES.SHEETS_LIST_SANDBOX: {
      const list = await loadTrustedSandboxList();
      return { ok: true, sandboxSheets: list };
    }

    case MESSAGE_TYPES.SHEETS_BACKUP_RESTORE: {
      const p = message.payload || {};
      const bkp = await sheetBackupManager.getBackup(p.backupId);
      const journalList = bkp?.clientId ? await clientStorage.listUpdateJournalByClient(bkp.clientId) : [];
      const operationEntry =
        (p.operationId && journalList.find((j) => j.operationId === p.operationId)) ||
        journalList.find((j) => j.backupId === p.backupId) ||
        null;
      const res = await sheetBackupManager.restoreFromBackup({
        backupRecord: bkp,
        operationEntry,
        writeClient: sheetUpdater.sheetsWriteClient,
        mode: p.mode || "sandbox",
        confirmed: Boolean(p.confirmed),
      });
      return res;
    }

    default:
      return { ok: false, error: `Unknown message type: ${message.type}` };
  }
}

if (typeof chrome !== "undefined" && chrome.runtime) {
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
  if (chrome.action?.onClicked && chrome.sidePanel?.open) {
    chrome.action.onClicked.addListener((tab) => {
      if (tab?.windowId !== undefined) {
        chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
      }
    });
  }
  chrome.runtime.onInstalled.addListener(async (details) => {
    try {
      if (chrome.sidePanel?.setPanelBehavior) {
        await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
      }
      const storage = createStorageClient(chrome.storage.local);
      await storage.set({
        [STORAGE_KEYS.EXTENSION_META]: {
          installedAt: new Date().toISOString(),
          reason: details.reason,
          version: chrome.runtime.getManifest().version,
        },
      });
    } catch (error) {
      console.error("Failed to initialize extension metadata:", error);
    }
  });

  if (chrome.tabs?.onUpdated) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (changeInfo?.status !== "complete") return;
      const { sequentialAssistedRunner } = getOrCreateServices(chrome);
      sequentialAssistedRunner
        .handleTabNavigationComplete({ tabId, url: tab?.url || changeInfo?.url || "" })
        .then((res) => {
          if (res?.session && !res?.ignored && chrome.runtime?.sendMessage) {
            chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_SESSION_UPDATED, session: res.session }).catch(() => {});
          }
        })
        .catch(() => {});
    });
  }

  if (chrome.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => {
      const { sequentialAssistedRunner } = getOrCreateServices(chrome);
      sequentialAssistedRunner
        .handleTabRemoved({ tabId })
        .then((res) => {
          if (res?.session && !res?.ignored && chrome.runtime?.sendMessage) {
            chrome.runtime.sendMessage({ type: MESSAGE_TYPES.ASSISTED_SESSION_UPDATED, session: res.session }).catch(() => {});
          }
        })
        .catch(() => {});
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleRuntimeMessage(message, sender, chrome)
      .then((response) => sendResponse(response))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return true;
  });
}

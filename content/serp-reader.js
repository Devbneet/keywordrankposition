/**
 * Minimal MV3 content script for Digital Minds Rank Tracker.
 * Reads the currently loaded permitted Google Search page DOM when explicitly
 * requested by the extension's background service worker.
 * Never initiates automated searches, never modifies page state, and never
 * accesses unrelated pages or cookies.
 */
(() => {
  if (globalThis.__dmSerpReaderRegistered) return;
  globalThis.__dmSerpReaderRegistered = true;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "DM_READ_SERP_PAGE") {
      return false;
    }
    try {
      const html = document.documentElement ? document.documentElement.outerHTML : "";
      const pageUrl = window.location.href;
      const title = document.title || "";
      const readyState = document.readyState || "complete";
      const navigationStartMs = typeof performance !== "undefined" ? performance.timeOrigin : null;
      sendResponse({ ok: true, html, pageUrl, title, readyState, navigationStartMs });
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  });
})();


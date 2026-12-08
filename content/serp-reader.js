/**
 * Minimal MV3 content script for Digital Minds Rank Checker.
 * Reads the currently loaded permitted search page DOM when explicitly
 * requested by the background service worker, using rendered DOM extraction
 * via window.serpParser when available.
 * Never initiates automated searches, never modifies page state, and never
 * accesses unrelated pages or cookies.
 */
(() => {
  if (globalThis.__dmSerpReaderRegistered) return;
  globalThis.__dmSerpReaderRegistered = true;

  function hasResultsRoot() {
    return Boolean(
      document.querySelector("#rso") ||
        document.querySelector("#search") ||
        document.querySelector("#center_col") ||
        document.querySelector("div.g") ||
        document.querySelector("div.MjjYud") ||
        document.querySelector("#topstuff") ||
        document.querySelector("#captcha-form") ||
        document.querySelector("form#challenge-form")
    );
  }

  function waitForDomReady(maxWaitMs = 4000) {
    if (hasResultsRoot() || document.readyState === "complete") {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const start = Date.now();
      const timer = setInterval(() => {
        if (hasResultsRoot() || Date.now() - start >= maxWaitMs) {
          clearInterval(timer);
          resolve();
        }
      }, 200);
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "DM_READ_SERP_PAGE") {
      return false;
    }
    (async () => {
      try {
        await waitForDomReady(message.timeoutMs || 4000);
        const html = document.documentElement ? document.documentElement.outerHTML : "";
        const pageUrl = window.location.href;
        const title = document.title || "";
        const readyState = document.readyState || "complete";
        const navigationStartMs = typeof performance !== "undefined" ? performance.timeOrigin : null;

        let renderedExtraction = null;
        if (globalThis.serpParser && typeof globalThis.serpParser.extractOrganicResults === "function") {
          renderedExtraction = globalThis.serpParser.extractOrganicResults(document, {
            keyword: message.keyword || "",
          });
        }

        sendResponse({
          ok: true,
          html,
          pageUrl,
          title,
          readyState,
          navigationStartMs,
          renderedResults: renderedExtraction?.results || null,
          nextPageUrl: renderedExtraction?.nextPageUrl || null,
          debugInfo: renderedExtraction?.debugInfo || null,
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return true;
  });
})();

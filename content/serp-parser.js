/**
 * content/serp-parser.js
 * Rendered DOM-based Google SERP parser adapted from SERPTrack (v1.0.3).
 * Extracts genuine standalone organic website listings while excluding AI Overviews,
 * sponsored ads, local packs, PAA, video/image/news carousels, shopping, knowledge panels,
 * sitelinks, hidden headings, and third-party browser extension overlays.
 * Attaches to window.serpParser for content/serp-reader.js.
 */

(function () {
  "use strict";

  const TRACKING_PARAMS = new Set([
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "gclid",
    "fbclid",
    "msclkid",
    "ref",
    "source",
    "ved",
    "usg",
    "ei",
    "sa",
    "sqi",
    "dpr",
  ]);

  const EXCLUDED_SELECTORS = [
    // AI Overviews
    "#m-x-content",
    "#m-x-root",
    "#ai-overview",
    "#aic",
    ".M8OgIe",
    ".Kevs9",
    ".ai-overview",
    'div[jsname="dvXlsc"]',
    '[data-testid="ai-overview"]',
    '[data-module-type="ai-overview"]',
    '[data-async-context*="ai_overview"]',
    '[data-rl="ai_overview"]',
    "[data-sge]",
    '[data-attrid="sge"]',
    '[data-attrid*="generative"]',
    '[data-attrid*="ai_overview"]',
    '[data-attrid*="ai-overview"]',
    '[aria-label*="AI Overview"]',
    '[aria-label*="AI overview"]',
    '[aria-label*="AI-generated"]',
    // Non-result areas & hidden elements
    "#rhs",
    "#taw",
    "#botstuff",
    '[aria-hidden="true"]',
    "[hidden]",
    // Ads / Sponsored
    "#tads",
    "#tadsb",
    "#bottomads",
    "[data-text-ad]",
    '[aria-label="Ads"]',
    '[aria-label="Sponsored"]',
    '[aria-label*="Sponsored"]',
    '[aria-label*="Advertisement"]',
    ".uEierd",
    "[data-ad-slot]",
    ".commercial-unit-desktop-top",
    ".commercial-unit-desktop-rhs",
    // Local Map Pack
    "#lu_map",
    ".VkpGBb",
    ".local-pack",
    ".aeprdc",
    "[data-local-attribute]",
    'div[data-entityid*="local"]',
    ".rllt__link",
    '[aria-label*="Places"]',
    '[aria-label*="Local results"]',
    '[data-attrid*="local_pack"]',
    // People Also Ask / Related Questions
    ".related-question-pair",
    "div[data-initq]",
    "[data-q]",
    'div[jsname="yEVEwb"]',
    'div[jsname="Cpkphb"]',
    "div.cbp4De",
    ".exp-c",
    'div[jscontroller="ABbfub"]',
    '[aria-label*="People also ask"]',
    '[aria-label*="People Also Ask"]',
    '[aria-label*="Related questions"]',
    '[data-attrid*="people_also_ask"]',
    // Image, Video, News, Forum Carousels
    "g-scrolling-carousel",
    "g-section-with-header",
    "video-voyager",
    "#videobox",
    "#imagebox_bigimages",
    '[aria-label*="Top stories"]',
    '[aria-label*="Top Stories"]',
    '[aria-label*="Short videos"]',
    '[aria-label*="Videos"]',
    '[aria-label*="Images"]',
    '[aria-label*="Discussions and forums"]',
    '[aria-label*="Perspectives"]',
    '[aria-label*="Things to know"]',
    '[aria-label*="Popular products"]',
    '[aria-label*="Shopping"]',
    '[aria-label*="Related searches"]',
    '[aria-label*="What people are saying"]',
    '[data-attrid*="top_stories"]',
    '[data-attrid*="short_video"]',
    'div[data-attrid*="image"]',
    'div[data-attrid*="video"]',
    'div[data-attrid*="news"]',
    'div[data-attrid*="forum"]',
    "div.ou4Vhd",
    // Shopping / Knowledge Panels
    "#kp-wp-tab-overview",
    '[data-attrid*="knowledge"]',
    ".cu-container",
    ".pla-unit",
    "[data-pla]",
    'div[data-attrid*="shopping"]',
    // Sitelinks containers
    "table.jmvtTe",
    "div.HiHjCd",
    "div.usJj9c",
    "div.MSLdpb",
    "ul.sitelinks",
    ".sitelinks",
    ".osl",
    ".jmjoFb",
    ".mslg",
    ".fxvunb",
    '[data-testid="sitelinks"]',
    '[aria-label*="Sitelinks"]',
    '[aria-label*="Site links"]',
    'div[data-hveid*="sitelink"]',
    // Third-party browser extension overlays (e.g., SEOquake)
    '[id*="seoquake"]',
    '[class*="seoquake"]',
    '[class*="sq-"]',
    "[data-seoquake]",
  ];

  const GOOGLE_SEARCH_DOMAINS = [
    "google.com",
    "google.co.uk",
    "google.co.in",
    "google.com.au",
    "google.ca",
    "google.de",
    "google.fr",
    "google.es",
    "google.it",
    "google.co.nz",
    "google.ie",
    "google.com.sg",
    "google.com.mx",
    "google.com.br",
  ];
  const GOOGLE_SERVICE_PREFIXES = [
    "accounts.google.",
    "support.google.",
    "maps.google.",
    "news.google.",
    "translate.google.",
    "policies.google.",
    "shopping.google.",
    "images.google.",
  ];

  function isInsideExcluded(el) {
    if (!el || typeof el.closest !== "function") return true;
    for (const selector of EXCLUDED_SELECTORS) {
      if (el.closest(selector)) {
        return true;
      }
    }
    return false;
  }

  function isRenderedHeading(heading) {
    if (typeof heading.getClientRects === "function" && heading.getClientRects().length === 0) {
      return false;
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(heading);
      if (
        style &&
        (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")
      ) {
        return false;
      }
    }
    return true;
  }

  function isInLabeledAIPanel(heading) {
    const card = heading.closest(".MjjYud") || heading.closest('[role="region"]');
    if (!card) return false;
    const label = card.querySelector("h2") || card.querySelector('[aria-label="AI Overview"]');
    return Boolean(label && /^AI Overview\b/i.test((label.textContent || "").trim()));
  }

  function cleanUrl(href) {
    if (!href || typeof href !== "string") return null;
    const trimmed = href.trim();
    try {
      const relativeRedirect = trimmed.startsWith("/url?");
      if (!relativeRedirect && !/^https?:\/\//i.test(trimmed)) return null;
      const parsed = new URL(trimmed, relativeRedirect ? "https://www.google.com" : undefined);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      const hostname = parsed.hostname.toLowerCase();
      const isSearchHost = GOOGLE_SEARCH_DOMAINS.some(
        (domain) => hostname === domain || hostname === `www.${domain}`
      );
      if (parsed.pathname === "/url" && (relativeRedirect || isSearchHost)) {
        const destination = parsed.searchParams.get("q") || parsed.searchParams.get("url");
        if (!destination || !/^https?:\/\//i.test(destination)) return null;
        const resolved = new URL(destination);
        return ["http:", "https:"].includes(resolved.protocol) ? resolved.href : null;
      }
      return parsed.href;
    } catch {
      return null;
    }
  }

  function isGoogleInternal(url) {
    if (!url) return true;
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (host.includes("seoquake.com") || host.includes("googleadservices.com")) {
        return true;
      }
      if (GOOGLE_SERVICE_PREFIXES.some((prefix) => host.startsWith(prefix))) {
        return true;
      }
      const searchHost = GOOGLE_SEARCH_DOMAINS.some(
        (domain) => host === domain || host === `www.${domain}`
      );
      if (!searchHost) return false;
      return (
        parsed.pathname === "/" ||
        ["/search", "/url", "/preferences", "/sorry", "/advanced_search", "/aclk"].some(
          (path) => parsed.pathname === path || parsed.pathname.startsWith(`${path}/`)
        )
      );
    } catch {
      return true;
    }
  }

  function normalizeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    const trimmed = rawUrl.trim();
    const candidate = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : /^[a-z0-9.-]+(?:\/|$)/i.test(trimmed)
        ? `https://${trimmed}`
        : "";
    const cleaned = cleanUrl(candidate);
    if (!cleaned) return "";

    try {
      const parsed = new URL(cleaned);
      let hostname = parsed.hostname.toLowerCase();
      if (hostname.startsWith("www.")) {
        hostname = hostname.slice(4);
      }
      if (parsed.port) hostname += `:${parsed.port}`;

      let pathname = parsed.pathname;
      if (pathname.length > 1 && pathname.endsWith("/")) {
        pathname = pathname.slice(0, -1);
      }
      if (pathname === "/") {
        pathname = "";
      }

      const searchParams = new URLSearchParams(parsed.search);
      const retainedParams = [];
      for (const [key, value] of searchParams.entries()) {
        const lowerKey = key.toLowerCase();
        if (!TRACKING_PARAMS.has(lowerKey) && !lowerKey.startsWith("utm_")) {
          retainedParams.push([key, value]);
        }
      }
      retainedParams.sort((a, b) => a[0].localeCompare(b[0]));

      let queryString = "";
      if (retainedParams.length > 0) {
        const cleanParams = new URLSearchParams();
        for (const [k, v] of retainedParams) {
          cleanParams.append(k, v);
        }
        queryString = `?${cleanParams.toString()}`;
      }

      return `${hostname}${pathname}${queryString}`;
    } catch {
      return "";
    }
  }

  function parseOrganicHeadings(rootDoc, debugInfo) {
    const results = [];
    const seenNormalized = new Set();
    const countedResultContainers = new Set();
    const roots = ["#rso", "#search", "#center_col"]
      .map((selector) => ({ selector, node: rootDoc.querySelector(selector) }))
      .filter((candidate) => candidate.node);

    if (!roots.length) {
      debugInfo.missingResultsRoot = true;
      return results;
    }

    for (const candidate of roots) {
      const headings = candidate.node.querySelectorAll("h3");
      debugInfo.headingsFound += headings.length;
      debugInfo.rootUsed = candidate.selector;
      for (const heading of headings) {
        if (isInsideExcluded(heading) || isInLabeledAIPanel(heading)) {
          debugInfo.skippedExcluded++;
          continue;
        }
        if (!isRenderedHeading(heading)) {
          debugInfo.skippedHidden++;
          continue;
        }
        const resultContainer = heading.closest(".g");
        if (resultContainer && countedResultContainers.has(resultContainer)) {
          debugInfo.skippedSecondaryLinks++;
          continue;
        }
        const anchor = heading.closest("a") || heading.querySelector("a");
        if (!anchor || isInsideExcluded(anchor)) {
          debugInfo.skippedExcluded++;
          continue;
        }
        const destination = cleanUrl(anchor.href);
        if (!destination || isGoogleInternal(destination)) {
          debugInfo.skippedInternal++;
          continue;
        }
        const normalizedUrl = normalizeUrl(destination);
        if (!normalizedUrl || seenNormalized.has(normalizedUrl)) {
          debugInfo.skippedDuplicates++;
          continue;
        }
        seenNormalized.add(normalizedUrl);
        if (resultContainer) countedResultContainers.add(resultContainer);
        results.push({
          position: results.length + 1,
          url: destination,
          title: (heading.textContent || "").trim(),
          normalizedUrl,
        });
      }
      if (results.length > 0) break;
    }
    return results;
  }

  function extractOrganicResults(doc, options = {}) {
    const rootDoc = doc || document;
    const debugInfo = {
      headingsFound: 0,
      missingResultsRoot: false,
      skippedExcluded: 0,
      skippedInternal: 0,
      skippedDuplicates: 0,
      skippedSecondaryLinks: 0,
      skippedHidden: 0,
      rootUsed: null,
      countingPolicy: "strict-organic-web-v2",
      strategyUsed: "headings-dom-order",
    };

    const results = parseOrganicHeadings(rootDoc, debugInfo);
    results.forEach((item, idx) => {
      item.position = idx + 1;
    });

    const nextAnchor =
      rootDoc.querySelector("#pnnext") ||
      rootDoc.querySelector('a[aria-label="Next page"]') ||
      rootDoc.querySelector('a[aria-label="Next"]');
    const nextPageUrl = nextAnchor?.href || null;

    return {
      results,
      checkedDepth: results.length,
      nextPageUrl,
      debugInfo,
    };
  }

  if (typeof window !== "undefined") {
    window.serpParser = {
      extractOrganicResults,
      isInsideExcluded,
      cleanUrl,
      isGoogleInternal,
      normalizeUrl,
    };
  }
})();


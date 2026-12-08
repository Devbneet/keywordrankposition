/**
 * Calculate organic ranking position, ranking URL, and verified result evidence
 * across one or more parsed SERP pages.
 */

import { isTargetDomainMatch, normalizeUrlForDedupe } from "./domain-matcher.js";
import { RANKING_STATUSES } from "./ranking-state.js";

/**
 * Calculate ranking outcome from parsed SERP pages without fabricating results.
 * Never returns "Not found within verified search depth" (NA) if the requested
 * depth was not checked and end-of-results was not genuinely verified.
 */
export function calculateOrganicRanking({
  pages,
  targetDomain,
  requestedDepth,
  incompleteReason = null,
}) {
  const depth = Number(requestedDepth) || 50;
  const flattened = [];
  const seenUrls = new Set();
  const seenPageUrls = new Set();
  const pageList = Array.isArray(pages) ? pages : [];
  let hasIncompletePage = Boolean(incompleteReason) || pageList.length === 0;
  let lastError = incompleteReason || (pageList.length === 0 ? "No SERP pages were checked." : null);
  let extractedResultsCount = 0;
  let expectedPageNumber = 1;

  for (const page of pageList) {
    if (Number.isInteger(page.pageNumber) && page.pageNumber !== expectedPageNumber) {
      hasIncompletePage = true;
      lastError = `Skipped or out-of-order SERP page: expected page ${expectedPageNumber}, got page ${page.pageNumber}.`;
    }
    expectedPageNumber = (Number.isInteger(page.pageNumber) ? page.pageNumber : expectedPageNumber) + 1;

    if (page.pageUrl) {
      const normPageUrl = normalizeUrlForDedupe(page.pageUrl);
      if (seenPageUrls.has(normPageUrl)) {
        hasIncompletePage = true;
        lastError = `Pagination loop detected: repeated SERP URL '${page.pageUrl}'.`;
        break;
      }
      seenPageUrls.add(normPageUrl);
    }
    if (page.blocked) {
      return {
        status: RANKING_STATUSES.SEARCH_BLOCKED,
        position: null,
        rankingUrl: null,
        checkedResults: flattened.length,
        actualVerifiedDepth: flattened.length,
        extractedResultsCount,
        verifiedPositionsCount: flattened.length,
        uniqueUrlsCount: seenUrls.size,
        requestedDepth: depth,
        verifiedEndOfResults: false,
        resultsTable: flattened,
        errorDetails: page.blockReason || "Google Search access restricted.",
      };
    }

    if (page.parsingError) {
      return {
        status: RANKING_STATUSES.PARSING_ERROR,
        position: null,
        rankingUrl: null,
        checkedResults: flattened.length,
        actualVerifiedDepth: flattened.length,
        extractedResultsCount,
        verifiedPositionsCount: flattened.length,
        uniqueUrlsCount: seenUrls.size,
        requestedDepth: depth,
        verifiedEndOfResults: false,
        resultsTable: flattened,
        errorDetails: page.parsingError,
      };
    }

    if (page.incompleteReason) {
      hasIncompletePage = true;
      lastError = page.incompleteReason;
    }

    const pageItems = page.results || [];
    if (pageItems.length === 0 && !page.confirmedEmpty) {
      hasIncompletePage = true;
      if (!lastError) {
        lastError =
          page.incompleteReason ||
          `Extracted 0 organic results on page ${page.pageNumber || "?"} without confirmed empty SERP.`;
      }
    }
    extractedResultsCount += pageItems.length;
    const inPageUrls = new Set();
    let repeatedFromPreviousPage = 0;
    let newUniqueOnPage = 0;
    for (const item of pageItems) {
      const dedupeKey = normalizeUrlForDedupe(item.url);
      if (inPageUrls.has(dedupeKey)) {
        continue;
      }
      inPageUrls.add(dedupeKey);
      if (seenUrls.has(dedupeKey)) {
        repeatedFromPreviousPage += 1;
      } else {
        seenUrls.add(dedupeKey);
        newUniqueOnPage += 1;
      }

      const position = flattened.length + 1;
      flattened.push({
        position,
        title: item.title,
        url: item.url,
        pageNumber: page.pageNumber || 1,
        isTargetMatch: isTargetDomainMatch({ resultUrl: item.url, targetDomain }),
      });

      if (flattened.length >= depth) {
        break;
      }
    }

    if (pageItems.length > 0 && inPageUrls.size > 0 && repeatedFromPreviousPage === inPageUrls.size && (page.pageNumber || 1) > 1) {
      hasIncompletePage = true;
      lastError = `Duplicate SERP page results detected on page ${page.pageNumber || "?"}.`;
      // Remove the repeated page's slots because Google replayed the exact previous page
      flattened.splice(flattened.length - inPageUrls.size, inPageUrls.size);
      break;
    }

    if (flattened.length >= depth) {
      break;
    }
  }

  const lastPage = pageList.length > 0 ? pageList[pageList.length - 1] : null;
  const genuineEndReached = Boolean(
    lastPage &&
      lastPage.endOfResultsVerified === true &&
      !lastPage.nextPageUrl &&
      !lastPage.incompleteReason
  );

  const matched = flattened.find((entry) => entry.isTargetMatch) || null;
  if (matched) {
    if (hasIncompletePage) {
      return {
        status: RANKING_STATUSES.INCOMPLETE_SEARCH,
        position: null,
        rankingUrl: null,
        checkedResults: flattened.length,
        actualVerifiedDepth: flattened.length,
        extractedResultsCount,
        verifiedPositionsCount: flattened.length,
        uniqueUrlsCount: seenUrls.size,
        requestedDepth: depth,
        verifiedEndOfResults: false,
        resultsTable: flattened,
        errorDetails:
          lastError ||
          "Exact ranking position cannot be claimed because preceding SERP results or pagination were incomplete.",
      };
    }
    return {
      status: RANKING_STATUSES.RANKED,
      position: matched.position,
      rankingUrl: matched.url,
      checkedResults: flattened.length,
      actualVerifiedDepth: flattened.length,
      extractedResultsCount,
      verifiedPositionsCount: flattened.length,
      uniqueUrlsCount: seenUrls.size,
      requestedDepth: depth,
      verifiedEndOfResults: genuineEndReached,
      resultsTable: flattened,
      errorDetails: null,
    };
  }

  const reachedRequestedDepth = flattened.length >= depth;

  // Never report NA ("Not found within verified search depth") unless the requested
  // depth was checked OR a genuine end of Google results was verified.
  if (hasIncompletePage || (!reachedRequestedDepth && !genuineEndReached)) {
    const reason =
      lastError ||
      (lastPage?.nextPageUrl
        ? `Only ${flattened.length} of ${depth} requested organic results were checked before pagination stopped.`
        : `Checked ${flattened.length} of ${depth} requested results without verified end of results.`);
    return {
      status: RANKING_STATUSES.INCOMPLETE_SEARCH,
      position: null,
      rankingUrl: null,
      checkedResults: flattened.length,
      actualVerifiedDepth: flattened.length,
      extractedResultsCount,
      verifiedPositionsCount: flattened.length,
      uniqueUrlsCount: seenUrls.size,
      requestedDepth: depth,
      verifiedEndOfResults: false,
      resultsTable: flattened,
      errorDetails: reason,
    };
  }

  return {
    status: RANKING_STATUSES.NOT_FOUND,
    position: null,
    rankingUrl: null,
    checkedResults: flattened.length,
    actualVerifiedDepth: flattened.length,
    extractedResultsCount,
    verifiedPositionsCount: flattened.length,
    uniqueUrlsCount: seenUrls.size,
    requestedDepth: depth,
    verifiedEndOfResults: true,
    resultsTable: flattened,
    errorDetails: null,
  };
}

/**
 * Domain normalization and exact/subdomain matching for organic SERP results.
 */

export function normalizeDomain(domainOrUrl) {
  const raw = String(domainOrUrl || "").trim().toLowerCase();
  if (!raw) return "";

  const candidate = raw.includes("://") ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    let host = (parsed.hostname || "").toLowerCase();
    if (host.startsWith("www.")) {
      host = host.slice(4);
    }
    if (!host || /\s/.test(host) || (!host.includes(".") && host !== "localhost")) {
      return "";
    }
    return host;
  } catch {
    return "";
  }
}

export function extractHostname(url) {
  try {
    const parsed = new URL(String(url || "").trim());
    let host = (parsed.hostname || "").toLowerCase();
    if (host.startsWith("www.")) {
      host = host.slice(4);
    }
    return host;
  } catch {
    return "";
  }
}

/**
 * Return true only if resultUrl belongs to targetDomain or one of its subdomains.
 * Example: example.com matches example.com, www.example.com, blog.example.com,
 * and rejects fakeexample.com and example.com.otherwebsite.com.
 */
export function isTargetDomainMatch({ resultUrl, targetDomain }) {
  const target = normalizeDomain(targetDomain);
  const resultHost = extractHostname(resultUrl);
  if (!target || !resultHost) {
    return false;
  }
  return resultHost === target || resultHost.endsWith(`.${target}`);
}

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

export function normalizeUrlForDedupe(url) {
  try {
    const parsed = new URL(String(url || "").trim());
    let host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (parsed.port) host += `:${parsed.port}`;
    const path = parsed.pathname === "/" ? "/" : parsed.pathname.replace(/\/+$/, "");
    const retained = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (!TRACKING_PARAMS.has(lower) && !lower.startsWith("utm_")) {
        retained.push([k, v]);
      }
    }
    retained.sort((a, b) => a[0].localeCompare(b[0]));
    const qs = retained.length > 0 ? `?${new URLSearchParams(retained).toString()}` : "";
    return `${parsed.protocol}//${host}${path}${qs}`;
  } catch {
    return String(url || "").trim();
  }
}


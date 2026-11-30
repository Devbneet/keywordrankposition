/**
 * Verify navigator.geolocation inside the dedicated tab using Runtime.evaluate.
 */

import { LOCATION_STATES } from "./location-state.js";

export const DEFAULT_COORDINATE_TOLERANCE_DEGREES = 0.0001;

export const BROWSER_GPS_LIMITATION_NOTE =
  "Browser GPS verification confirms navigator.geolocation only. It does NOT guarantee Google Search uses these coordinates (Google may use IP address, account, or other signals).";

/**
 * Validate raw reported coordinates from navigator.geolocation.
 * Rejects null, blank strings, non-numbers, NaN, Infinity, or out-of-range coordinates.
 */
export function validateReportedCoords(probe) {
  if (!probe || typeof probe !== "object") {
    return { valid: false, error: "Empty response from browser geolocation probe." };
  }

  const { latitude, longitude, accuracy } = probe;
  if (typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    return { valid: false, error: `Invalid or missing reported latitude: ${String(latitude)}` };
  }
  if (typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return { valid: false, error: `Invalid or missing reported longitude: ${String(longitude)}` };
  }
  if (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy <= 0) {
    return { valid: false, error: `Invalid or missing reported accuracy: ${String(accuracy)}` };
  }

  return {
    valid: true,
    coords: { latitude, longitude, accuracy },
  };
}

/**
 * Compare expected coordinates against reported coordinates within tolerance.
 */
export function compareCoordinates({
  expectedLatitude,
  expectedLongitude,
  reportedLatitude,
  reportedLongitude,
  toleranceDegrees = DEFAULT_COORDINATE_TOLERANCE_DEGREES,
}) {
  const latitudeDelta = Math.abs(Number(expectedLatitude) - Number(reportedLatitude));
  const longitudeDelta = Math.abs(Number(expectedLongitude) - Number(reportedLongitude));
  const matches =
    Number.isFinite(latitudeDelta) &&
    Number.isFinite(longitudeDelta) &&
    latitudeDelta <= toleranceDegrees &&
    longitudeDelta <= toleranceDegrees;

  return { matches, latitudeDelta, longitudeDelta };
}

function buildGeolocationProbeExpression(timeoutMs) {
  return `(async () => {
    let permissionStatus = "unknown";
    if (navigator.permissions && typeof navigator.permissions.query === "function") {
      try {
        const perm = await navigator.permissions.query({ name: "geolocation" });
        permissionStatus = perm.state;
      } catch (_err) {
        permissionStatus = "unknown";
      }
    }
    if (!window.isSecureContext) {
      return {
        ok: false,
        code: "INSECURE_CONTEXT",
        permissionStatus,
        error: "Geolocation requires a secure HTTPS context."
      };
    }
    if (!navigator.geolocation) {
      return {
        ok: false,
        code: "UNSUPPORTED",
        permissionStatus,
        error: "navigator.geolocation is unavailable in this page."
      };
    }
    if (permissionStatus === "denied") {
      return {
        ok: false,
        code: "SITE_PERMISSION_BLOCKED",
        permissionStatus: "denied",
        pageOrigin: window.location.origin,
        error: "Site-level geolocation permission is blocked for " + window.location.origin + " in Chrome. Open Site settings for " + window.location.origin + ", set Location to Allow, then reapply and retest.",
      };
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return {
        ok: false,
        code: "TAB_NOT_VISIBLE",
        permissionStatus,
        pageOrigin: window.location.origin,
        error: "Google Search tab is in the background (visibilityState=hidden). Activate that tab in Chrome, then retry GPS verification.",
      };
    }
    return await new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({
          ok: true,
          permissionStatus: permissionStatus === "prompt" ? "granted" : permissionStatus,
          pageOrigin: window.location.origin,
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy
        }),
        (err) => {
          const code = err.code === 1
            ? (permissionStatus === "prompt" ? "PERMISSION_PROMPT_DENIED" : "USER_DENIED_PERMISSION")
            : err.code === 2
              ? (/os|system|unavailable|disabled/i.test(err.message || "") ? "OS_LOCATION_RESTRICTED" : "POSITION_UNAVAILABLE")
              : err.code === 3
                ? (permissionStatus === "prompt" ? "PERMISSION_PROMPT_PENDING" : "POSITION_TIMEOUT")
                : "POSITION_ERROR";
          resolve({
            ok: false,
            code,
            permissionStatus: err.code === 1 ? "denied" : permissionStatus,
            pageOrigin: window.location.origin,
            error: err.message || "Geolocation lookup failed."
          });
        },
        { enableHighAccuracy: true, timeout: ${Math.max(1000, Number(timeoutMs) || 10000)}, maximumAge: 0 }
      );
    });
  })()`;
}

/**
 * Execute navigator.geolocation check in the attached debugger tab and classify state.
 */
export async function verifyBrowserGeolocation({
  tabId,
  expectedLatitude,
  expectedLongitude,
  toleranceDegrees = DEFAULT_COORDINATE_TOLERANCE_DEGREES,
  chromeApi = globalThis.chrome,
  timeoutMs = 10000,
}) {
  const checkedAt = new Date().toISOString();

  if (chromeApi?.tabs?.get) {
    const tab = await chromeApi.tabs.get(tabId).catch(() => null);
    if (tab && tab.active === false) {
      return {
        state: LOCATION_STATES.VERIFICATION_FAILED,
        permissionStatus: "unknown",
        permissionErrorCode: "TAB_NOT_VISIBLE",
        reportedCoords: null,
        latitudeDelta: null,
        longitudeDelta: null,
        lastVerifiedAt: checkedAt,
        lastError: `Dedicated Tab #${tabId} is in the background. Switch to / activate Tab #${tabId} in Chrome so it is visible, then click Resume or Inspect Current Page.`,
        recoverySteps: [
          `Click on Tab #${tabId} in Chrome to bring it to the foreground.`,
          "Return to the Dashboard and click Resume or Inspect Current Page.",
        ],
        limitationNote: BROWSER_GPS_LIMITATION_NOTE,
      };
    }
  }

  let evalResponse;
  const boundedTimeoutMs = Math.max(2000, (Number(timeoutMs) || 10000) + 2500);
  let timerId = null;
  try {
    evalResponse = await Promise.race([
      chromeApi.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
        expression: buildGeolocationProbeExpression(timeoutMs),
        awaitPromise: true,
        returnByValue: true,
      }),
      new Promise((_, reject) => {
        timerId = setTimeout(
          () => reject(new Error(`Browser geolocation debugger command timed out after ${boundedTimeoutMs}ms.`)),
          boundedTimeoutMs
        );
      }),
    ]);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const detached = /detach|target closed|no tab|not attached/i.test(msg);
    const timedOut = /timed out/i.test(msg);
    return {
      state: detached ? LOCATION_STATES.DEBUGGER_DISCONNECTED : LOCATION_STATES.VERIFICATION_FAILED,
      permissionStatus: "unknown",
      permissionErrorCode: timedOut ? "GEOLOCATION_TIMEOUT" : detached ? "DEBUGGER_DISCONNECTED" : "VERIFICATION_FAILED",
      reportedCoords: null,
      latitudeDelta: null,
      longitudeDelta: null,
      lastVerifiedAt: checkedAt,
      lastError: msg,
      limitationNote: BROWSER_GPS_LIMITATION_NOTE,
    };
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }

  if (evalResponse?.exceptionDetails) {
    return {
      state: LOCATION_STATES.VERIFICATION_FAILED,
      permissionStatus: "unknown",
      reportedCoords: null,
      latitudeDelta: null,
      longitudeDelta: null,
      lastVerifiedAt: checkedAt,
      lastError: evalResponse.exceptionDetails.text || "Runtime.evaluate threw an exception.",
      limitationNote: BROWSER_GPS_LIMITATION_NOTE,
    };
  }

  const probe = evalResponse?.result?.value;
  if (!probe) {
    return {
      state: LOCATION_STATES.VERIFICATION_FAILED,
      permissionStatus: "unknown",
      reportedCoords: null,
      latitudeDelta: null,
      longitudeDelta: null,
      lastVerifiedAt: checkedAt,
      lastError: "Empty response from browser geolocation probe.",
      limitationNote: BROWSER_GPS_LIMITATION_NOTE,
    };
  }

  if (!probe.ok) {
    const denied =
      probe.code === "PERMISSION_DENIED" ||
      probe.code === "USER_DENIED_PERMISSION" ||
      probe.code === "PERMISSION_PROMPT_DENIED" ||
      probe.code === "SITE_PERMISSION_BLOCKED" ||
      probe.permissionStatus === "denied";
    return {
      state: denied ? LOCATION_STATES.PERMISSION_DENIED : LOCATION_STATES.VERIFICATION_FAILED,
      permissionStatus: probe.permissionStatus || (denied ? "denied" : "unknown"),
      permissionErrorCode: probe.code || (denied ? "PERMISSION_DENIED" : "VERIFICATION_FAILED"),
      reportedCoords: null,
      latitudeDelta: null,
      longitudeDelta: null,
      lastVerifiedAt: checkedAt,
      lastError: probe.error || "Geolocation verification failed.",
      recoverySteps: denied
        ? [
            "Open the dedicated verification/Google tab.",
            "Click the site settings (lock/tune) icon in Chrome's address bar and set Location to Allow for that origin.",
            "Click Apply Browser Location, then Retest GPS and Verify Google Location.",
          ]
        : [],
      limitationNote: BROWSER_GPS_LIMITATION_NOTE,
    };
  }

  const coordCheck = validateReportedCoords(probe);
  if (!coordCheck.valid) {
    return {
      state: LOCATION_STATES.VERIFICATION_FAILED,
      permissionStatus: probe.permissionStatus || "granted",
      reportedCoords: null,
      latitudeDelta: null,
      longitudeDelta: null,
      lastVerifiedAt: checkedAt,
      lastError: coordCheck.error,
      limitationNote: BROWSER_GPS_LIMITATION_NOTE,
    };
  }

  const comparison = compareCoordinates({
    expectedLatitude,
    expectedLongitude,
    reportedLatitude: coordCheck.coords.latitude,
    reportedLongitude: coordCheck.coords.longitude,
    toleranceDegrees,
  });

  return {
    state: comparison.matches ? LOCATION_STATES.GPS_VERIFIED : LOCATION_STATES.LOCATION_MISMATCH,
    permissionStatus: probe.permissionStatus || "granted",
    reportedCoords: coordCheck.coords,
    latitudeDelta: comparison.latitudeDelta,
    longitudeDelta: comparison.longitudeDelta,
    lastVerifiedAt: checkedAt,
    lastError: comparison.matches
      ? null
      : `Reported coordinates (${coordCheck.coords.latitude}, ${coordCheck.coords.longitude}) differ from configured (${expectedLatitude}, ${expectedLongitude}).`,
    limitationNote: BROWSER_GPS_LIMITATION_NOTE,
  };
}

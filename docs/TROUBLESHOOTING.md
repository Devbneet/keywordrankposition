# Troubleshooting Guide

## 1. Location & Debugger Issues

- **`Site-level geolocation permission is blocked` or `PERMISSION_PROMPT_PENDING`**:
  - Open Chrome Site settings for the displayed Google origin (e.g. `https://www.google.com`), set **Location** to **Allow**, reload the tab, then click **Attach Selected Tab** / **Test Location**.
- **Dashboard Location Inputs Show Australia After Selecting a US Client**:
  - Fixed in `v1.0.0-rc.5`: the Client Locations form now requires explicit Country selection (never inheriting Australia from Jobs & Checks defaults), preserves `stateRegion`/`state`, and persists location updates from **Apply Location** back to the active client location record.
- **"Content script is not active on Tab #..."**:
  - Refresh the selected Google Search tab once in Chrome so `content/serp-reader.js` loads, then click **Inspect Current Page**.
- **"Displayed Google location '...' conflicts with expected '...'"**:
  - Update your target location in **GS Location Changer**, refresh the Google Search tab, and click **Resume** -> **Inspect Current Page**.
- **False-positive CAPTCHA on normal `/search` pages**:
  - Fixed in `v1.0.0-rc.6`: `classifySearchPageAccess()` ignores `<script>` / metadata references and inspects visible DOM challenge forms, visible restriction text, and URL pathnames.
- **"Assisted operation '...' is already in progress" or Stuck Session**:
  - Fixed in `v1.0.0-rc.5`: all debugger/geolocation/storage calls have bounded timeouts, duplicate button clicks are prevented while an operation is running, and **Stop** cancels in-flight inspection/attachment operations without waiting for the operation lock (preserving completed keyword results).
- **"Debugger failed to attach" or `Target closed`**:
  - Close Chrome DevTools on the verification tab (only one debugger client can attach to a tab at a time).
  - In Sequential Assisted Workflow, use **Refresh Tabs** -> **Attach Selected Tab** to reattach a Google Search tab cleanly, or click **Reset Location** and **Apply Location**.
- **"Location mismatch" or `IP-Based` only on Google**:
  - Google may fall back to IP geolocation if the dedicated tab did not receive GPS permission or if Google's location cookie is stale.
  - Click **Apply to Google Search**, grant location permission when prompted, and re-run **Verify Google Location**.
  - Live ranking checks are intentionally blocked until `Device-Based` location verification passes.

## 2. Ranking Check & CAPTCHA Issues

- **Check stops immediately with `CAPTCHA / Search Blocked`**:
  - Digital Minds Rank Tracker never bypasses CAPTCHAs.
  - Partial completed results are saved safely; remaining keywords stay pending (never falsely marked `Not Found`).
  - Wait before retrying, reduce batch size, or increase the delay between keywords.
- **Keyword marked `Incomplete` instead of `Not Found`**:
  - Occurs when pagination stops before the configured search depth (e.g., `50`) without a confirmed end-of-results. Re-run the keyword when Google Search loads normally.

## 3. Google Sheets & OAuth Issues

- **`OAuth token expired` or `401` / `403` errors**:
  - Open **Google Sheets** -> click **Disconnect**, then **Connect Google Account** again.
  - Confirm your Google account is listed under Test Users in Google Cloud Console (if OAuth consent is in `Testing` mode) and has access to the spreadsheet.
- **Write scope blocked**:
  - Phase 8 is read-only by default. Opt-in write access (`spreadsheets` scope) must be explicitly enabled before Sandbox/Sheet updates.
- **Structure Drift Detected**:
  - Someone edited rows, headers, or columns in the Google Sheet since the last snapshot. Re-read and confirm the updated sheet structure before planning an update.

## 4. Scheduled Checks Issues

- **Schedule did not run at the configured time**:
  - Chrome must be running and the computer awake. When Chrome restarts, the missed-run detector surfaces overdue runs on the **Scheduled Checks** page.
- **Schedule fails immediately with `AUTH_EXPIRED`**:
  - Edit the schedule and confirm **I confirm authorized search access for this scheduled check** is checked, and ensure Google OAuth is connected if `Import latest keywords from Google Sheet` is enabled.
- **Schedule shows `Queued` / Deferred**:
  - A manual ranking check, client switch, or Google Sheet write lock is currently active. The queue automatically resumes once the lock clears.


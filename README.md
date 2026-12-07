# Digital Minds Rank Checker (Chrome Side Panel)

A lightweight, 100% free **Chrome Extension (Manifest V3)** for checking organic Google keyword rankings in a native Chrome Side Panel and updating existing Google Sheets without altering spreadsheet formatting or history.

> **Branch Policy:** Active simplified Side Panel development is on `simplified-extension`. Backup branches `extension-development` and `main` remain preserved.

---

## 1. Extension Installation
1. Open `chrome://extensions` in Google Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select the project root (or the built folder inside `dist/`). If upgrading an existing installation, click **Reload** — all OAuth settings, backups, and existing data are preserved.
3. Click the **Digital Minds Rank Checker** toolbar icon to open the right-hand **Chrome Side Panel**.

## 2. Setting Location Through GS Location Changer
- Location and GPS simulation are managed externally by **GS Location Changer**.
- Configure your target city/region in **GS Location Changer** before starting a ranking check. When available, the Side Panel displays Google's footer location from the active search page for visibility without overriding GS Location Changer.

## 3. Connecting Google Sheets
1. Click **Connect Google Account** once in the Side Panel (read-only by default).
2. Paste your **Google Sheet URL** and click **Load Sheet**.
3. Select the target **Worksheet** (e.g. `Sheet1`). Columns (`C` Keyword, `G` SERP URL, `H` Date) and keyword rows are detected automatically.
4. Expand **Column, Keyword & Sheet Update Settings** only if you need custom columns, `First 3` / `First 5` / `Custom` subsets, or Sandbox Sheet writes.

## 4. Entering the Target Website
- Enter your target domain in **Target Website** (e.g. `tsrcomsupply.com`) and choose **Search Depth** (`Top 10`, `Top 20`, or `Top 50`).

## 5. Starting Ranking Checks
1. Open a Google Search tab in Chrome, select it under **Google Search Tab**, and click **Start Ranking Check**.
2. Search each keyword manually (or advance to page 2+ when prompted) and click **Inspect Page**.
3. Use **Next Keyword**, **Skip**, **Pause**, **Resume**, or **Stop** anytime. Session progress is preserved if the Side Panel is closed and reopened.

## 6. Understanding Results
- **#N:** First genuine organic website match found at cumulative position `N` (ads, local packs, AI Overviews, PAA, shopping, knowledge panels, and third-party overlays like SEOquake are excluded).
- **NA:** Confirmed not found within the verified search depth or confirmed end of results.
- **Skipped / Incomplete:** Marked separately (`Incomplete search`) and never written as `NA`.

## 7. Troubleshooting Common Errors
- **"Content script is not active on Tab #..."**: Refresh the Google Search tab once in Chrome, then click **Inspect Page**.
- **CAPTCHA / Search Restricted**: Resolve the CAPTCHA manually in Chrome, then click **Resume** and confirm access is restored. No automated retries or bypasses are performed.
- **Query or Page Mismatch**: Ensure the selected tab's search box (`q=`) matches the current keyword and pages are inspected in order (`Page 1` -> `Page 2`).

## 8. Current Limitations
- User-controlled Google Search navigation is required when automated search authorization is unavailable.
- Production Google Sheet writes remain disabled by default; **Dry-Run Preview Only** is the default until Sandbox validation is signed off.

---

## Technical Documentation
- [Spreadsheet Preservation Requirements](./SHEET_REQUIREMENTS.md)
- [Google Cloud & OAuth Setup](./docs/GOOGLE_CLOUD_SETUP.md)
- [Google Sheets Integration](./docs/GOOGLE_SHEETS_INTEGRATION.md)
- [Google Sheets Sandbox Testing](./docs/GOOGLE_SHEETS_SANDBOX_TESTING.md)
- [Sheet Backup & Recovery](./docs/SHEET_BACKUP_AND_RECOVERY.md)
- [Final Test Report](./docs/FINAL_TEST_REPORT.md)
- [Troubleshooting](./docs/TROUBLESHOOTING.md)
- [Known Limitations](./docs/KNOWN_LIMITATIONS.md)

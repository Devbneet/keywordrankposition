# Digital Minds Rank Checker — Simplified Side Panel Guide

## 1. Installation / Upgrade
1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (top right) and click **Load unpacked** (or **Reload** on the existing extension — all OAuth settings, client records, and imported keywords are preserved).
3. Pin **Digital Minds Rank Checker** to the toolbar. Clicking the icon opens the right-hand **Chrome Side Panel** (`sidepanel/sidepanel.html`), which stays open while you navigate Google Search pages.

## 2. Everyday Workflow
1. **Set Location:** Configure your target location in **GS Location Changer** (our extension delegates all GPS/location overrides to GS Location Changer).
2. **Connect Google Account:** Click **Connect Google Account** once (remembered across sessions).
3. **Load Google Sheet:** Paste the Google Sheet URL, click **Load Sheet**, and select your worksheet (e.g. `Sheet1`). Columns (`C` Keyword, `G` SERP URL, `H` Date) and keyword count (e.g. `109 keywords loaded successfully`) are detected automatically. Expand **Column, Keyword & Sheet Update Settings** only if you want `First 3` / `First 5` / `Custom` subsets or Sandbox Sheet writes.
4. **Target Website & Depth:** Enter the domain (e.g. `tsrcomsupply.com`) and choose `Top 10`, `Top 20`, or `Top 50` (default).
5. **Run Ranking Check:**
   - Open Google Search in Chrome, select that tab in **Google Search Tab**, and click **Start Ranking Check**.
   - Search each keyword (or navigate to page 2+ if needed) and click **Inspect Page**.
   - Use **Next Keyword**, **Skip**, **Pause**, **Resume**, or **Stop** anytime. Progress persists in `chrome.storage.local` if the side panel is closed and reopened.
6. **Spreadsheet Safety:** **Dry-Run Preview Only** is the default; production writes remain disabled.

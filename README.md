# amazon-search-scout
UserScript that scrapes Amazon search results (price/rating/reviews/monthly sales badge) into a local GM store, with stats analysis &amp; JSON/CSV export. No network requests.

A Tampermonkey/Greasemonkey userscript that passively extracts product data from **Amazon.com search result pages** and stores observations locally in your browser. It makes **zero network requests** beyond the pages you already visit — it only reads the DOM that is already on screen.

Use case: manual product selection for e-commerce beginners in the early research phase.

## Features

- **Extract visible** — capture all product cards currently rendered on screen (title, price, rating, review count, monthly sales badge, sponsored flag, organic/ad slot).
- **Silent scroll page** — silently scrolls through the entire search result page in steps, streaming every card into the local DB as it renders, including a return sweep for nodes re-rendered by virtual scrolling. Includes a completeness check (max cards seen in DOM vs. processed count) and warns if any cards may have been missed.
- **Auto-run N pages** — clicks "next page" and keeps scrolling across pages automatically, with randomized pauses, adaptive render waits, SPA navigation support, and a full-navigation resume fallback. A safety cap limits how many pages a single run can cover.
- **Local DB** — one record per ASIN, keyed and deduplicated by day; revisits append a per-day observation time series (capped per ASIN).
- **Export JSON / CSV** — full schema export including the observation time series, ready for any analysis tool.
- **Analyze DB** — generates a grouped report (per search term) with ad-slot share, Best Seller / Amazon's Choice badge counts, monthly sales tiers, price median, review-count buckets (including the share of <100-review listings — room for new entrants), rating distribution, and a TOP list by review count.

## Fields captured

| Field | Notes |
|---|---|
| `asin` | primary key |
| `title`, `price`, `rating`, `reviews` | review count `null` = not shown on page (kept as-is, never dropped) |
| `sales_note` / `sales_min` | monthly sales badge, e.g. `"100+ bought in past month"` → floor `100` |
| `badge` | Best Seller / Amazon's Choice |
| `sponsored` | ad flag |
| `src_page` | search-term grouping key |
| observations | first/last seen timestamps + per-day time series |

## Installation

1. Install a userscript manager: [Tampermonkey](https://www.tampermonkey.net/) (Chrome/Edge/Firefox/Safari) or Greasemonkey (Firefox).
2. Open the script file [`amazon-search-scout.user.js`](amazon-search-scout.user.js), click **Raw**, then either:
   - Tampermonkey will offer to install it automatically, or
   - copy the code → Tampermonkey dashboard → **+** → paste → save.
3. Visit any `https://www.amazon.com/s?...` search page. A floating panel appears at the bottom right.

## Usage

Open an Amazon search page, then use the panel:

- 📥 **Extract visible** — one-shot capture of what's on screen.
- 📜 **Silent scroll page** — scroll and capture the whole current page.
- 🤖 **Auto-run N pages** — paginate and capture across pages (⏹ stops it).
- 💾 / 📊 — export JSON/CSV or generate the analysis report.
- 🗑 **Wipe DB** — clear all locally stored data (cannot be undone).

## Privacy

- All data stays **in your own browser** (Tampermonkey storage + `sessionStorage`). Nothing is uploaded anywhere.
- No network calls, no telemetry, no external resources.

## Disclaimer

Intended for personal market research and workflow automation. Use responsibly and in accordance with Amazon's Terms of Service and applicable law. Provided as-is under the [MIT License](LICENSE).

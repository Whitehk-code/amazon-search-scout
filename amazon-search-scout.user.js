// ==UserScript==
// @name         Amazon Search Scout v0.2.6-pub
// @namespace    scout.tools
// @version      0.2.6
// @description  Amazon search page streaming scraper + GM local store + JSON/CSV export. Zero network requests, passive DOM reading.
// @match        https://www.amazon.com/s?*
// @match        https://amazon.com/s?*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ================= Config =================
  const CFG = {
    SCROLL_STEP: 600,          // silent scroll step (px)
    SCROLL_WAIT_MS: 500,       // wait per step (let DOM render)
    SCROLL_MAX_STEPS: 60,      // scroll step cap (anti dead-loop)
    STABLE_ROUNDS: 3,          // N consecutive rounds w/o new items = bottom reached
    OBS_CAP: 50,               // max observations kept per ASIN (time series)
    STORE_KEY: 'as_scout_db',  // GM storage key
    NEXT_GAP_MIN: 2000,        // min pagination pause (ms)
    NEXT_GAP_MAX: 3500,        // max pagination pause (ms)
    AUTO_PAGES_MAX: 5,         // auto-run page cap (pacing safety fuse)
    // Optional grouping rule table: search term matching pat -> subsample via test; no match = full sample
    KW_GROUPS: {},
  };
  let autoStop = false;        // stop flag for auto pagination

  // ================= Local DB =================
  function loadDB() {
    return GM_getValue(CFG.STORE_KEY, {});
  }
  function saveDB(db) {
    GM_setValue(CFG.STORE_KEY, db);
  }
  // Upsert keyed by ASIN; same-day dedup keeps latest, new days append as time series
  function upsert(rec) {
    const db = loadDB();
    const asin = rec.asin;
    if (!db[asin]) {
      db[asin] = { first_seen: rec.ts, records: [] };
    }
    db[asin].last_seen = rec.ts;
    const day = rec.ts.slice(0, 10);
    const last = db[asin].records[db[asin].records.length - 1];
    if (last && last.ts.slice(0, 10) === day) {
      db[asin].records[db[asin].records.length - 1] = rec; // same-day overwrite, prevents refresh pile-up
    } else {
      db[asin].records.push(rec);
    }
    if (db[asin].records.length > CFG.OBS_CAP) {
      db[asin].records = db[asin].records.slice(-CFG.OBS_CAP);
    }
    saveDB(db);
    return !!db[asin] && db[asin].records.length > 1; // whether pre-existing ASIN
  }

  // ================= Extractors =================
  function parsePrice(card) {
    const el = card.querySelector('.a-price .a-offscreen');
    if (!el) return null;
    const m = el.textContent.replace(/[^0-9.]/g, '');
    return m ? parseFloat(m) : null;
  }
  function parseRating(card) {
    // fallback chain: star icon alt -> any element with aria-label="X out of 5 stars" (2026 layout)
    let el = card.querySelector('i.a-icon-star-small .a-icon-alt, i.a-icon-star .a-icon-alt');
    let t = el ? el.textContent : '';
    if (!/out of 5/.test(t)) {
      const alt = card.querySelector('[aria-label*="out of 5"]');
      t = alt ? alt.getAttribute('aria-label') : '';
    }
    const m = t.match(/([\d.]+) out of 5/);
    return m ? parseFloat(m[1]) : null;
  }
  // review count: 3 anchors - 1) reviews link text 2) aria-label ratings/reviews 3) bracket beside star
  function parseReviews(card) {
    const link = card.querySelector('a[href*="customerReviews"], a[href*="product-reviews"]');
    if (link) {
      const m = (link.textContent || '').replace(/,/g, '').match(/(\d+)/);
      if (m) return parseInt(m[1], 10);
    }
    let el = card.querySelector('[aria-label*="ratings"], [aria-label*="reviews"]');
    if (el) {
      const m2 = (el.getAttribute('aria-label') || '').replace(/,/g, '').match(/([\d.]+)\s*(?:global\s+)?(?:ratings?|reviews?)/i);
      if (m2 && Number.isInteger(parseFloat(m2[1]))) return parseInt(m2[1], 10);
    }
    // bracket count beside rating element: text "(487)" near aria-label="4.8 out of 5 stars"
    const star = card.querySelector('[aria-label*="out of 5"]');
    if (star) {
      const m3 = (star.parentElement?.textContent || '').replace(/,/g, '').match(/\((\d+)\)/);
      if (m3) return parseInt(m3[1], 10);
    }
    return null;
  }
  // monthly sales badge: "100+ bought in past month" = rolling 30-day sales floor, hard demand signal
  function parseSalesNote(card) {
    const m = (card.textContent || '').match(/([\d.,]+(?:K\+|\+)?|[\d.,]+K)\s*bought in past month/i);
    if (!m) return null;
    const raw = m[1];
    const num = parseFloat(raw.replace(/\+/g, '')) * (/[Kk]\+?$/.test(raw) ? 1000 : 1);
    return { raw, min: isNaN(num) ? null : Math.floor(num) };
  }
  // anchor: a-badge-label is previously-viewed/deal; award badges go through icon-alt
  function parseBadge(card) {
    const alt = card.querySelector('i.a-icon-badge .a-icon-alt');
    if (alt) {
      const t = alt.textContent.trim();
      if (/Best Seller/i.test(t)) return 'best_seller';
      if (/Amazon.s Choice/i.test(t)) return 'amz_choice';
      return t;
    }
    return null;
  }
  function isSponsored(card) {
    // sponsored marker: label popover before h2, or label text
    if (card.querySelector('.puis-label-popover-default-string, .s-label-popover-default')) return true;
    return /Sponsored/i.test(card.textContent.slice(0, 300));
  }

  function extractCard(card) {
    const asin = card.getAttribute('data-asin');
    if (!asin) return null;
    // anchor: card title h2 may carry full name in aria-label, or just inner spans
    const h2 = card.querySelector('h2[aria-label], h2');
    const title = h2
      ? (h2.getAttribute('aria-label') || h2.textContent || '').trim()
      : null;
    const sales = parseSalesNote(card);
    const rec = {
      asin,
      ts: new Date().toISOString(),
      title,
      price: parsePrice(card),
      rating: parseRating(card),
      reviews: parseReviews(card),
      sales_note: sales ? sales.raw : null,   // raw sales badge ("100+")
      sales_min: sales ? sales.min : null,    // numeric sales floor
      badge: parseBadge(card),
      sponsored: isSponsored(card),
      src: 'search_page',
      url_path: location.pathname + location.search, // source page (for term grouping)
    };
    return rec;
  }

  function extractAllVisible(seen) {
    const cards = document.querySelectorAll('div[data-component-type="s-search-result"]');
    let fresh = 0, dup = 0;
    cards.forEach((card) => {
      const rec = extractCard(card);
      if (!rec) return;
      seenThisLoad++; // every card with ASIN counts as processed (completeness check)
      if (seen.has(rec.asin)) { dup++; return; }
      seen.add(rec.asin);
      upsert(rec);
      fresh++;
    });
    return { fresh, dup, total: cards.length };
  }

  // ================= Streaming scroll (silent, stoppable) =================
  // dedup marks: sessionStorage = per-run scope; GM holds the real DB
  const pageSeen = new Set(JSON.parse(sessionStorage.getItem('as_scout_page_seen') || '[]'));
  const pageStartSize = pageSeen.size; // baseline at page start
  let seenThisLoad = 0; // cards processed in this page load (new+dup), for completeness check
  let scrolling = false;

  async function silentScroll() {
    if (scrolling) return;
    scrolling = true;
    autoStop = false;
    panelLog('Waiting for results to render…');
    // new page may not have rendered cards yet; wait first, else stable counter trips early
    for (let i = 0; i < 20 && countCards() === 0 && !autoStop; i++) {
      await sleep(500);
    }
    panelLog('Silent scroll started…');
    let maxCards = 0, stable = 0;

    // --- Down: adaptive wait for card growth (survives slow network) ---
    let stepsDone = 0; // finish diagnostics (let-scoped i not visible outside loop)
    for (let i = 0; i < CFG.SCROLL_MAX_STEPS && stable < CFG.STABLE_ROUNDS && !autoStop; i++) {
      stepsDone = i + 1;
      const before = countCards();
      window.scrollBy(0, CFG.SCROLL_STEP);
      const grew = await waitForGrowth(before); // poll for render, cap 3s
      const n = extractAllVisible(pageSeen).fresh;
      maxCards = Math.max(maxCards, countCards());
      // done = no new items AND near page bottom (avoids premature finish)
      const nearBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 300;
      if (!grew && n === 0 && nearBottom) stable++; else stable = 0;
      if (i % 5 === 4) panelLog(`Scrolling step ${i + 1}, DB ${pageSeen.size}`);
    }

    // --- Return sweep: re-catch top nodes re-rendered by virtual scrolling ---
    if (!autoStop) {
      panelLog('Return sweep…');
      for (let i = 0; i < CFG.SCROLL_MAX_STEPS && document.scrollingElement.scrollTop > 0 && !autoStop; i++) {
        window.scrollBy(0, -CFG.SCROLL_STEP * 2);
        await sleep(CFG.SCROLL_WAIT_MS);
        extractAllVisible(pageSeen);
        maxCards = Math.max(maxCards, countCards());
      }
    }

    // --- Completeness: max cards seen in DOM vs processed count; report the gap ---
    const gap = maxCards - seenThisLoad;
    window.scrollTo({ top: 0, behavior: 'smooth' });
    const distToBottom = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (gap > 0) {
      panelLog(`⚠️ ${gap} cards may be missed (DOM max ${maxCards}/DB ${pageSeen.size}) - use 'Extract visible' to fill`);
    } else {
      panelLog(`Scroll done: ${pageSeen.size} items total, complete ✓`);
    }
    panelLog(`Page finished in ${stepsDone} steps, scrolled ${Math.round(document.documentElement.scrollHeight / 1000)}Kpx`);
    scrolling = false;
  }

  function countCards() {
    return document.querySelectorAll('div[data-component-type="s-search-result"][data-asin]').length;
  }
  // poll for growth every 200ms, cap 3s (adaptive, no blind fixed wait)
  async function waitForGrowth(before) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !autoStop) {
      await sleep(200);
      if (countCards() > before) return true;
    }
    return false;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const sleepR = () => sleep(CFG.NEXT_GAP_MIN + Math.random() * (CFG.NEXT_GAP_MAX - CFG.NEXT_GAP_MIN));

  // anchor: next-page is a.s-pagination-next (gets s-pagination-disabled class + no href on last page)
  function clickNext() {
    const next = document.querySelector('a.s-pagination-next:not(.s-pagination-disabled)');
    if (!next) return false;
    autoStop = true; // stop old scroll flow first; autoRun resets the flag on resume
    sessionStorage.setItem('as_scout_auto', String(autoPagesLeft)); // remaining pages already decremented outside
    next.click();
    return true;
  }
  let autoPagesLeft = 0;

  // wait for new page: compare DOM cards against pre-click snapshot (not pageSeen - MutationObserver would grab new ASINs first)
  async function waitNextPage(maxSec, beforeSnap) {
    const deadline = Date.now() + maxSec * 1000;
    while (Date.now() < deadline && !autoStop) {
      await sleep(500);
      const cards = document.querySelectorAll('div[data-component-type="s-search-result"][data-asin]');
      let fresh = 0;
      cards.forEach(c => { const a = c.getAttribute('data-asin'); if (a && !beforeSnap.has(a)) fresh++; });
      if (fresh > 0) return true; // start scrolling once new cards appear
    }
    return false;
  }

  // auto-run loop: scroll -> pause -> click next -> wait -> repeat; compatible with SPA navigation
  async function autoRun() {
    if (scrolling) return;
    autoStop = false;
    const left0 = parseInt(sessionStorage.getItem('as_scout_auto') || '0', 10);
    autoPagesLeft = left0 > 0 ? left0 : CFG.AUTO_PAGES_MAX;
    sessionStorage.setItem('as_scout_auto', String(autoPagesLeft));
    panelLog(`Auto-run started (${autoPagesLeft} pages left)`);
    while (autoPagesLeft > 0 && !autoStop) {
      await silentScroll();
      if (autoStop) break;
      autoPagesLeft--;
      sessionStorage.setItem('as_scout_auto', String(autoPagesLeft));
      if (autoPagesLeft <= 0) break;
      panelLog('Pausing between pages…');
      await sleepR();
      if (!clickNext()) {
        panelLog('No next page, auto-run finished');
        break;
      }
      autoStop = false; // reset stop flag set by clickNext so the wait loop can run
      panelLog('Waiting for next page…');
      const snap = new Set(pageSeen); // pre-click snapshot
      const ok = await waitNextPage(25, snap);
      if (!ok) {
        panelLog('Next page did not load, auto-run stopped');
        break;
      }
      panelLog('Next page loaded, continuing');
    }
    if (!autoStop) {
      sessionStorage.removeItem('as_scout_auto');
      panelLog(`Auto-run done: ${Object.keys(loadDB()).length} ASINs in DB`);
    }
  }

  // full-navigation fallback: resume auto-run if sessionStorage holds remaining pages (not triggered on SPA)
  function armAutoOnLoad() {
    if (sessionStorage.getItem('as_scout_auto')) {
      setTimeout(autoRun, 2000);
    }
  }

  // streaming fallback: MutationObserver catches cards newly rendered during scroll/pagination
  const mo = new MutationObserver(() => {
    if (scrolling) return; // skip during scroll flow (counted by the flow itself)
    extractAllVisible(pageSeen);
  });
  const resultsRoot = document.querySelector('div[data-cel-widget="search_result_0"]')?.parentElement || document.querySelector('.s-main-slot');
  if (resultsRoot) {
    mo.observe(resultsRoot, { childList: true, subtree: true });
  }

  // ================= Panel UI =================
  const panel = document.createElement('div');
  panel.id = 'as-scout-panel';
  panel.style.cssText = [
    'position:fixed', 'top:80px', 'right:10px', 'z-index:999999',
    'width:230px', 'background:#1f2430', 'color:#e6e9ef',
    'border-radius:8px', 'padding:10px', 'font:12px/1.6 monospace',
    'box-shadow:0 2px 12px rgba(0,0,0,.35)', 'user-select:none',
  ].join(';');

  function panelLog(msg) {
    const el = panel.querySelector('#as-log');
    if (el) el.textContent = msg;
    // live refresh of stat line (fixed stale display after scroll/extract)
    const db = loadDB();
    const stat = panel.querySelector('#as-stat');
    if (stat) stat.innerHTML = `DB: <b>${Object.keys(db).length}</b> ASINs | Page: <b>${pageSeen.size}</b>`;
  }
  function renderPanel() {
    const db = loadDB();
    const nASIN = Object.keys(db).length;
    panel.innerHTML = `
      <div style="font-weight:bold;margin-bottom:6px">🔍 Amazon Search Scout</div>
      <div id="as-stat">DB: <b>${nASIN}</b> ASINs | Page: <b>${pageSeen.size}</b></div>
      <div id="as-log" style="color:#8fbf8f;min-height:1.6em">${'Ready'}</div>
      <button data-act="scan"  style="${btn}">📥 Extract visible</button>
      <button data-act="scroll" style="${btn}">📜 Silent scroll page</button>
      <button data-act="auto"  style="${btn}">🤖 Auto-run ${CFG.AUTO_PAGES_MAX} pages</button>
      <button data-act="stop"  style="${btnW2}">⏹ Stop auto</button>
      <button data-act="json"  style="${btn}">💾 Export JSON</button>
      <button data-act="csv"   style="${btn}">📄 Export CSV</button>
      <button data-act="ana"   style="${btn}">📊 Analyze DB</button>
      <button data-act="wipe"  style="${btnW}">🗑 Wipe DB</button>
    `;
    panel.querySelectorAll('button').forEach((b) => {
      b.onclick = () => act(b.dataset.act);
    });
  }
  const btn = 'display:block;width:100%;margin:4px 0;padding:4px;border:0;border-radius:4px;cursor:pointer;background:#3a82f7;color:#fff';
  const btnW = btn.replace('#3a82f7', '#c0392b');
  const btnW2 = btn.replace('#3a82f7', '#e67e22');

  function act(name) {
    if (name === 'scan') {
      const r = extractAllVisible(pageSeen);
      panelLog(`New ${r.fresh} / dup ${r.dup} / visible ${r.total}`);
    } else if (name === 'scroll') {
      silentScroll();
    } else if (name === 'auto') {
      sessionStorage.removeItem('as_scout_auto');
      autoRun();
    } else if (name === 'stop') {
      autoStop = true;
      sessionStorage.removeItem('as_scout_auto');
      panelLog('Stop requested (takes effect after scroll finishes)');
    } else if (name === 'json') {
      download('scout_' + dateTag() + '.json', JSON.stringify(loadDB(), null, 1), 'application/json');
    } else if (name === 'csv') {
      download('scout_' + dateTag() + '.csv', toCSV(loadDB()), 'text/csv');
    } else if (name === 'ana') {
      showReport(analyze(loadDB()));
    } else if (name === 'wipe') {
      if (confirm('Wipe all locally stored data? This cannot be undone.')) {
        GM_deleteValue(CFG.STORE_KEY);
        pageSeen.clear();
        renderPanel();
      }
    }
  }

  // export: observed fields + observation time series, analysis-ready schema
  function toCSV(db) {
    const rows = [['asin', 'first_seen', 'last_seen', 'obs_n', 'latest_ts', 'title', 'price', 'rating', 'reviews', 'sales_note', 'sales_min', 'badge', 'sponsored', 'src_page']];
    for (const [asin, v] of Object.entries(db)) {
      const last = v.records[v.records.length - 1];
      rows.push([asin, v.first_seen, v.last_seen, v.records.length, last.ts,
        q(last.title), last.price ?? '', last.rating ?? '', last.reviews ?? '',
        last.sales_note ?? '', last.sales_min ?? '',
        last.badge ?? '', last.sponsored ? 'Y' : 'N', q(last.url_path)]);
    }
    return rows.map((r) => r.join(',')).join('\n');
    function q(s) { return '"' + String(s ?? '').replace(/"/g, '""') + '"'; }
  }
  function dateTag() { return new Date().toISOString().slice(0, 10); }

  // ================= In-DB analysis (grouped by search term, observed data only) =================
  function keywordOf(urlPath) {
    const m = (urlPath || '').match(/[?&]k=([^&]*)/);
    return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '(unknown term)';
  }
  function analyze(db) {
    const list = Object.entries(db).map(([asin, v]) => {
      const r = { asin, ...v.records[v.records.length - 1] };
      return r;
    });
    if (!list.length) return 'DB is empty - extract some data first.';
    const groups = {};
    list.forEach(r => { const k = keywordOf(r.url_path); (groups[k] = groups[k] || []).push(r); });
    return Object.entries(groups).map(([kw, items]) => reportGroup(kw, items)).join('\n\n' + '═'.repeat(46) + '\n\n');
  }

  function reportGroup(kw, items) {
    const N = items.length;
    const med = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length; return m ? (m % 2 ? s[(m - 1) / 2] : (s[m / 2 - 1] + s[m / 2]) / 2) : null; };
    const pct = (n, base) => (100 * n / (base || N)).toFixed(0) + '%';

    const sub = (name, L) => L.length === N ? `[${name} (full sample ${N}]`
      : `[${name}(${L.length}/${N}, ${pct(L.length)}]`;
    const stats = (L) => {
      if (!L.length) return '  (empty)';
      const prices = L.map(r => r.price).filter(x => x != null);
      // reviews: null = count not shown on page (new links), kept as-is, never silently dropped
      const reviews = L.map(r => r.reviews);
      const ratings = L.map(r => r.rating).filter(x => x != null);
      const spons = L.filter(r => r.sponsored).length;
      const bs = L.filter(r => r.badge === 'best_seller').length;
      const ac = L.filter(r => r.badge === 'amz_choice').length;
      const out = [`  Ad slots: ${pct(spons, L.length)}(${spons}/${L.length}) | BS badges ${bs} | AC badges ${ac}`];
      // monthly sales bins (granular raw tiers)
      const sales = L.filter(r => r.sales_min != null);
      if (sales.length) {
        const sb = {};
        sales.forEach(r => { sb[r.sales_note] = (sb[r.sales_note] || 0) + 1; });
        const order = { '10+': 10, '50+': 50, '100+': 100, '200+': 200, '300+': 300, '400+': 400, '500+': 500, '700+': 700, '1K+': 1000, '10K+': 10000 };
        const rows = Object.entries(sb).sort((a, b) => (order[a[0]] || 0) - (order[b[0]] || 0)).map(([k, n]) => `    ${k.padStart(5)}: ${n}`).join('\n');
        out.push(`  Sales tiers: ${sales.length}/${L.length} with 'bought in past month' badge\n${rows}`);
      } else {
        out.push(`  Sales tiers: 0/${L.length}(tier <10 or not rendered, normal)`);
      }
      // price
      if (prices.length) {
        const bands = {};
        prices.forEach(p => { const lo = Math.floor(p / 10) * 10; const b = '$' + lo.toFixed(0) + '-' + (lo + 9.99).toFixed(2); bands[b] = (bands[b] || 0) + 1; });
        const mx = Math.max(...Object.values(bands));
        const rows = Object.entries(bands).sort((a, b) => parseFloat(a[0].slice(1)) - parseFloat(b[0].slice(1)))
          .map(([b, n]) => `    ${b.padEnd(12)} ${String(n).padStart(3)} ${'█'.repeat(Math.max(1, Math.round(n / mx * 18)))}`).join('\n');
        out.push(`  Price: $${Math.min(...prices).toFixed(2)}~$${Math.max(...prices).toFixed(2)} median $${med(prices).toFixed(2)}\n${rows}`);
      }
      // reviews
      if (reviews.length) {
        const rb = { 'none': 0, '<100': 0, '100-499': 0, '500-999': 0, '1000+': 0 };
        reviews.forEach(n => { if (n == null) rb['none']++; else if (n === 0) rb['none']++; else if (n < 100) rb['<100']++; else if (n < 500) rb['100-499']++; else if (n < 1000) rb['500-999']++; else rb['1000+']++; });
        out.push(`  Reviews: none:${rb['none']} <100:${rb['<100']}(${pct(rb['<100'], L.length)}) 100-499:${rb['100-499']} 500-999:${rb['500-999']} 1000+:${rb['1000+']}   <- <100-review share = room for new entrants ('none' incl. links without shown count)`);
        const rHi = ratings.filter(r => r >= 4.5).length, rMid = ratings.filter(r => r >= 4 && r < 4.5).length, rLo = ratings.filter(r => r < 4).length;
        out.push(`  Rating: ≥4.5★ ${rHi} | 4.0-4.4★ ${rMid} | <4.0★ ${rLo} (with rating ${ratings.length})`);
      }
      // top
      const top = [...L].filter(r => r.reviews).sort((a, b) => b.reviews - a.reviews).slice(0, 8)
        .map((r, i) => `  ${i + 1}. ${String(r.reviews).padStart(6)} rvw ${r.rating ?? '-'}★ $${r.price ?? '-'} ${String(r.sales_note ?? '-').padStart(5)}/mo ${r.sponsored ? '[ad]' : '   '}${(r.title || '').slice(0, 40)}`).join('\n');
      if (top) out.push(`  Review TOP8:\n${top}`);
      return out.join('\n');
    };

    // grouping is rule-table driven (term -> subsample filter); no match = full sample
    // to group a new term, just add a rule to KW_GROUPS, no logic change
    const rule = Object.entries(CFG.KW_GROUPS).find(([pat]) => new RegExp(pat, 'i').test(kw));
    const lines = [`📊 ${kw} (term sample ${N} ASINs)`, ''];
    if (rule) {
      const [pat, grp] = rule;
      const inG = items.filter(grp.test), outG = items.filter(r => !grp.test);
      lines.push(sub(grp.name, inG), stats(inG));
      if (outG.length) lines.push('', sub(grp.restName, outG), stats(outG), '  ↑ ' + grp.note);
    } else {
      lines.push(sub('Full sample', items), stats(items));
    }
    return lines.join('\n');
  }

  // analysis report overlay (floating layer, readable on wide screens)
  function showReport(text) {
    let ov = document.getElementById('as-report');
    if (ov) ov.remove();
    ov = document.createElement('div');
    ov.id = 'as-report';
    ov.style.cssText = 'position:fixed;top:60px;right:250px;z-index:999998;background:#12161f;color:#d8e0ee;border:1px solid #3a82f7;border-radius:8px;padding:14px;font:12px/1.7 monospace;max-width:560px;max-height:78vh;overflow:auto;white-space:pre;box-shadow:0 4px 24px rgba(0,0,0,.5)';
    ov.textContent = text;
    const close = document.createElement('div');
    close.textContent = '✕ Close';
    close.style.cssText = 'position:sticky;top:0;background:#12161f;color:#8fbf8f;cursor:pointer;text-align:right;margin-bottom:6px';
    close.onclick = () => ov.remove();
    ov.prepend(close);
    document.body.appendChild(ov);
  }

  function download(name, text, mime) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: mime }));
    a.download = name;
    a.click();
  }

  // ================= Startup =================
  renderPanel();
  document.body.appendChild(panel);
  armAutoOnLoad(); // resume across page loads

  // one initial extraction pass without scrolling (baseline check)
  setTimeout(() => {
    const r = extractAllVisible(pageSeen);
    sessionStorage.setItem('as_scout_page_seen', JSON.stringify([...pageSeen]));
    panelLog(`Initial capture ${r.fresh} (no scroll)`);
  }, 1200);

  // persist dedup marks on page unload (sessionStorage)
  window.addEventListener('beforeunload', () => {
    sessionStorage.setItem('as_scout_page_seen', JSON.stringify([...pageSeen]));
  });
})();

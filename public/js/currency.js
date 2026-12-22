/**
 * Prices in the visitor's own currency (owner, 10 Dec 2026).
 *
 * Loaded on every storefront page (site_theme.py). A visitor in India sees
 * nothing change. Anyone else sees the ₹ amounts on the page converted to their
 * currency, with a bar that says so and a button back to rupees. The country
 * comes from the visitor's IP address only (owner, 10 Dec 2026).
 *
 * DISPLAY ONLY. Only text on screen is rewritten: the cart, data attributes,
 * structured data, analytics and every request keep rupees, and Razorpay
 * charges rupees -- so checkout always shows the rupee figure as well.
 *
 * The Worker's /currency.json decides the currency (utils/currency.js) and
 * answers rupees to search and shopping crawlers.
 */
(function () {
  'use strict';
  if (window.IACCurrency) return;

  var CACHE_KEY = 'iac_currency';        // { d: { country, currency, rate }, t }, this visit only
  var CHOICE_KEY = 'iac_currency_choice'; // 'INR' = the visitor asked for rupees
  var TTL = 3600 * 1000;                  // then the IP is looked up again
  var NAMES = { USD: 'US dollars', GBP: 'British pounds', EUR: 'euros', AED: 'UAE dirhams', SAR: 'Saudi riyals', QAR: 'Qatari riyals', KWD: 'Kuwaiti dinars', OMR: 'Omani rials', BHD: 'Bahraini dinars', CAD: 'Canadian dollars', AUD: 'Australian dollars', SGD: 'Singapore dollars', NPR: 'Nepalese rupees', NZD: 'New Zealand dollars' };

  // Pages about money already paid, or about rules written in rupees.
  var RUPEE_PAGES = /^\/(admin|track|order-help|support|review|refund-upi|shipping-policy|return-policy|refund-policy|terms|privacy-policy|about|contact|copyright)(\/|$)/;
  // Parts of a page that show a placed order, or that another script types into.
  var RUPEE_BLOCKS = 'script,style,noscript,textarea,input,select,h1,title,[data-rupees],#successScreen,#iacGuestOrdersModal,#acct-orders-panel,.iac-cur-bar';
  // Sentences about delivery inside India: converting them would promise free
  // delivery abroad. They stay as written.
  var INDIA_ONLY = /cash on delivery|\bcod\b|free (?:cod |home )?(?:delivery|shipping)|ships? free|\bprepaid\b|anywhere in india|\bunder ₹|on delivery/i;
  var AMOUNT = /₹\s?(\d[\d,]*(?:\.\d+)?)/g;

  var isCheckout = /^\/checkout(\/|$)/.test(location.pathname);
  var state = null;         // { country, currency, rate } when converting
  var viewer = null;        // last answer, even when it is rupees
  var fmt = null;
  var observer = null;
  var touched = [];         // text nodes we changed: { __inr, __shown }

  function ls(store, key, val) {
    try {
      var s = window[store];
      if (val === undefined) return s.getItem(key);
      if (val === null) s.removeItem(key); else s.setItem(key, val);
    } catch (e) { /* private mode */ }
    return null;
  }
  function choseRupees() { return ls('localStorage', CHOICE_KEY) === 'INR'; }

  function formatter(d) {
    // Currencies worth less than about a rupee read better without decimals.
    var opts = { style: 'currency', currency: d.currency };
    if (d.rate >= 0.5) { opts.minimumFractionDigits = 0; opts.maximumFractionDigits = 0; }
    try { return new Intl.NumberFormat('en-US', opts); }
    catch (e) { return null; }
  }
  function money(rupees) { return fmt.format(rupees * state.rate); }

  function convertText(text, withRupees) {
    return text.replace(AMOUNT, function (all, n) {
      var v = Number(String(n).replace(/,/g, ''));
      if (!isFinite(v)) return all;
      return money(v) + (withRupees && v > 0 ? ' (' + all.replace(/\s/g, '') + ')' : '');
    });
  }

  function convertNode(node) {
    var text = node.data;
    if (node.__shown === text && node.__rate === state.currency) return;
    if (text.indexOf('₹') === -1) return;
    var el = node.parentElement;
    if (!el || el.closest(RUPEE_BLOCKS)) return;
    if (INDIA_ONLY.test(text)) return;
    // What the customer is about to pay: their currency and the rupee charge.
    var both = isCheckout && !!el.closest('#totalAmt,.btn-pay,#btnPay,button[onclick*="submitOrder"]');
    var shown = convertText(text, both);
    if (shown === text) return;
    if (node.__inr === undefined) touched.push(node);
    node.__inr = text;
    node.__shown = shown;
    node.__rate = state.currency;
    node.data = shown;
  }
  function walk(root) {
    if (root.nodeType === 3) { convertNode(root); return; }
    if (root.nodeType !== 1) return;
    if (root.matches(RUPEE_BLOCKS)) return;
    var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var list = [];
    while (w.nextNode()) if (w.currentNode.data.indexOf('₹') !== -1) list.push(w.currentNode);
    list.forEach(convertNode);
  }
  function restore() {
    touched.forEach(function (n) {
      if (n.data === n.__shown) n.data = n.__inr;
      n.__inr = n.__shown = n.__rate = undefined;
    });
    touched = [];
  }

  function watch() {
    if (observer) return;
    observer = new MutationObserver(function (records) {
      if (!state) return;
      records.forEach(function (r) {
        if (r.type === 'characterData') convertNode(r.target);
        else r.addedNodes.forEach(walk);
      });
      if (touched.length > 400) touched = touched.filter(function (n) { return n.isConnected; });
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // ── The bar that says what is being shown ──────────────────────────────────
  var CSS = '.iac-cur-bar{position:relative;z-index:60;display:flex;flex-wrap:wrap;gap:.15rem .75rem;align-items:center;justify-content:center;'
    + 'padding:.5rem 1rem;background:#2a211a;color:#f6f1e8;font:500 .8rem/1.4 Jost,system-ui,-apple-system,sans-serif;text-align:center;letter-spacing:.01em}'
    + '.iac-cur-bar button{background:none;border:0;padding:.2rem 0;color:#e6c98a;font:inherit;font-weight:600;text-decoration:underline;text-underline-offset:3px;cursor:pointer}'
    + '.iac-cur-bar button:focus-visible{outline:2px solid #e6c98a;outline-offset:2px}'
    + '.iac-cur-pay{margin:.5rem 0 0;font-size:.78rem;line-height:1.5;color:var(--cream-dim,#7a6a55)}';
  function addStyle() {
    if (document.getElementById('iac-cur-style')) return;
    var s = document.createElement('style');
    s.id = 'iac-cur-style'; s.textContent = CSS;
    document.head.appendChild(s);
  }
  function nameOf(cur) { return NAMES[cur] || cur; }
  function drawBar() {
    var bar = document.querySelector('.iac-cur-bar');
    if (!viewer || viewer.currency === 'INR') { if (bar) bar.remove(); return; }
    addStyle();
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'iac-cur-bar';
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', 'Currency');
      // Scroll anchoring would hide a bar added above a page still at its top.
      var atTop = window.scrollY < 4;
      document.body.insertBefore(bar, document.body.firstChild);
      if (atTop) requestAnimationFrame(function () { window.scrollTo(0, 0); });
    }
    var on = !!state;
    bar.textContent = '';
    var msg = document.createElement('span');
    msg.textContent = on ? 'Prices shown in ' + nameOf(viewer.currency) + ' (approximate). You pay in Indian rupees.' : 'Prices shown in Indian rupees (₹).';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = on ? 'Show in ₹' : 'Show in ' + nameOf(viewer.currency);
    btn.addEventListener('click', function () { ls('localStorage', CHOICE_KEY, on ? 'INR' : null); render(); });
    bar.appendChild(msg); bar.appendChild(btn);
  }
  function drawPayNote() {
    if (!isCheckout) return;
    var total = document.getElementById('orderTotal');
    var note = document.querySelector('.iac-cur-pay');
    if (!state || !total) { if (note) note.remove(); return; }
    if (note) return;
    note = document.createElement('p');
    note.className = 'iac-cur-pay';
    note.setAttribute('data-rupees', '');
    note.textContent = 'You are charged the rupee (₹) amount. Your bank converts it at its own rate, so the final figure can differ slightly.';
    total.parentNode.insertBefore(note, total.nextSibling);
  }

  function render() {
    var want = viewer && viewer.currency !== 'INR' && viewer.rate > 0 && !choseRupees() && !RUPEE_PAGES.test(location.pathname);
    restore();
    state = null; fmt = null;
    if (want) {
      fmt = formatter(viewer);
      if (fmt) state = viewer;
    }
    if (state) { walk(document.body); watch(); }
    if (!RUPEE_PAGES.test(location.pathname)) { drawBar(); drawPayNote(); }
    // Only decides how delivery is shown. India only since 22 Dec 2026 (owner), so a
    // visitor abroad orders for an address in India at Indian delivery rates.
    api.abroad = false;
    // Hides the "free delivery on prepaid" bar and card lines (site_theme.py): India only.
    document.documentElement.classList.toggle('iac-abroad', api.abroad);
    // The cart drawer words its shipping line by where the visitor is.
    try { if (typeof window.updateCartUI === 'function') window.updateCartUI(); } catch (e) { /* page without a cart */ }
  }

  // ── Visits from abroad, for the admin's country report ─────────────────────
  // Anonymous: the page's path, and whether a book went into the cart or an
  // order was placed. No cookie, no id; the server keeps no IP address either
  // (utils/visitor-log.js). Nothing is sent for visitors in India, unless the
  // device's clock is on another country's time: likely a VPN set to India.
  var told = false, had = 0, ordered = false, zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { zone = ''; }
  var HOME_CLOCK = /^$|^Asia\/(Kolkata|Calcutta)$|^(UTC|GMT)$|^Etc\//;
  var ACTS = ['pointerdown', 'touchstart', 'wheel', 'keydown'];
  function cartCount() {
    try {
      return (JSON.parse(ls('localStorage', 'akshar_cart') || '[]') || [])
        .reduce(function (n, i) { return n + (Number(i && (i.qty || i.quantity)) || 1); }, 0);
    } catch (e) { return 0; }
  }
  function tell(what, more) {
    try {
      var d = more || {};
      d.e = what; d.p = location.pathname; d.z = zone;
      navigator.sendBeacon('/visit-log', JSON.stringify(d));
    } catch (e) { /* statistics only */ }
  }
  function leaving() {
    var n = cartCount();
    if (n > had) tell('cart');
    had = n;
    var done = document.getElementById('successScreen');
    if (!ordered && done && done.style.display === 'block') { ordered = true; tell('ordered'); }
  }
  function acted() {
    ACTS.forEach(function (a) { window.removeEventListener(a, acted, true); });
    tell('act');
  }
  function visit() {
    if (told || !viewer || !viewer.country || navigator.webdriver || !navigator.sendBeacon) return;
    if (viewer.country === 'IN' && HOME_CLOCK.test(zone)) return;
    if (document.prerendering) { document.addEventListener('prerenderingchange', visit, { once: true }); return; }
    told = true;
    had = cartCount();
    var from = '';
    try { from = document.referrer ? new URL(document.referrer).hostname : ''; } catch (e) { from = ''; }
    var tags = location.search.match(/(?:gclid|gbraid|wbraid|gad_source|fbclid)(?==)|utm_source=[\w.-]{1,30}/g) || [];
    tell('view', { r: from, t: tags.join(' ') });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') leaving(); });
    window.addEventListener('pagehide', leaving);
    ACTS.forEach(function (a) { window.addEventListener(a, acted, { capture: true, passive: true }); });
  }

  function load() {
    var cached = null;
    try { cached = JSON.parse(ls('sessionStorage', CACHE_KEY) || 'null'); } catch (e) { cached = null; }
    if (cached && cached.d && cached.d.currency && Date.now() - cached.t < TTL) {
      viewer = cached.d; render(); visit(); return;
    }
    fetch('/currency.json', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.currency) return;
        ls('sessionStorage', CACHE_KEY, JSON.stringify({ d: d, t: Date.now() }));
        viewer = d; render(); visit();
      })
      .catch(function () { /* rupees stay on screen */ });
  }

  var api = window.IACCurrency = {
    abroad: false,
    /** The rupee text of an element, for scripts that read a price off the page. */
    rupeeText: function (el) {
      if (!el) return '';
      var out = '';
      var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) out += w.currentNode.data === w.currentNode.__shown ? w.currentNode.__inr : w.currentNode.data;
      return out;
    },
  };

  if (document.body && document.readyState !== 'loading') load();
  else document.addEventListener('DOMContentLoaded', load);
})();

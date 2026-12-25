/**
 * Dussehra & Diwali Sale — the storefront dressing (20 Oct – 10 Nov 2026 IST).
 *
 * 7% off every order above ₹499 on every payment mode, with coupon FESTIVE7.
 * It is not automatic: "Apply coupon" on a product page stores the code where
 * the checkout reads it (iac_checkout_coupon), or the customer types it there.
 * The till is netlify/functions/utils/site-sale.js and the checkout page
 * mirrors it, so the code, dates, threshold and percentage MUST match those two.
 *
 * Loaded on every storefront page through the IAC-THEME block (site_theme.py,
 * and utils/site-theme.js for function-rendered pages). Outside the window it
 * does nothing, and when the countdown reaches zero on an open page it removes
 * everything it added -- an ended sale must never keep advertising itself.
 *
 *   • a festive bar with a live countdown at the top of every page
 *   • a hero with a big countdown above the homepage carousel
 *   • on a product page, the price after the coupon and an "Apply coupon" button
 *   • a one-line reminder in the cart drawer
 */
(function () {
  'use strict';

  var SALE = {
    code: 'FESTIVE7',
    percent: 7,
    threshold: 499,                                   // strictly above: ₹500 qualifies
    start: Date.parse('2026-10-19T18:30:00Z'),        // 20 Oct 2026, 00:00 IST
    end: Date.parse('2026-11-10T18:29:59Z'),          // 10 Nov 2026, 23:59:59 IST
    diwali: Date.parse('2026-11-07T18:30:00Z'),       // 8 Nov 2026, 00:00 IST
  };
  var IST = 5.5 * 3600000;

  function live(now) { return now >= SALE.start && now <= SALE.end; }
  if (!live(Date.now())) return;
  if (/^\/admin(\/|$)/.test(location.pathname)) return;

  var path = location.pathname;
  var isHome = path === '/' || path === '/index.html';
  var isProduct = /^\/product\/[^/]+\/?$/.test(path);
  var isCheckout = /^\/checkout(\/|$)/.test(path);

  function istDay(t) { return Math.floor((t + IST) / 86400000); }
  function pad(n) { return n < 10 ? '0' + n : String(n); }
  function inr(n) { return '₹' + Math.round(n).toLocaleString('en-IN'); }

  /** The headline changes with the festival: Dussehra, the run-up, Diwali, last call. */
  function phase(now) {
    var today = istDay(now);
    var dussehra = istDay(SALE.start);
    var diwali = istDay(SALE.diwali);
    var d = diwali - today;
    var until = d === 1 ? 'Diwali is tomorrow' : 'Diwali in ' + d + ' days';
    if (today === dussehra) return { head: 'Happy Dussehra! 🏹', sub: until };
    if (today < diwali) return { head: 'Diwali Sale 🪔', sub: until };
    if (today === diwali) return { head: 'Happy Diwali! 🪔', sub: 'Festive Sale on till 10 Nov' };
    return { head: 'Last days! 🪔', sub: 'Festive Sale ends 10 Nov' };
  }

  var CSS = [
    '.iacf-bar{position:relative;z-index:60;background:linear-gradient(100deg,#5a0f12 0%,#8e1c13 38%,#b5470f 72%,#7a1410 100%);color:#fff6e3;font-family:"Plus Jakarta Sans",system-ui,-apple-system,"Segoe UI",sans-serif;text-align:center;padding:.62rem 2.4rem .7rem;line-height:1.35;font-size:.86rem;}',
    '.iacf-bar::after{content:"";position:absolute;left:0;right:0;bottom:-9px;height:9px;pointer-events:none;background:radial-gradient(circle at 7px 0,#ffb320 0 5px,transparent 5.5px) 0 0/28px 9px repeat-x,radial-gradient(circle at 21px 0,#ff7a12 0 4px,transparent 4.5px) 0 0/28px 9px repeat-x;filter:drop-shadow(0 1px 0 rgba(0,0,0,.15));}',
    '.iacf-bar b{color:#ffd56b;font-weight:800;letter-spacing:.01em;}',
    '.iacf-bar .iacf-sep{opacity:.55;margin:0 .45rem;}',
    '.iacf-bar .iacf-sub{color:#ffe7b0;}',
    '.iacf-bar .iacf-clock{display:inline-flex;gap:.25rem;align-items:center;margin-left:.35rem;font-variant-numeric:tabular-nums;font-weight:800;}',
    '.iacf-bar .iacf-clock span{background:rgba(0,0,0,.28);border:1px solid rgba(255,213,107,.35);border-radius:6px;padding:.05rem .32rem;color:#ffe7b0;}',
    '.iacf-bar a.iacf-shop{display:inline-block;margin-left:.6rem;padding:.2rem .7rem;border-radius:999px;background:#ffd56b;color:#4a0d0d;font-weight:800;text-decoration:none;font-size:.78rem;}',
    '.iacf-bar a.iacf-shop:hover{background:#ffe7a0;}',
    '.iacf-bar button.iacf-x{position:absolute;right:.5rem;top:50%;transform:translateY(-50%);background:none;border:0;color:#ffe7b0;font-size:1.15rem;line-height:1;cursor:pointer;padding:.3rem .45rem;opacity:.8;}',
    '@media (max-width:640px){.iacf-bar{font-size:.78rem;padding:.55rem 2rem .62rem;}.iacf-bar .iacf-hide-sm,.iacf-bar a.iacf-shop{display:none;}}',

    '.iacf-hero{position:relative;overflow:hidden;margin:1.4rem clamp(.75rem,3vw,2.5rem) .6rem;border-radius:22px;padding:clamp(1.4rem,4vw,2.6rem) clamp(1.1rem,4vw,3rem);color:#fff6e3;font-family:"Plus Jakarta Sans",system-ui,sans-serif;',
    'background:radial-gradient(120% 140% at 85% 10%,rgba(255,179,32,.35) 0,transparent 45%),radial-gradient(90% 120% at 10% 100%,rgba(255,122,18,.28) 0,transparent 50%),linear-gradient(135deg,#3d0a0c 0%,#6e1512 45%,#8e2a10 100%);box-shadow:0 18px 44px rgba(70,10,10,.28);}',
    '.iacf-hero::before{content:"";position:absolute;left:0;right:0;top:0;height:14px;background:radial-gradient(circle at 10px 4px,#ffb320 0 6px,transparent 6.5px) 0 0/40px 14px repeat-x,radial-gradient(circle at 30px 4px,#ff7a12 0 5px,transparent 5.5px) 0 0/40px 14px repeat-x,linear-gradient(#2f7d32,#2f7d32) 0 0/100% 2px no-repeat;}',
    '.iacf-hero-in{position:relative;display:flex;flex-wrap:wrap;gap:1.4rem 2.4rem;align-items:center;justify-content:space-between;}',
    '.iacf-eyebrow{font-size:.78rem;font-weight:800;letter-spacing:.18em;text-transform:uppercase;color:#ffd56b;}',
    '.iacf-title{font-family:"DM Serif Display",Georgia,serif;font-size:clamp(1.9rem,5vw,3.3rem);line-height:1.05;margin:.35rem 0 .5rem;color:#fff6e3;}',
    '.iacf-title em{font-style:normal;color:#ffd56b;}',
    '.iacf-lead{font-size:clamp(.95rem,1.8vw,1.1rem);color:#ffe7b0;max-width:34rem;margin:0;}',
    '.iacf-lead b{color:#fff;}',
    '.iacf-cta{display:inline-block;margin-top:1rem;padding:.75rem 1.5rem;border-radius:999px;background:#ffd56b;color:#4a0d0d;font-weight:800;text-decoration:none;box-shadow:0 6px 18px rgba(255,179,32,.35);}',
    '.iacf-cta:hover{background:#ffe7a0;}',
    '.iacf-timer{text-align:center;}',
    '.iacf-timer-label{font-size:.72rem;font-weight:800;letter-spacing:.16em;text-transform:uppercase;color:#ffd56b;margin-bottom:.5rem;}',
    '.iacf-cd{display:flex;gap:.45rem;justify-content:center;}',
    '.iacf-cd div{min-width:64px;padding:.55rem .4rem .45rem;border-radius:14px;background:rgba(0,0,0,.28);border:1px solid rgba(255,213,107,.35);}',
    '.iacf-cd b{display:block;font-size:clamp(1.5rem,4vw,2.1rem);line-height:1;font-weight:800;font-variant-numeric:tabular-nums;color:#fff6e3;}',
    '.iacf-cd i{display:block;font-style:normal;font-size:.62rem;letter-spacing:.14em;text-transform:uppercase;color:#ffd56b;margin-top:.3rem;}',
    '.iacf-diyas{margin-top:.7rem;font-size:1.35rem;letter-spacing:.35rem;}',
    '.iacf-flame{display:inline-block;animation:iacf-flicker 2.4s ease-in-out infinite;}',
    '.iacf-flame:nth-child(2){animation-delay:.6s}.iacf-flame:nth-child(3){animation-delay:1.2s}.iacf-flame:nth-child(4){animation-delay:1.8s}',
    '@keyframes iacf-flicker{0%,100%{transform:translateY(0) scale(1);filter:drop-shadow(0 0 4px rgba(255,190,60,.7))}50%{transform:translateY(-2px) scale(1.06);filter:drop-shadow(0 0 10px rgba(255,190,60,.95))}}',
    '@media (max-width:640px){.iacf-hero-in{flex-direction:column;align-items:flex-start;}.iacf-timer{width:100%;}.iacf-cd div{min-width:0;flex:1;}}',

    '.iacf-pdp{margin:.7rem 0 .45rem;padding:.75rem .95rem;border-radius:14px;background:linear-gradient(120deg,rgba(142,28,19,.10),rgba(255,179,32,.14));border:1px solid rgba(181,71,15,.35);font-family:"Plus Jakarta Sans",system-ui,sans-serif;}',
    '.iacf-pdp-head{font-size:.72rem;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:#a3360f;}',
    '.iacf-pdp-price{font-size:1.25rem;font-weight:800;color:#8e1c13;margin-top:.2rem;}',
    '.iacf-pdp-price small{font-size:.8rem;font-weight:600;color:inherit;opacity:.85;margin-left:.35rem;}',
    '.iacf-pdp-note{font-size:.82rem;margin-top:.2rem;opacity:.9;}',
    '.iacf-pdp-apply{display:inline-flex;align-items:center;gap:.35rem;margin-top:.5rem;padding:.45rem .95rem;border-radius:999px;border:1.5px dashed #a3360f;background:#ffd56b;color:#4a0d0d;font:inherit;font-size:.82rem;font-weight:800;cursor:pointer;}',
    '.iacf-pdp-apply:hover{background:#ffe7a0;}',
    '.iacf-pdp-apply[aria-pressed="true"]{border-style:solid;background:#e9f4e4;color:#2f6b28;border-color:#5d9b55;cursor:default;}',
    '.iacf-pdp-clock{font-size:.8rem;margin-top:.35rem;font-weight:700;font-variant-numeric:tabular-nums;color:#a3360f;}',
    'html:not(.iac-light):not([data-theme="light"]) .iacf-pdp-head,html:not(.iac-light):not([data-theme="light"]) .iacf-pdp-clock{color:#ffb35a;}',
    'html:not(.iac-light):not([data-theme="light"]) .iacf-pdp-price{color:#ffd56b;}',

    '.iacf-cart{margin:0 0 .6rem;padding:.5rem .7rem;border-radius:10px;background:linear-gradient(120deg,rgba(142,28,19,.12),rgba(255,179,32,.16));font-size:.78rem;line-height:1.35;}',
    '@media (prefers-reduced-motion:reduce){.iacf-flame{animation:none;}}',
  ].join('\n');

  function addStyle() {
    if (document.getElementById('iacf-style')) return;
    var s = document.createElement('style');
    s.id = 'iacf-style';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  // ── Top bar ────────────────────────────────────────────────────────────────
  var BAR_KEY = 'iacf_bar_closed';
  function barClosed() { try { return sessionStorage.getItem(BAR_KEY) === '1'; } catch (e) { return false; } }

  function addBar(now) {
    if (barClosed() || document.querySelector('.iacf-bar')) return;
    var p = phase(now);
    var bar = document.createElement('div');
    bar.className = 'iacf-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Dussehra and Diwali Sale');
    bar.innerHTML =
      '<b class="iacf-phase">' + p.head + '</b><span class="iacf-sep">·</span>' +
      '<span><b>' + SALE.percent + '% off</b> on orders above ₹' + SALE.threshold + '</span>' +
      '<span class="iacf-hide-sm"><span class="iacf-sep">·</span><span class="iacf-sub">Use code ' + SALE.code + '</span></span>' +
      '<span class="iacf-sep">·</span><span class="iacf-hide-sm">Ends in</span>' +
      '<span class="iacf-clock" aria-live="off"><span data-iacf="d">--</span>d<span data-iacf="h">--</span>:<span data-iacf="m">--</span>:<span data-iacf="s">--</span></span>' +
      (isCheckout ? '' : '<a class="iacf-shop" href="/books/">Shop now</a>') +
      '<button type="button" class="iacf-x" aria-label="Hide the sale bar">×</button>';
    bar.querySelector('.iacf-x').addEventListener('click', function () {
      try { sessionStorage.setItem(BAR_KEY, '1'); } catch (e) { /* private mode */ }
      bar.remove();
    });
    document.body.insertBefore(bar, document.body.firstChild);
  }

  // ── Homepage hero ──────────────────────────────────────────────────────────
  function addHero(now) {
    if (!isHome || document.querySelector('.iacf-hero')) return;
    var anchor = document.getElementById('promoCarousel');
    if (!anchor || !anchor.parentNode) return;
    var p = phase(now);
    var hero = document.createElement('section');
    hero.className = 'iacf-hero';
    hero.setAttribute('aria-label', 'Dussehra and Diwali Sale');
    hero.innerHTML =
      '<div class="iacf-hero-in">' +
        '<div>' +
          '<div class="iacf-eyebrow">' + p.head + ' · ' + p.sub + '</div>' +
          '<h2 class="iacf-title">Dussehra &amp; Diwali <em>Sale</em></h2>' +
          '<p class="iacf-lead"><b>' + SALE.percent + '% off</b> on every order above <b>₹' + SALE.threshold + '</b> with code <b>' + SALE.code + '</b> — tap “Apply coupon” on any book page. Valid on Pay Now and Cash on Delivery. Gift a book this festive season.</p>' +
          '<a class="iacf-cta" href="/books/">Shop the Festive Sale →</a>' +
        '</div>' +
        '<div class="iacf-timer">' +
          '<div class="iacf-timer-label">Sale ends in</div>' +
          '<div class="iacf-cd">' +
            '<div><b data-iacf="d">--</b><i>Days</i></div>' +
            '<div><b data-iacf="h">--</b><i>Hours</i></div>' +
            '<div><b data-iacf="m">--</b><i>Mins</i></div>' +
            '<div><b data-iacf="s">--</b><i>Secs</i></div>' +
          '</div>' +
          '<div class="iacf-diyas" aria-hidden="true"><span class="iacf-flame">🪔</span><span class="iacf-flame">🪔</span><span class="iacf-flame">🪔</span><span class="iacf-flame">🪔</span></div>' +
        '</div>' +
      '</div>';
    anchor.parentNode.insertBefore(hero, anchor);
  }

  // ── Product page ───────────────────────────────────────────────────────────
  function productPrice() {
    // The text is the live price (admin overrides rewrite it after load); the
    // attribute and the page's currentItem are what was baked.
    var el = document.querySelector('[data-sale-anchor] [data-product-price], .price-row [data-product-price], [data-product-price]');
    var fromText = el ? parseFloat(String((window.IACCurrency ? window.IACCurrency.rupeeText(el) : el.textContent) || '').replace(/[^\d.]/g, '')) : 0;
    if (fromText > 0) return fromText;
    if (el && Number(el.getAttribute('data-product-price')) > 0) return Number(el.getAttribute('data-product-price'));
    /* global currentItem */
    if (typeof currentItem !== 'undefined' && currentItem && Number(currentItem.price) > 0) return Number(currentItem.price);
    return 0;
  }

  function addProductBox() {
    if (!isProduct || document.querySelector('.iacf-pdp')) return;
    var anchor = document.querySelector('[data-sale-anchor], .price-row, .product-price-row');
    if (!anchor || !anchor.parentNode) return;
    var box = document.createElement('div');
    box.className = 'iacf-pdp';
    box.innerHTML =
      '<div class="iacf-pdp-head">🪔 Dussehra &amp; Diwali Sale</div>' +
      '<div class="iacf-pdp-body"></div>' +
      '<div class="iacf-pdp-clock">Ends in <span data-iacf="d">--</span>d <span data-iacf="h">--</span>h <span data-iacf="m">--</span>m <span data-iacf="s">--</span>s</div>';
    anchor.parentNode.insertBefore(box, anchor.nextSibling);
    renderProductBox();
  }

  // The checkout's coupon slot (COUPON_KEY / SCRATCH_KEY in the checkout page).
  var COUPON_KEY = 'iac_checkout_coupon';
  function couponApplied() {
    try { return String(localStorage.getItem(COUPON_KEY) || '').toUpperCase() === SALE.code; } catch (e) { return false; }
  }
  function applyCoupon() {
    try {
      localStorage.setItem(COUPON_KEY, SALE.code);
      localStorage.removeItem('iac_scratch_card');      // one code at a time
    } catch (e) { /* private mode: they can still type it at checkout */ }
    lastRender = '';
    renderProductBox();
    var note = document.querySelector('.iacf-cart');
    if (note) { note.remove(); addCartNote(); }
  }

  var lastRender = '';
  function renderProductBox() {
    var body = document.querySelector('.iacf-pdp .iacf-pdp-body');
    if (!body) return;
    var price = productPrice();
    var applied = couponApplied();
    var key = price + '|' + applied;
    if (key === lastRender) return;
    lastRender = key;
    var html;
    if (price > SALE.threshold) {
      var off = Math.floor(price * SALE.percent / 100);
      html = '<div class="iacf-pdp-price">' + inr(price - off) + '<small>with ' + SALE.code + ' (save ' + inr(off) + ')</small></div>';
    } else {
      var more = price > 0 ? (SALE.threshold + 1) - price : 0;
      html = '<div class="iacf-pdp-note"><b>' + SALE.percent + '% off</b> your whole order above ₹' + SALE.threshold +
        (more > 0 ? ' — add ' + inr(more) + ' more in books to unlock it.' : '.') + '</div>';
    }
    html += applied
      ? '<button type="button" class="iacf-pdp-apply" aria-pressed="true" disabled>✓ ' + SALE.code + ' applied — ' + SALE.percent + '% off at checkout</button>'
      : '<button type="button" class="iacf-pdp-apply" aria-pressed="false">🏷️ Apply coupon ' + SALE.code + '</button>';
    body.innerHTML = html;
    var btn = body.querySelector('.iacf-pdp-apply:not([disabled])');
    if (btn) btn.addEventListener('click', applyCoupon);
  }

  // ── Cart drawer ────────────────────────────────────────────────────────────
  function addCartNote() {
    var footer = document.getElementById('cartFooter');
    if (!footer || footer.querySelector('.iacf-cart')) return;
    var note = document.createElement('div');
    note.className = 'iacf-cart';
    note.innerHTML = '🪔 <b>Festive Sale:</b> ' + SALE.percent + '% off orders above ₹' + SALE.threshold + ' with code <b>' + SALE.code + '</b>' +
      (couponApplied() ? ' — applied, you will see it at checkout.' : ' — tap “Apply coupon” on a book page, or enter it at checkout.');
    footer.insertBefore(note, footer.firstChild);
  }

  // ── Countdown ──────────────────────────────────────────────────────────────
  function removeAll() {
    var nodes = document.querySelectorAll('.iacf-bar, .iacf-hero, .iacf-pdp, .iacf-cart, #iacf-style');
    for (var i = 0; i < nodes.length; i++) nodes[i].remove();
  }

  var timer = null;
  function tick() {
    var now = Date.now();
    var left = SALE.end - now;
    if (left <= 0) { removeAll(); if (timer) clearInterval(timer); return; }
    var parts = {
      d: pad(Math.floor(left / 86400000)),
      h: pad(Math.floor((left % 86400000) / 3600000)),
      m: pad(Math.floor((left % 3600000) / 60000)),
      s: pad(Math.floor((left % 60000) / 1000)),
    };
    var cells = document.querySelectorAll('[data-iacf]');
    for (var i = 0; i < cells.length; i++) {
      var v = parts[cells[i].getAttribute('data-iacf')];
      if (v !== undefined && cells[i].textContent !== v) cells[i].textContent = v;
    }
    // The headline moves on at midnight IST without a reload.
    var head = document.querySelector('.iacf-bar .iacf-phase');
    if (head) { var p = phase(now).head; if (head.textContent !== p) head.textContent = p; }
    renderProductBox();
  }

  function init() {
    if (!live(Date.now())) return;
    addStyle();
    addBar(Date.now());
    addHero(Date.now());
    addProductBox();
    addCartNote();
    tick();
    timer = setInterval(tick, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

// Christmas at Ink & Chai. Decoration only, independent of the sale above.
(function christmas() {
  'use strict';
  const start = Date.parse('2026-12-24T00:00:00+05:30');
  const end = Date.parse('2027-01-01T00:00:00+05:30');
  const active = () => Date.now() >= start && Date.now() < end;
  const path = location.pathname;
  const home = path === '/' || path === '/index.html';
  if (!active() || /^\/(admin|checkout|cart|pay|payment|refund-upi|track|support|order-help|review|account|orders|login|thank-you)(\/|$)/i.test(path)) return;
  const root = document.documentElement;
  if (root.classList.contains('iac-noel')) return;
  const nav = document.querySelector('body > nav:not(.mob-nav), body > header');
  if (!nav || !nav.querySelector('a.nav-logo,a.logo')) return;

  // A sprig above the wordmark fits without taking space from the search box.
  const holly = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 42 26">
    <path fill="#206445" d="M21 21 Q17 12 12 13 Q14 8 7 7 Q10 4 3 0 Q13 4 16 1 Q15 6 22 6 Q19 10 24 14Z"/>
    <path fill="#39845a" d="M21 20 Q25 15 24 11 Q30 13 31 6 Q35 9 42 5 Q37 11 40 15 Q34 14 34 21 Q28 18 27 23Z"/>
    <path stroke="#dfbf6b" d="M20 18 9 5m15 14 12-8"/>
    <g stroke="#762128" stroke-width=".6" fill="#c42731"><circle cx="17" cy="20" r="4.1"/><circle cx="22.5" cy="16.2" r="4"/><circle cx="24" cy="21.6" r="4"/></g>
    <path stroke="#fff1c8" stroke-linecap="round" d="m15 19 1-1m4.5-2.5 1-1m.5 6 1-1"/>
  </svg>`);
  const style = document.createElement('style');
  style.textContent = `
    html.iac-noel { --pine:#164d3c; --berry:#932332; --fir:#124535; }
    html.iac-noel:not([data-theme=light]):not(.iac-light) { --pine:#b9dbc1; --berry:#f2a49b; }
    html.iac-noel body > .promo { background:#8e1e2d!important; color:#fff8e8!important; }
    html.iac-noel body > .promo strong {color:inherit!important}
    html.iac-noel body :is(a.nav-logo,a.logo) {color:var(--pine)!important; position:relative}
    html.iac-noel body :is(a.nav-logo,a.logo)::after {
      content:""; position:absolute; width:.96em; height:.62em; top:-.34em; right:-.46em;
      pointer-events:none; background:url("data:image/svg+xml,${holly}") center/contain no-repeat;
    }
    html.iac-noel body .nav-cart-wrap .btn-nav,
    html.iac-noel body .iac-new { background:var(--fir)!important; border-color:var(--fir)!important; color:#fff6df!important }
    html.iac-noel body .iac-off { background:#952032!important; color:#fff9e9!important }
    html.iac-noel body :is(.section-title,.shelf-title) { color:var(--pine)!important }
    html.iac-noel body :is(.section-title,.shelf-title) em { color:var(--berry)!important }
    html.iac-noel body .home-merch-block:first-child {padding-top:clamp(6px,1vw,14px)!important}
    html.iac-noel body .home-merch-heading .btn-ghost {color:var(--pine)!important}
    html.iac-noel body footer {background:#0b342b!important}
    html.iac-noel body .noel-greeting {
      position:relative; isolation:isolate; overflow:hidden; text-align:center;
      background:#0a342b; color:#fff2d8; display:flex; align-items:center; justify-content:center;
      font:500 16px/1.25 var(--t-display,Georgia,serif); letter-spacing:.015em;
    }
    .noel-greeting .noel-star {color:#ffcf73; font-size:13px; margin:0 14px}
    html.iac-noel body .noel-ribbon {padding:6px;font-size:18px!important; box-shadow:inset 0 -1px #bd9357}
    .noel-scene {
      --art:url("/images/christmas-bookshop.webp");
      height:clamp(192px,20vw,400px);
      background:#08291f var(--art) center / 129% 100% no-repeat!important;
    }
    .noel-scene::before,.noel-scene::after {
      content:""; position:absolute; inset:0 auto 0 0; width:50%; z-index:-1;
      background:var(--art) left center/auto 100% no-repeat;
      mask-image:linear-gradient(to right,black 56%,transparent 77%);
    }
    .noel-scene::after {
      left:auto; right:0; background-position:right center;
      mask-image:linear-gradient(to left,black 56%,transparent 77%);
    }
    .noel-letter {margin-bottom:2.7%; text-shadow:0 2px 10px #001a14}
    html.iac-noel body .noel-heading,html.iac-noel body .noel-heading i,html.iac-noel body .noel-ribbon {
      font-family:var(--t-display,Georgia,serif)!important;
    }
    .noel-heading {font-size:clamp(48px,6.25vw,116px); line-height:1.05; font-weight:600; letter-spacing:-.035em}
    .noel-heading i {color:#ffda8c; font-family:inherit; font-weight:500; font-style:italic}
    .noel-signature {
      font:500 clamp(11px,.88vw,17px)/1.5 var(--t-sans,system-ui,sans-serif);
      color:#fae9c6; letter-spacing:.27em; text-transform:uppercase; margin:12px auto 0;
      display:flex; align-items:center; justify-content:center; gap:14px;
    }
    .noel-signature::before,.noel-signature::after {content:"";width:42px;height:1px;background:#dfbc70}
    .noel-flourish {display:block; margin:0 auto .5vw; color:#ffda8c; width:clamp(64px,6.5vw,118px);height:auto}
    .noel-snow,.noel-drift {
      display:block; position:absolute; width:100%; height:100%; left:0; top:0;
      z-index:-1; pointer-events:none; user-select:none;
    }
    html.iac-noel body nav .noel-drift {height:calc(100% + 20px)}
    .noel-scene .noel-pause {
      position:absolute; bottom:8px; right:10px; display:grid; place-items:center;
      width:34px; height:34px; padding:0; cursor:pointer; border-radius:50%;
      border:1px solid #fff9; background:#072c24ce; color:#fff9e9;
    }
    .noel-scene .noel-pause:hover {background:#06291f}
    .noel-scene .noel-pause:focus-visible {outline:2px solid #ffdc86; outline-offset:2px}
    .noel-scene .noel-pause[hidden] {display:none}
    @media(prefers-reduced-motion:reduce){.noel-scene .noel-pause {display:none}}
    .noel-pause::before {content:""; width:10px; height:12px; box-sizing:border-box; border-inline:3px solid currentColor}
    .noel-pause[data-paused]::before {border:6px solid transparent; border-left:10px solid currentColor; margin-left:7px}
    @media(max-width:700px){
      .noel-scene .noel-pause {bottom:4px;right:5px;width:28px;height:28px}
    }
    @media(max-width:950px){
      .noel-scene {--art:url("/images/christmas-bookshop-small.webp");height:24vw}
      .noel-heading {font-size:5.85vw}
      .noel-letter {margin-bottom:3%}
      .noel-signature {margin-top:7px;font-size:10px}
    }
    @media(max-width:700px){
      .noel-scene {height:38vw;background-size:100% 100%!important}
      .noel-scene::before,.noel-scene::after {display:none}
      .noel-heading {font-size:8.2vw;line-height:.95}
      .noel-heading i {display:block}
      .noel-flourish {width:13vw;margin-bottom:1vw}
      .noel-letter {margin:0 4vw 4vw 0}
      .noel-signature {margin-top:2.1vw;font-size:2.1vw;letter-spacing:.16em}
      .noel-signature::before,.noel-signature::after {display:none}
      html.iac-noel body .noel-ribbon {font-size:16px!important}
    }
  `;
  const greeting = document.createElement('div');
  greeting.className = 'noel-greeting ' + (home ? 'noel-scene' : 'noel-ribbon');
  const star = '<span class="noel-star" aria-hidden="true">✦</span>';
  greeting.innerHTML = home ? `
    <canvas class="noel-snow" aria-hidden="true"></canvas>
    <button hidden type="button" class="noel-pause"></button>
    <div class="noel-letter">
      <svg class="noel-flourish" viewBox="0 0 100 30" fill="currentColor" aria-hidden="true">
        <path d="M50 0Q51 14 63 15Q51 16 50 30Q49 16 37 15Q49 14 50 0M26 8Q27 14 32 15Q27 16 26 22Q25 16 20 15Q25 14 26 8M74 8Q75 14 80 15Q75 16 74 22Q73 16 68 15Q73 14 74 8"/>
        <circle cx="8" cy="15" r="1.4"/><circle cx="92" cy="15" r="1.4"/>
      </svg>
      <div class="noel-heading">Merry <i>Christmas</i></div>
      <div class="noel-signature">From Ink &amp; Chai</div>
    </div>` : star + 'Merry Christmas from Ink &amp; Chai' + star;
  document.head.append(style);
  root.classList.add('iac-noel');
  nav.after(greeting);

  // The viewport carries the flakes. Each book carries its own layer of
  // snow, so swiping a shelf or replacing its contents needs no JS layout reads.
  function snowfall() {
    const sky = greeting.querySelector('.noel-snow');
    const button = greeting.querySelector('.noel-pause');
    const ledge = document.createElement('canvas');
    ledge.className = 'noel-drift';
    ledge.setAttribute('aria-hidden', 'true');
    const front = sky.getContext('2d'), top = ledge.getContext('2d');
    if (!front || !top) return;
    const cap = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 14" preserveAspectRatio="none">
      <defs><linearGradient id="ice" x2="0" y2="1">
        <stop stop-color="#fff"/><stop offset=".45" stop-color="#f5fbff"/><stop offset="1" stop-color="#b4d3e5"/>
      </linearGradient></defs>
      <path fill="url(#ice)" d="M0 0H220V9Q215 11 211 9T197 7Q193 8 191 11T183 12Q176 8 166 9T153 8Q148 5 137 6T117 6Q111 5 104 9T88 10Q82 8 78 9T67 7Q62 4 51 6T29 8Q21 8 17 11T8 12Q3 11 0 8Z"/>
      <path fill="#fff" d="M0 0H220V4Q198 2 192 6T174 5Q164 6 153 4T126 3Q114 2 105 5T85 6Q78 7 68 4T38 4Q21 3 16 7T0 5Z"/>
    </svg>`);
    const covers = ':is(.book-cover,.shelf-card-cover,.hero-cover-card,.kog-book-wrap,.bnr-sp-cover)';
    style.append(document.createTextNode(`
      body > .noel-snow {position:fixed; inset:0; z-index:12; pointer-events:none}
      html.iac-noel .shelf-card-cover {position:relative}
      html.iac-noel ${covers}::before {
        content:""; position:absolute; top:0; left:0; right:0; z-index:2;
        pointer-events:none; height:clamp(9px,1vw,13px); transform-origin:top;
        background:url("data:image/svg+xml,${cap}") center/100% 100% no-repeat;
        filter:drop-shadow(0 1px 1px #1c455866);
        animation:noel-settle 16s ease-out both;
      }
      :is(.book-card,.shelf-card):nth-child(even) ${covers}::before,
      .hero-cover-card:nth-child(even)::before {scale:-1 1; background-size:120% 100%}
      :is(.book-card,.shelf-card):nth-child(3n) ${covers}::before {
        background-position:right; background-size:145% 100%; animation-duration:13s;
      }
      @keyframes noel-settle {from {transform:scaleY(.08)} to {transform:scaleY(1)}}
      html[data-noel-paused] ${covers}::before {animation-play-state:paused}
      @media(prefers-reduced-motion:reduce){
        html.iac-noel ${covers}::before {animation:none}
        body > .noel-snow {display:none}
      }
    `));
    document.body.append(sky);
    nav.append(ledge);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    let paused = false, headerVisible = true, frame = 0, last = 0, elapsed = 0;
    try { paused = localStorage.getItem('iacSnowPaused') === '1'; } catch {}

    function field(canvas, density) {
      const width = canvas.clientWidth, height = canvas.clientHeight;
      // Bound the full-screen backing store on large and high-DPI displays.
      const scale = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(2400000 / (width * height)));
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      canvas.getContext('2d').scale(scale, scale);
      const count = Math.min(300, Math.ceil(width * height / density * (width < 701 ? 1.55 : 1)));
      const flakes = Array.from({ length: count }, () => {
        const depth = Math.random();
        return {
          x: Math.random() * width, y: Math.random() * height,
          radius: .75 + depth * depth * 2.35, speed: 23 + 45 * depth, crystal: depth > .92,
          phase: Math.random() * Math.PI * 2, opacity: .42 + depth * .54
        };
      });
      return { width, height, flakes };
    }

    let upper, lower;
    function draw(ctx, layer, dt, header) {
      const { width, height, flakes } = layer;
      const edge = height - 19;
      const small = width < 701;
      const t = reduce.matches ? 18 : elapsed;
      const depth = Math.min(1, t / 16);
      const wind = 6 + 10 * Math.sin(t * .7);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = '#fff';
      ctx.shadowColor = '#42657c99';
      ctx.shadowBlur = 2;
      for (const flake of flakes) {
        flake.x += (wind + 17 * Math.sin(t * 1.45 + flake.phase)) * dt;
        flake.y += flake.speed * dt;
        if (flake.x > width + 4) flake.x = -4;
        if (flake.x < -4) flake.x = width + 4;
        if (flake.y > (header ? edge - depth * 4 : height + 7)) {
          flake.y = -4;
          flake.x = Math.random() * width;
        }
        const r = flake.radius * (small ? .78 : 1);
        ctx.globalAlpha = flake.opacity * (header ? .78 : .84);
        if (flake.crystal) {
          ctx.save();
          ctx.translate(flake.x, flake.y);
          ctx.rotate(t * .45 + flake.phase);
          ctx.strokeStyle = header ? '#94afbc' : '#fff';
          ctx.lineWidth = small ? .85 : 1;
          ctx.lineCap = 'round';
          ctx.beginPath();
          for (let j = 0; j < 6; j++) {
            ctx.moveTo(0, 0); ctx.lineTo(0, 1.95 * r);
            ctx.moveTo(-.48 * r, 1.5 * r); ctx.lineTo(0, r); ctx.lineTo(.48 * r, 1.5 * r);
            ctx.rotate(Math.PI / 3);
          }
          ctx.stroke();
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.arc(flake.x, flake.y, r, 0, 2 * Math.PI);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
      if (!header) return;
      ctx.shadowBlur = 0;
      // Vary the growth across the ledge. Even the deepest pockets stay
      // below the navigation links and above the Christmas lettering.
      const step = small ? 2 : 3;
      const rim = x => Math.sin(x / 34) + .54 * Math.sin(x / 13) + .18 * Math.cos(x / 4);
      const amount = x => Math.min(1, depth * (1.2 + .21 * Math.cos(x / 57)));
      const high = x => edge - 1 - amount(x) * (4.7 + 1.7 * rim(x) + .4 * Math.sin(x * .53));
      const low = x => edge + 1 + (small ? .64 : 1) * amount(x) * (8.5 + 3.6 * rim(x + 64) + .5 * Math.cos(x * .47));
      const frost = ctx.createLinearGradient(0, edge - 3, 0, edge + (small ? 7 : 11));
      frost.addColorStop(0, '#fff');
      frost.addColorStop(.55, '#f2faff');
      frost.addColorStop(1, '#bcd5e2');
      ctx.beginPath();
      ctx.moveTo(0, high(0));
      for (let x = step; x < width; x += step) ctx.lineTo(x, high(x));
      ctx.lineTo(width, high(width));
      ctx.lineTo(width, low(width));
      for (let x = width - step; x > 0; x -= step) ctx.lineTo(x, low(x));
      ctx.lineTo(0, low(0));
      ctx.closePath();
      ctx.fillStyle = frost;
      ctx.shadowColor = '#17374755';
      ctx.shadowBlur = 3;
      ctx.fill();
      ctx.shadowBlur = 0;
    }

    function paint(dt) {
      if (headerVisible) draw(top, upper, dt, true);
      if (!reduce.matches) draw(front, lower, dt, false);
    }
    function resize() {
      upper = field(ledge, 3500);
      lower = field(sky, 4200);
      paint(0);
    }
    function tick(now) {
      if (reduce.matches) return sync();
      if (now - last >= 32) {
        const dt = last ? Math.min(.08, (now - last) / 1000) : 0;
        elapsed += dt;
        last = now;
        paint(dt);
      }
      frame = requestAnimationFrame(tick);
    }
    function sync() {
      cancelAnimationFrame(frame);
      last = 0;
      button.hidden = reduce.matches;
      button.toggleAttribute('data-paused', paused);
      button.title = paused ? 'Resume snowfall' : 'Pause snowfall';
      button.setAttribute('aria-label', button.title);
      root.toggleAttribute('data-noel-paused', paused || document.hidden);
      if (document.hidden) return;
      paint(0);
      if (!paused && !reduce.matches) frame = requestAnimationFrame(tick);
    }
    button.onclick = () => {
      paused = !paused;
      try { localStorage.setItem('iacSnowPaused', paused ? '1' : '0'); } catch {}
      sync();
    };
    resize();
    const sizes = new ResizeObserver(resize);
    sizes.observe(nav);
    sizes.observe(sky);
    const observer = new IntersectionObserver(([entry]) => {
      headerVisible = entry.isIntersecting;
      if (headerVisible) draw(top, upper, 0, true);
    });
    observer.observe(ledge);
    reduce.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      observer.disconnect();
      reduce.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
      root.removeAttribute('data-noel-paused');
      sky.remove();
      ledge.remove();
    };
  }

  const stopSnow = home && window.ResizeObserver && window.IntersectionObserver ? snowfall() : null;
  function expire() {
    if (active()) return;
    if (stopSnow) stopSnow();
    root.classList.remove('iac-noel');
    style.remove();
    greeting.remove();
    clearTimeout(timer);
    window.removeEventListener('pageshow', expire);
    document.removeEventListener('visibilitychange', expire);
  }
  const timer = setTimeout(expire, Math.max(0, end - Date.now()));
  window.addEventListener('pageshow', expire);
  document.addEventListener('visibilitychange', expire);
})();

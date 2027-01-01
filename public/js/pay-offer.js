/**
 * The Paytm cashback card (owner, 2 Jan 2027: "add this at checkout and product
 * detail pages, homepages", "only via cashfree", "also show effective customer
 * will pay").
 *
 * One file for every place: the Worker draws the product page's card with it
 * (withPayOffer), the homepage and the checkout run it, the tests read it.
 *
 * The offer is Paytm's and Cashfree's, not the shop's. The customer pays the
 * full price on Cashfree's page and Paytm sends the cashback later, only to
 * people who never paid with Paytm before. So the card says who gets it beside
 * the number, and that the offer has to be tapped again on Cashfree's page.
 * Whether it still runs is asked of Cashfree (netlify/functions/utils/pay-offer.js).
 *
 * Raise VERSION on every change, and the ?v= in checkout/index.html and
 * site_theme.py with it (tested): sw.js keeps scripts by their address.
 */
(function (api) {
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }
  window.IACPayOffer = api;
  api.start();
})((function () {
  'use strict';

  var VERSION = 1;
  // Delivery on an order paid online (utils/free-delivery.js, tested).
  var FREE_ABOVE = 200;
  var FEE = 40;
  var HOME_EXAMPLE = 499;
  var SAVED = 'ic_pay_offer';
  var SAVED_MS = 24 * 3600 * 1000;
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  function rupees(n) {
    var p = (Math.round(n * 100) / 100).toFixed(2).split('.');
    return '₹' + p[0].replace(/(\d)(?=(\d\d)+\d$)/g, '$1,') + (p[1] === '00' ? '' : '.' + p[1]);
  }

  /** "31 January", in Indian time. */
  function lastDay(ends) {
    var d = new Date(Date.parse(ends) + 5.5 * 3600 * 1000);
    return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()];
  }

  /** What is paid now and what it comes to after the cashback; null when the offer does not fit. */
  function sums(offer, price, freeDelivery) {
    var ship = freeDelivery || price > FREE_ABOVE ? 0 : FEE;
    var pay = price + ship;
    var effective = Math.round((pay - offer.amount) * 100) / 100;
    return price > 0 && pay >= offer.min && effective > 0 ? { pay: pay, ship: ship, effective: effective } : null;
  }

  function terms(offer) {
    return '<ol><li>Choose Cashfree at checkout and press Pay Now.</li>'
      + '<li>On Cashfree’s page tap APPLY on the PAYTM offer.</li>'
      + '<li>Pay ' + rupees(offer.min) + ' or more with the Paytm app (Paytm UPI).</li>'
      + '<li>Scratch the card in your Paytm app within 2 days. The cashback comes within 24 hours after that.</li></ol>'
      + '<div class="po-h">Who gets it</div>'
      + '<ul><li>Your first ever payment with Paytm: ' + rupees(offer.amount) + '</li>'
      + '<li>Paytm not used in the last 60 days: up to ₹300</li>'
      + '<li>Everyone else: a Paytm Gold coupon, no cashback</li></ul>'
      + '<div>Once per person, until ' + lastDay(offer.ends) + '. This offer is from Paytm and Cashfree. Paytm decides who gets it and sends the cashback. For questions, ask Paytm support.</div>';
  }

  /** The inside of the card. v: { at, pay, ship, effective, chosen, open, other } */
  function inner(offer, v) {
    var back = rupees(offer.amount);
    var pay = rupees(v.pay);
    // The homepage has no price of its own, so it shows an example.
    var home = v.at === 'home';
    var note = (home ? 'Example: pay ' : 'Pay ') + pay + (v.ship ? ' with delivery' : '') + ' through <b>Cashfree</b>, ' + back + ' comes back in your Paytm app.'
      + (home ? ' Until ' + lastDay(offer.ends) + '.' : '');
    // At checkout, with PhonePe or Razorpay ticked.
    if (v.other) note = '<b>Only with Cashfree.</b> Tap Apply to pay there, ' + back + ' comes back in your Paytm app.';
    if (v.chosen) {
      note = v.at === 'checkout'
        ? '<b>Next page:</b> tap APPLY on the PAYTM offer, then pay with the Paytm app.'
        : '<b>Saved.</b> Pay with Cashfree at checkout, and tap APPLY on the PAYTM offer there.';
    }
    return '<div class="po-t"><div class="po-s"><span class="po-n">' + back + '</span><span class="po-c">cashback</span></div>'
      + '<div class="po-m"><div class="po-a"><span class="po-pt">Pay<i>tm</i></span>'
      + '<span>for first-time users</span></div>'
      + '<div class="po-e"><span>Effective ' + (v.at === 'checkout' ? 'total' : 'price') + '</span>'
      + '<b>' + (home ? '<s>' + pay + '</s><i>→</i>' : '') + rupees(v.effective) + '</b></div>'
      + '<button type="button" class="po-go" data-po-do="apply" aria-pressed="' + !!v.chosen + '">' + (v.chosen ? '✓ Saved' : 'Apply') + '</button>'
      + '<div class="po-w">' + note
      + ' <button type="button" class="po-l" data-po-do="more" aria-expanded="' + !!v.open + '">How it works</button></div></div></div>'
      + (v.open ? '<div class="po-d">' + terms(offer) + '</div>' : '');
  }

  // The theme's own rules are "html body … !important", hence some long selectors.
  // Sizes follow the card's own width (@container): it sits in columns of every width.
  var NOTCHES = 'radial-gradient(circle at calc(var(--po-w) + 1px) 0,#0000 8px,#000 8.6px),radial-gradient(circle at calc(var(--po-w) + 1px) 100%,#0000 8px,#000 8.6px)';
  var CSS = [
    '.po{--po-r:2px;--po-stub:#1a1512;--po-gold:#ecd3a0;--po-edge:rgba(138,106,59,.55);container-type:inline-size;margin:14px 0 8px;max-width:620px;color:var(--t-ink);font-size:13px;line-height:1.45;text-align:left}',
    'html:not([data-theme="light"]):not(.iac-light) .po{--po-stub:#cfae74;--po-gold:#12100d;--po-edge:rgba(207,174,116,.5)}',
    // Books with a page theme of their own (utils/book-themes.js).
    'html[data-book-theme] .po.po{--po-stub:var(--t-btn);--po-gold:var(--t-btn-ink);--po-edge:var(--t-line-2)}',
    'html.iac-abroad .po,.price-row[style*="none"]~.po,.product-price-row[style*="none"]~.po{display:none!important}',
    '.po[data-at="home"]{max-width:1400px;margin:22px auto 26px}',
    // The checkout's own buttons are round.
    '#paymentBlock .po{--po-r:18px;max-width:none;margin:0 0 14px}#paymentBlock .po-go{border-radius:99px}',
    // The ticket: two notches are cut out where the stub tears off.
    '.po-t{--po-w:80px;position:relative;display:grid;grid-template-columns:var(--po-w) minmax(0,1fr);overflow:hidden;background:var(--t-surface);border:1px solid var(--po-edge);border-radius:var(--po-r);'
      + '-webkit-mask:' + NOTCHES + ';-webkit-mask-composite:source-in;mask:' + NOTCHES + ';mask-composite:intersect}',
    '.po-t::before,.po-t::after{content:"";position:absolute;z-index:1;left:calc(var(--po-w) - 9px);width:18px;height:18px;box-sizing:border-box;border:1px solid var(--po-edge);border-radius:50%}',
    '.po-t::before{top:-10px}.po-t::after{bottom:-10px}',
    '.po-s{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:12px 4px;background:var(--po-stub);color:var(--po-gold);text-align:center}',
    '.po-s::after{content:"";position:absolute;top:14px;bottom:14px;right:-2px;width:4px;background:radial-gradient(circle,var(--t-surface) 1.5px,#0000 1.9px) center/4px 7px repeat-y}',
    '.po-n,.po-e b{font-variant-numeric:lining-nums}',
    'html body .po .po-n{font-family:var(--t-display)!important;font-size:34px;font-weight:600;line-height:.85;letter-spacing:-.02em}',
    '.po-c{font-size:10px;font-weight:500;letter-spacing:.12em;text-transform:uppercase}',
    '.po-m{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:10px;min-width:0;padding:12px 14px 12px 17px}',
    '.po-a{grid-column:1/-1;display:flex;align-items:center;gap:7px;color:var(--t-ink-2)}',
    '.po-pt{flex:none;padding:0 6px 1px;border:1px solid rgba(0,46,110,.18);border-radius:3px;background:#fff;color:#002e6e;font-size:1em;font-weight:700;letter-spacing:-.02em;line-height:1.4}',
    '.po-pt i{font-style:normal;color:#00a3de}',
    '.po-e{display:flex;flex-wrap:wrap;align-items:baseline;column-gap:8px;margin:7px 0 5px;font-size:15px;font-weight:500;line-height:1.1}',
    'html body .po .po-e b{font-family:var(--t-display)!important;font-size:31px;font-weight:600;letter-spacing:-.01em;white-space:nowrap}',
    '.po-e s{text-decoration:none;color:var(--t-muted);font-size:.74em}.po-e i{font-family:var(--t-sans);font-style:normal;font-weight:400;font-size:.5em;color:var(--t-muted);margin:0 7px;vertical-align:.18em}',
    '.po-w{grid-column:1/-1;color:var(--t-ink-2)}.po-w b{font-weight:600;color:var(--t-ink)}',
    // Admin-made pages style every button (height, capitals).
    '.po button{letter-spacing:normal;text-transform:none}',
    '.po-l{display:inline;min-height:0;padding:0;border:0;border-radius:0;background:none;color:var(--t-ink);font-size:inherit;font-weight:500;line-height:inherit;text-decoration:underline;text-underline-offset:3px;text-decoration-color:var(--t-brand);white-space:nowrap;cursor:pointer}',
    '.po-go{min-height:42px;min-width:76px;margin:6px 0;padding:0 14px;border:1px solid var(--t-btn);border-radius:var(--po-r);background:var(--t-btn);color:var(--t-btn-ink);font-size:14px;font-weight:600;white-space:nowrap;cursor:pointer}',
    '.po-go[aria-pressed="true"]{background:none;color:var(--t-ink);border-color:var(--t-line-2)}',
    '.po-go:hover{background:var(--t-btn-hover)}.po-go[aria-pressed="true"]:hover{background:var(--t-surface-2)}',
    '.po-d{margin-top:6px;padding:13px 16px 14px;border:1px solid var(--po-edge);border-radius:var(--po-r);background:var(--t-surface);color:var(--t-ink-2)}',
    '.po-d ol,.po-d ul{margin:0 0 10px;padding:0 0 0 18px}.po-d li{margin:0 0 4px;padding:0}.po-h{margin:0 0 4px;font-weight:600;color:var(--t-ink)}',
    '@container(min-width:345px){.po-t{--po-w:88px}html body .po .po-n{font-size:37px}.po-c{letter-spacing:.13em}.po-m{padding-left:18px;column-gap:14px}}',
    // Room for the button beside all three lines.
    '@container(min-width:440px){.po-m{padding-right:20px}.po-a,.po-w{grid-column:1}.po-go{grid-area:1/2/4/3}}',
    '@container(min-width:760px){.po-t{--po-w:150px}html body .po .po-n{font-size:60px}.po-c{font-size:12.5px}.po-m{padding:18px 32px 18px 34px;font-size:15px}.po-e{font-size:18px}'
      + 'html body .po .po-e b{font-size:40px}.po-go{min-width:116px;min-height:48px;font-size:15px}}'
  ].join('');

  /** The product page's card, drawn by the Worker. '' when the offer does not fit this price. */
  function pageCard(offer, price, freeDelivery) {
    var s = sums(offer, price, freeDelivery);
    if (!s) return '';
    return '<style id="poCss">' + CSS + '</style>'
      + '<div class="po" data-at="pdp" data-nosnippet data-free="' + (freeDelivery ? 1 : 0) + '" data-offer="' + JSON.stringify(offer).replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '">'
      + inner(offer, { at: 'pdp', pay: s.pay, ship: s.ship, effective: s.effective }) + '</div>'
      + '<script src="/js/pay-offer.js?v=' + VERSION + '" defer></script>';
  }

  // ── In the browser ─────────────────────────────────────────────────────────
  function chosen() {
    try { return Date.now() - Number(localStorage.getItem(SAVED) || 0) < SAVED_MS; } catch (e) { return false; }
  }
  function choose(on) {
    try { if (on) localStorage.setItem(SAVED, String(Date.now())); else localStorage.removeItem(SAVED); } catch (e) {}
  }

  /** Draws the card into el, or empties and hides it when there is nothing to offer. */
  function paint(el, offer, v) {
    var ok = !!(offer && v && Date.now() < Date.parse(offer.ends));
    el.style.display = ok ? '' : 'none';
    if (!ok) { el.innerHTML = el._poHtml = ''; return; }
    if (!document.getElementById('poCss')) {
      var css = document.createElement('style');
      css.id = 'poCss';
      css.textContent = CSS;
      document.head.appendChild(css);
    }
    el.classList.add('po');
    v.open = el.getAttribute('data-open') === '1';
    var html = inner(offer, v);
    if (el._poHtml === html) return;
    var at = el.contains(document.activeElement) && document.activeElement.getAttribute('data-po-do');
    el.innerHTML = el._poHtml = html;
    if (at) el.querySelector('[data-po-do="' + at + '"]').focus({ preventScroll: true });
  }

  /** Taps on the card: open the conditions, or apply; then draw() again. */
  function listen(el, draw, onApply) {
    if (el._poOn) return;
    el._poOn = true;
    el.addEventListener('click', function (e) {
      var hit = e.target.closest && e.target.closest('[data-po-do]');
      if (!hit) return;
      e.preventDefault();
      if (hit.getAttribute('data-po-do') === 'more') el.setAttribute('data-open', el.getAttribute('data-open') === '1' ? '0' : '1');
      else if (onApply) onApply(hit.getAttribute('aria-pressed') === 'true');
      else choose(hit.getAttribute('aria-pressed') !== 'true');
      draw();
    });
  }

  function productPage(el) {
    var offer;
    try { offer = JSON.parse(el.getAttribute('data-offer')); } catch (e) { return; }
    var price = document.querySelector('.price-row [data-product-price], .product-price-row [data-product-price]');
    function draw() {
      var s = price && sums(offer, Number(price.getAttribute('data-product-price')) || 0, el.getAttribute('data-free') === '1');
      if (s) { s.at = 'pdp'; s.chosen = chosen(); }
      paint(el, offer, s);
    }
    listen(el, draw);
    draw();
    // The page asks for its latest price after loading and writes it here.
    if (price && window.MutationObserver) new MutationObserver(draw).observe(price, { attributes: true, attributeFilter: ['data-product-price'] });
  }

  function homePage(el) {
    var offer = null;
    function draw() {
      var s = offer && sums(offer, HOME_EXAMPLE, true);
      if (s) { s.at = 'home'; s.chosen = chosen(); }
      paint(el, offer, s);
    }
    listen(el, draw);
    fetch('/.netlify/functions/cashfree-create-order')
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (d) { offer = (d.enabled && d.offer) || null; draw(); })
      .catch(draw);
  }

  var tip = '';
  /** The checkout calls this on every redraw. total: paid online, delivery included. */
  function checkout(el, offer, total, method, pickCashfree) {
    if (!el) return;
    var s = offer && sums(offer, total, true);
    if (s) { s.at = 'checkout'; s.other = method !== 'cashfree'; s.chosen = !s.other && chosen(); }
    tip = s && s.chosen ? 'On the next page tap APPLY on the PAYTM offer, then pay with the Paytm app to get ' + rupees(offer.amount) + ' cashback.' : '';
    listen(el, function () { if (window.applyPayOfferUi) window.applyPayOfferUi(); }, function (on) {
      choose(!on);
      if (!on) pickCashfree();
    });
    paint(el, offer, s);
  }

  function start() {
    var pdp = document.querySelector('.po[data-at="pdp"]');
    if (pdp) productPage(pdp);
    var home = document.getElementById('payOffer');
    if (home && home.getAttribute('data-at') === 'home') homePage(home);
    if (window.applyPayOfferUi) window.applyPayOfferUi();   // the checkout page's own hook
  }

  return {
    VERSION: VERSION, FREE_ABOVE: FREE_ABOVE, FEE: FEE,
    sums: sums, rupees: rupees, lastDay: lastDay, inner: inner, pageCard: pageCard,
    checkout: checkout, reminder: function () { return tip; }, start: start
  };
})());

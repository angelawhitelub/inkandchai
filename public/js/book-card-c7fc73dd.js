
/* One book card, for every grid on the site.
 *
 * There were four copies of this markup and they had drifted apart in ways
 * that mattered, not just cosmetically:
 *   - two of them dropped data-no-cod and data-pub-sourced, so a prepaid-only
 *     title added from those grids reached checkout with Cash on Delivery
 *     still offered;
 *   - two had no sold-out state at all;
 *   - /collection/ had no add button whatsoever, and its card was a <div>
 *     with an onclick instead of a link, so it could not be opened in a new
 *     tab and carried no href for a crawler to follow.
 * One renderer means the next change to a card lands everywhere at once.
 */
(function () {
  if (window.iacBookCard) return;              // one definition per page

  var CART_KEY = 'akshar_cart';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function num(v) {
    return parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, '')) || 0;
  }

  /* A discount badge is a price claim, so it is only drawn when the claim is
     credible. Several hundred titles carry a placeholder MRP -- a 1,199 list
     price against a 49 cover price -- which arithmetic turns into "96% OFF",
     a number nobody should publish and the kind of thing Merchant Center
     suspends an account over. Above the cap the struck-through MRP still
     shows exactly as it does today; only the badge is withheld. */
  var MAX_CREDIBLE_OFF = 70;
  var MIN_WORTH_SHOWING = 5;

  function discountPct(b) {
    var p = num(b.p), o = num(b.op);
    if (!(p > 0 && o > p)) return 0;
    var off = Math.round((1 - p / o) * 100);
    return (off < MIN_WORTH_SHOWING || off > MAX_CREDIBLE_OFF) ? 0 : off;
  }

  /* "🔥 2K+ bought in past month": the product page's badge (yesterday's units
     x 30, rounded down, none under 50). Owner, 4 Dec 2026: cards no longer show
     the real sold count. Loaded once per page from sold-counts; cards drawn
     before it arrives are filled in after. */
  var SOLD_KEY = 'iac_month_bought';
  var soldCounts = null;
  try { soldCounts = JSON.parse(sessionStorage.getItem(SOLD_KEY) || 'null'); } catch (e) {}

  function soldLine(b) {
    var label = soldCounts && b && b.slug ? soldCounts[String(b.slug).toLowerCase()] : '';
    return label ? '<div class="iac-sold" style="font-size:.72rem;font-weight:600;color:#c4621a;margin:.15rem 0 .1rem;">'
      + '🔥 ' + esc(label) + ' bought in past month</div>' : '';
  }

  function fillSoldLines(root) {
    if (!soldCounts) return;
    var cards = (root || document).querySelectorAll('a.book-card[href^="/product/"]');
    for (var i = 0; i < cards.length; i++) {
      var a = cards[i];
      if (a.querySelector('.iac-sold') || a.getAttribute('data-no-sold')) continue;
      var m = (a.getAttribute('href') || '').match(/^\/product\/([^/?#]+)/);
      var slug = '';
      try { slug = m ? decodeURIComponent(m[1]) : ''; } catch (e) { slug = m ? m[1] : ''; }
      var html = soldLine({ slug: slug });
      var author = a.querySelector('.book-author');
      if (html && author) author.insertAdjacentHTML('afterend', html);
    }
  }
  window.iacFillSoldLines = fillSoldLines;

  if (window.fetch) {
    fetch('/.netlify/functions/sold-counts').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (d && Array.isArray(d.ship_holidays)) {
        shipHolidays = d.ship_holidays;
        try { sessionStorage.setItem(HOL_KEY, JSON.stringify(shipHolidays)); } catch (e) {}
        repaintEta();
      }
      if (!d || !d.month) return;
      soldCounts = d.month;
      try { sessionStorage.setItem(SOLD_KEY, JSON.stringify(soldCounts)); } catch (e) {}
      fillSoldLines();
    }).catch(function () {});
  }

  /* "🚚 Delivery by Wed, 9 Dec" under the price, like Amazon's search results
     (owner, 5 Dec 2026). The product page's own rule: dispatch today before the
     03:00 IST manifest cutoff, otherwise tomorrow; shipping holidays skipped;
     the book's handling days counted on open days only. Transit is the
     shopper's saved pincode answer (delivery-estimate, the same one the product
     page shows) or else 3 days, the "Rest of India" figure, so a card never
     promises an earlier day than the product page would. Under it, "Free
     delivery on prepaid" on books above Rs 200 (owner, 21 Dec 2026); hidden for
     visitors outside India (html.iac-abroad, site_theme.py). */
  var DAY_MS = 86400000, IST_MS = 19800000, CUTOFF_IST = 3, DEFAULT_TRANSIT = 3;
  var HOL_KEY = 'iac_ship_holidays', ETA_KEY = 'iac_card_eta', PIN_KEY = 'iac_delivery_pincode';
  var ETA_TTL_MS = 6 * 3600 * 1000;
  var shipHolidays = window.__iacShipHolidays || null;
  try { if (!shipHolidays) shipHolidays = JSON.parse(sessionStorage.getItem(HOL_KEY) || 'null'); } catch (e) {}
  var transitDays = DEFAULT_TRANSIT;

  function savedPin() {
    try { return (localStorage.getItem(PIN_KEY) || '').replace(/\D/g, '').slice(0, 6); } catch (e) { return ''; }
  }
  function dayNum(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY_MS : null;
  }
  function isClosed(d) {
    var list = shipHolidays || [];
    for (var i = 0; i < list.length; i++) {
      var f = dayNum(list[i] && list[i].from), t = dayNum(list[i] && list[i].to);
      if (f !== null && t !== null && d >= f && d <= t) return true;
    }
    return false;
  }
  function nextOpen(d) {
    for (var i = 0; i < 400 && isClosed(d); i++) d += 1;
    return d;
  }
  function handlingOf(b) {
    return Math.max(0, Math.min(30, parseInt(b && b.handling_days, 10) || 0));
  }
  function etaDay(handling) {
    var ist = Date.now() + IST_MS;
    var d = nextOpen(Math.floor(ist / DAY_MS) + (new Date(ist).getUTCHours() < CUTOFF_IST ? 0 : 1));
    for (var i = 0; i < handling; i++) d = nextOpen(d + 1);
    return d + transitDays;
  }
  function etaText(handling) {
    return new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
      .format(new Date(etaDay(handling) * DAY_MS));
  }
  function etaLine(b) {
    if (!b || isSold(b) || !window.Intl) return '';
    var h = handlingOf(b);
    var rs = /\d[\d,]*(?:\.\d+)?/.exec(String(b.p || ''));
    var ships = rs && parseFloat(rs[0].replace(/,/g, '')) > 200;
    return '<div class="iac-eta" data-h="' + h + '" style="font-size:.7rem;line-height:1.3;margin:.2rem 0 0;opacity:.85;">'
      + '🚚 Delivery by <b style="font-weight:700;">' + esc(etaText(h)) + '</b></div>'
      + (ships ? '<div class="iac-free" style="font-size:.7rem;line-height:1.3;margin:.1rem 0 0;font-weight:600;color:var(--ship-free,#2f6e37);">Free delivery on prepaid</div>' : '');
  }
  function repaintEta() {
    var list = document.querySelectorAll('.iac-eta[data-h]');
    for (var i = 0; i < list.length; i++) {
      var b = list[i].querySelector('b');
      if (b) b.textContent = etaText(parseInt(list[i].getAttribute('data-h'), 10) || 0);
    }
  }
  (function () {
    var pin = savedPin();
    if (!pin) return;
    try {
      var c = JSON.parse(sessionStorage.getItem(ETA_KEY) || 'null');
      if (c && c.pin === pin && Date.now() - c.at < ETA_TTL_MS) { if (c.transit) transitDays = c.transit; return; }
    } catch (e) {}
    if (!window.fetch) return;
    fetch('/.netlify/functions/delivery-estimate?pincode=' + pin).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      var ship = dayNum(d && d.ship_by), eta = dayNum(d && d.estimated_delivery);
      var t = (ship !== null && eta !== null) ? eta - ship : 0;
      if (!(t >= 1 && t <= 15)) t = 0;              // no courier date: keep the 3-day default
      try { sessionStorage.setItem(ETA_KEY, JSON.stringify({ pin: pin, transit: t, at: Date.now() })); } catch (e) {}
      if (t) { transitDays = t; repaintEta(); }
    }).catch(function () {});
  })();

  function isSold(b) {
    return !!b && b.stock !== null && b.stock !== undefined && Number(b.stock) <= 0;
  }

  function cartQtyMap() {
    var m = {};
    try {
      var c = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
      for (var i = 0; i < c.length; i++) {
        if (c[i] && c[i].id) m[String(c[i].id)] = Number(c[i].qty) || 0;
      }
    } catch (e) {}                              // private mode, cleared storage
    return m;
  }

  /* @param opts  { badge: 'New arrival' } adds a labelled chip above the other
   *              badges; { className: 'home-merch-card' } adds a class to the
   *              card, for grids that size their own cards.
   *              Guarded because every grid calls this as .map(iacBookCard),
   *              and Array.map hands the index in as the second argument. */
  window.iacBookCard = function (b, opts) {
    if (!b) return '';
    opts = (opts && typeof opts === 'object') ? opts : {};
    var url = String(b.url || '');
    var sold = isSold(b);
    var off = discountPct(b);
    var qty = cartQtyMap()[url] || 0;

    var badges = '';
    if (opts.badge) badges += '<span class="iac-tag">' + esc(opts.badge) + '</span>';
    // Longer than the old "Coming soon": allowed to wrap on narrow cards.
    if (sold) badges += '<span class="iac-soon" style="white-space:normal;letter-spacing:.05em;line-height:1.25;text-align:left">Currently unavailable</span>';
    else if (off) badges += '<span class="iac-off">' + off + '% off</span>';
    // A caller's own label wins: the merchandising rows already say "New
    // arrival" over the card, and stacking our own "New" under it just
    // repeated the word twice in the same corner.
    if (b.n && !sold && !opts.badge) badges += '<span class="iac-new">New</span>';

    /* The heart keeps the class and data-url the page's own
       updateWishlistBadge() already looks for, so that keeps working
       untouched. Rendered only where a wishlist actually exists. */
    var wish = '';
    if (typeof window.toggleWishlist === 'function') {
      var on = window.isWishlisted ? !!window.isWishlisted(url) : false;
      wish = '<button type="button" class="wish-btn' + (on ? ' wishlisted' : '') + '" data-wish="1"'
        + ' data-url="' + esc(url) + '"'
        + ' data-title="' + esc(b.t) + '"'
        + ' data-img="' + esc(b.img || '') + '"'
        + ' data-price="' + num(b.p) + '"'
        + ' aria-label="' + (on ? 'Remove from wishlist' : 'Save to wishlist') + '">'
        + (on ? '♥' : '♡') + '</button>';
    }

    var qadd;
    if (sold) {
      qadd = '<span class="iac-qadd off" aria-hidden="true">—</span>';
    } else {
      qadd = '<button type="button" class="iac-qadd' + (qty ? ' has' : '') + '" data-qadd="1"'
        + ' data-url="' + esc(url) + '"'
        + ' data-title="' + esc(b.t) + '"'
        + ' data-author="' + esc(b.a || '') + '"'
        + ' data-price="' + num(b.p) + '"'
        + ' data-img="' + esc(b.img || '') + '"'
        + ' data-sku="' + esc(b.sku || '') + '"'
        + ' data-stock="' + (b.stock == null ? '' : esc(b.stock)) + '"'
        + ' data-no-cod="' + (b.no_cod ? '1' : '') + '"'
        + ' data-pub-sourced="' + (b.publisher_sourced ? '1' : '') + '"'
        + ' aria-label="Add ' + esc(b.t) + ' to cart">'
        + (qty ? qty : '+') + '</button>';
    }

    // A caller's own "N sold" badge (Reader Bestsellers) already says it.
    var noSold = /sold/i.test(String(opts.badge || ''));

    return '<a class="book-card' + (opts.className ? ' ' + esc(opts.className) : '') + '"'
      + ' href="/product/' + esc(b.slug) + '/"' + (noSold ? ' data-no-sold="1"' : '')
      + ' style="text-decoration:none;color:inherit;display:block;">'
      + '<div class="book-cover" style="position:relative;">'
      +   (badges ? '<span class="iac-badges">' + badges + '</span>' : '')
      +   '<img src="' + esc(b.img || '') + '" alt="' + esc(b.t) + '" loading="lazy" onerror="this.style.display=\'none\'"/>'
      +   wish + qadd
      + '</div>'
      + '<div class="book-name">' + esc(b.t) + '</div>'
      + '<div class="book-author">' + esc(b.a || '') + '</div>'
      + (noSold ? '' : soldLine(b))
      + '<div class="iac-meta">'
      // Sold out: no price (owner rule, 12 Nov 2026), only the badge.
      +   (sold ? '' : '<span class="book-price">' + esc(b.p) + (b.op ? '<span class="iac-orig">' + esc(b.op) + '</span>' : '') + '</span>')
      +   (b.cat ? '<span class="iac-cat">' + esc(b.cat) + '</span>' : '')
      + '</div>'
      + etaLine(b)
      + '</a>';
  };

  /* The buttons are rendered from localStorage at paint time, so anything that
     changes the cart afterwards -- the drawer, another tab, a back-navigation
     out of the bfcache -- has to bring them back in step. */
  function syncQuickAdds(root) {
    var m = cartQtyMap();
    var list = (root || document).querySelectorAll('.iac-qadd[data-qadd]');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var q = m[el.getAttribute('data-url') || ''] || 0;
      el.textContent = q ? String(q) : '+';
      if (q) el.classList.add('has'); else el.classList.remove('has');
    }
  }
  window.iacSyncQuickAdds = syncQuickAdds;

  /* The page loader shows its overlay on any click inside a link, from a
     CAPTURE listener on document. A quick-add button sits inside the card's
     <a>, so cancelling the navigation in the bubble phase would leave the
     overlay up for its full 8-second failsafe. Cancel in capture, and clear
     the overlay anyway in case something else raised it first. */
  function stopLoader() {
    var l = document.getElementById('iacPageLoader');
    if (l) l.classList.remove('show');
  }

  function quickAdd(btn) {
    var d = btn.dataset || {};
    if (d.stock !== '' && d.stock != null && Number(d.stock) <= 0) {
      if (window.showToast) window.showToast('Currently unavailable');
      return;
    }
    if (typeof window.addToCart !== 'function') {   // no cart on this page
      window.location.href = d.url || '/';
      return;
    }
    var item = {
      id: d.url, url: d.url, title: d.title, author: d.author || '',
      price: num(d.price), img: d.img, sku: d.sku || '',
    };
    // _no_cod is what checkout reads to switch Cash on Delivery off. Losing it
    // is how a prepaid-only title gets ordered COD, so it travels with the
    // item from every grid, not just the homepage's main one.
    if (d.noCod) item._no_cod = true;
    if (d.pubSourced) item._publisher_sourced = true;
    window.addToCart(item, { keepBrowsing: true });
    btn.classList.add('pop');
    setTimeout(function () { btn.classList.remove('pop'); }, 420);
    syncQuickAdds();
  }

  function toggleWish(btn) {
    if (typeof window.toggleWishlist !== 'function') return;
    var d = btn.dataset || {};
    window.toggleWishlist({ url: d.url, title: d.title, img: d.img, price: num(d.price) });
    if (window.updateWishlistBadge) window.updateWishlistBadge();
  }

  document.addEventListener('click', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var qa = t.closest('[data-qadd]');
    if (qa) { ev.preventDefault(); ev.stopPropagation(); stopLoader(); quickAdd(qa); return; }
    var w = t.closest('[data-wish]');
    if (w) { ev.preventDefault(); ev.stopPropagation(); stopLoader(); toggleWish(w); }
  }, true);

  window.addEventListener('storage', function (e) { if (e.key === CART_KEY) syncQuickAdds(); });
  window.addEventListener('pageshow', function () { syncQuickAdds(); });
})();

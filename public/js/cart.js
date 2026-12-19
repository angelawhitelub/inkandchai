/**
 * cart.js — Akshar & Co.
 * Cart state lives in localStorage.
 * Exposes: addToCart, openCart, closeCart, getCart
 */

const CART_KEY = 'akshar_cart';

// ── Books the owner has hidden from browsing (admin, utils/search-hidden) ───
// This script loads on every shopping page, so it can take these books off
// baked pages without rewriting them. Search results stay: a book is kept out
// of search by its own separate setting. So do cart lines and the book's own page.
window.IACBrowseHidden = (function () {
  var CARDS = '.ah-card,.card,.book-card,.shelf-card,.rel-card,.hero-cover-card,.best-pick';
  var SEARCH_RESULTS = '#srchResults,.sugg-box,.srch-hit';
  // Pages that list what a customer has bought or is buying. /books/ is filtered
  // on the server, because the same grid also shows its search results.
  var KEEP_PATHS = /^\/(cart|checkout|track|order-help|support|review|refund-upi|books)(\/|$)/;
  var LS_KEY = 'iac_browse_hidden';
  var hidden = new Set();
  // Books that must not open in this visitor's country (admin, utils/country-blocks):
  // hidden in search results and on /books/ too, kept only on cart and order pages.
  var BLOCKED_KEY = 'iac_country_blocked';
  var ORDER_PATHS = /^\/(cart|checkout|track|order-help|support|review|refund-upi)(\/|$)/;
  var blocked = new Set();

  function slugOf(href) {
    var m = String(href || '').match(/\/product\/([^/?#]+)/i);
    if (!m) return '';
    try { return decodeURIComponent(m[1]).toLowerCase(); } catch (e) { return m[1].toLowerCase(); }
  }
  var ownSlug = slugOf(location.pathname);
  var keepPage = KEEP_PATHS.test(location.pathname);
  var orderPage = ORDER_PATHS.test(location.pathname);

  function isSearchResult(link) {
    if (link.closest(SEARCH_RESULTS)) return true;
    // The homepage shows its search results in the main book grid.
    return typeof currentQuery !== 'undefined' && !!currentQuery && !!link.closest('#booksGrid');
  }
  function hideLink(link) {
    var slug = slugOf(link.getAttribute('href'));
    if (!slug || slug === ownSlug) return;
    if (!(blocked.has(slug) && !orderPage) && (keepPage || !hidden.has(slug) || isSearchResult(link))) return;
    var card = link.closest(CARDS);
    // A wrapper that also links to other books is not this book's card.
    if (card) {
      var others = card.querySelectorAll('a[href*="/product/"]');
      for (var i = 0; i < others.length; i++) {
        if (slugOf(others[i].getAttribute('href')) !== slug) { card = null; break; }
      }
    }
    (card || link).style.setProperty('display', 'none', 'important');
  }
  function scan(root) {
    if (root.matches && root.matches('a[href*="/product/"]')) hideLink(root);
    if (root.querySelectorAll) root.querySelectorAll('a[href*="/product/"]').forEach(hideLink);
  }

  var observer = null;
  function toSet(slugs) {
    return new Set((Array.isArray(slugs) ? slugs : []).map(function (s) { return String(s || '').toLowerCase(); }).filter(Boolean));
  }
  function store(key, slugs) {
    try {
      if (slugs.length) localStorage.setItem(key, JSON.stringify(slugs));
      else localStorage.removeItem(key);
    } catch (e) {}
  }
  function apply(slugs, blockedSlugs) {
    hidden = toSet(slugs);
    blocked = toSet(blockedSlugs);
    if ((!hidden.size || keepPage) && (!blocked.size || orderPage)) return;
    scan(document);
    if (observer) return;
    observer = new MutationObserver(function (records) {
      records.forEach(function (r) {
        if (r.type === 'attributes') scan(r.target);
        else r.addedNodes.forEach(function (n) { if (n.nodeType === 1) scan(n); });
      });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
  }

  // Last known list first, so a card does not show while the fetch is running.
  try { apply(JSON.parse(localStorage.getItem(LS_KEY) || '[]'), JSON.parse(localStorage.getItem(BLOCKED_KEY) || '[]')); } catch (e) {}
  var ready = fetch('/browse-hidden.json').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d || !Array.isArray(d.slugs)) return;
    var abroad = Array.isArray(d.blocked) ? d.blocked : [];
    apply(d.slugs, abroad);
    store(LS_KEY, d.slugs);
    store(BLOCKED_KEY, abroad);
  }).catch(function () {});

  return {
    // For recommendation lists, which keep their own state and totals.
    filter: function (books) {
      var wait = new Promise(function (done) { setTimeout(done, 1500); });
      return Promise.race([ready, wait]).then(function () {
        return (books || []).filter(function (b) {
          return !b || !hidden.has(String(b.slug || slugOf(b.url)).toLowerCase());
        });
      });
    },
  };
})();

// ── State ──────────────────────────────────────────────────────────────────
// Every item is keyed by a STRING id. Carts saved by older versions of the site
// (and by other pages writing this key) can hold a numeric id, no id at all, or
// a quantity/price stored as text. Those rows could never be removed -- Remove
// compared the id strictly and matched nothing, so the book stayed in the cart
// through every refresh -- and a text qty turned the badge count into "011".
// Repair them on read and write the repaired cart back once.
// ── Most copies per order (admin, per book) ──────────────────────────────────
// /qty-limits.json from the Worker: { limits: { slug: max } }. Checkout refuses
// a cart over a limit whatever happens here; this only keeps the cart honest.
var QTY_LIMITS = {};
try { QTY_LIMITS = JSON.parse(localStorage.getItem('iac_qty_limits') || '{}') || {}; } catch (e) { QTY_LIMITS = {}; }
function cartSlugOf(item) {
  var m = String((item && (item.url || item.id)) || '').match(/\/product\/([^/?#]+)/);
  return String(m ? m[1] : ((item && item.slug) || '')).toLowerCase();
}
function cartMaxQty(item) {
  var n = Math.floor(Number(QTY_LIMITS[cartSlugOf(item)]));
  return n >= 1 ? n : 0;
}
fetch('/qty-limits.json').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
  if (!d || !d.limits || typeof d.limits !== 'object') return;
  QTY_LIMITS = d.limits;
  try { localStorage.setItem('iac_qty_limits', JSON.stringify(d.limits)); } catch (e) {}
  if (typeof updateCartUI === 'function') { try { getCart(); updateCartUI(); } catch (e) {} }
}).catch(function () {});

function normalizeCartItem(item, index) {
  if (!item || typeof item !== 'object') return null;
  const raw = item.id != null && item.id !== '' ? item.id : (item.url || item.slug || item.title || ('item-' + index));
  return {
    ...item,
    id: String(raw),
    qty: Math.max(1, Math.round(Number(item.qty)) || 1),
    price: Number(item.price) || 0,
  };
}

function getCart() {
  let raw;
  try { raw = JSON.parse(localStorage.getItem(CART_KEY)); } catch { raw = null; }
  if (!Array.isArray(raw)) return [];
  const cart = [];
  for (let i = 0; i < raw.length; i++) {
    const item = normalizeCartItem(raw[i], i);
    if (!item) continue;
    const dup = cart.find(c => c.id === item.id);   // same book twice -> one row
    if (dup) dup.qty += item.qty; else cart.push(item);
  }
  for (const item of cart) { const max = cartMaxQty(item); if (max && item.qty > max) item.qty = max; }
  const fixed = JSON.stringify(cart);
  if (fixed !== JSON.stringify(raw)) { try { localStorage.setItem(CART_KEY, fixed); } catch {} }
  return cart;
}

function saveCart(cart) {
  localStorage.setItem(CART_KEY, JSON.stringify(cart));
  updateCartUI();
}

// ── Add / Remove ───────────────────────────────────────────────────────────
/**
 * @param book  the item
 * @param opts  { keepBrowsing: true } adds without opening the drawer. The
 *              quick-add button on a book card uses it: the whole point of
 *              adding from the grid is to carry on down the grid, and a
 *              drawer sliding over the page on every tap fights that.
 *              Omitted everywhere else, so every existing caller is unchanged.
 */
function addToCart(book, opts) {
  const cart = getCart();
  const existing = cart.find(i => i.id === String(book.id));
  if (existing) {
    const max = cartMaxQty(existing);
    if (max && existing.qty >= max) {
      showToast(`Limit ${max} ${max === 1 ? 'copy' : 'copies'} of this book per order`);
      if (!(opts && opts.keepBrowsing)) openCart();
      return;
    }
    existing.qty += 1;
  } else {
    cart.push(normalizeCartItem({ ...book, qty: 1 }, cart.length));
  }
  saveCart(cart);
  // Meta AddToCart. iacMeta is defined by the pixel snippet in the page head,
  // so it is present on every page that loads this file; the guard covers the
  // case where the pixel is blocked by an ad blocker. Not deduped — adding the
  // same book twice is two genuine add-to-cart actions.
  if (window.iacMeta) {
    window.iacMeta('AddToCart', {
      content_ids: [String(book.id || book.url || '')],
      content_type: 'product',
      content_name: String(book.title || ''),
      currency: 'INR',
      value: Number(book.price) || 0,
    });
  }
  if (!(opts && opts.keepBrowsing)) openCart();
  // The ellipsis only belongs there if something was actually cut off.
  const name = String(book.title || '');
  showToast(`"${name.length > 30 ? name.slice(0, 30) + '…' : name}" added to cart`);
}

function removeFromCart(id) {
  saveCart(getCart().filter(i => i.id !== String(id)));
}

function updateQty(id, delta) {
  const cart = getCart();
  const item = cart.find(i => i.id === String(id));
  if (!item) return;
  const max = cartMaxQty(item);
  if (delta > 0 && max && item.qty >= max) {
    showToast(`Limit ${max} ${max === 1 ? 'copy' : 'copies'} of this book per order`);
    return;
  }
  item.qty = Math.max(1, item.qty + delta);
  saveCart(cart);
}

function clearCart() {
  saveCart([]);
}

// ── Shipping rules (must match server-side cod-order.js / verify-payment.js) ─
// Free delivery by payment mode (utils/free-delivery): prepaid ABOVE ₹399,
// Cash on Delivery from ₹499. The drawer quotes the prepaid figure (what Pay
// Now charges) and says what COD adds; checkout prices each button exactly.
const PREPAID_FREE_ABOVE      = 399;   // prepaid: ₹400+ ships free
const FREE_SHIPPING_THRESHOLD = 499;   // COD: ₹499+ ships free
const SHIPPING_FEE            = 40;    // otherwise flat ₹40
// Books the admin set to ship free (free-delivery-slugs, utils/free-delivery):
// any one in the cart makes the whole order ship free. Fetched once per page,
// and only once the cart has something in it.
let _iacFreeDelivery = new Set();
let _iacFreeDeliveryAsked = false;
function iacHasFreeDelivery(cart) {
  const items = cart || getCart();
  if (!items.length) return false;
  if (!_iacFreeDeliveryAsked) {
    _iacFreeDeliveryAsked = true;
    fetch('/.netlify/functions/free-delivery-slugs').then(r => r.ok ? r.json() : null).then(d => {
      const slugs = (d && d.slugs) || [];
      if (!slugs.length) return;
      _iacFreeDelivery = new Set(slugs.map(s => String(s).toLowerCase()));
      if (typeof updateCartUI === 'function') updateCartUI();
    }).catch(() => {});
  }
  return items.some(i => _iacFreeDelivery.has(iacCartSlug(i)));
}
// Pre-orders (preorder-slugs, utils/release-date): { slug: 'YYYY-MM-DD' } for
// books whose release day is still ahead. Display only -- the order records
// the date server-side. Fetched once per page, once the cart has something.
let _iacPreorders = {};
let _iacPreordersAsked = false;
function iacPreorderRelease(item, cart) {
  if (!_iacPreordersAsked && (cart || getCart()).length) {
    _iacPreordersAsked = true;
    fetch('/.netlify/functions/preorder-slugs').then(r => r.ok ? r.json() : null).then(d => {
      const rel = (d && d.releases) || {};
      if (!Object.keys(rel).length) return;
      _iacPreorders = rel;
      if (typeof updateCartUI === 'function') updateCartUI();
    }).catch(() => {});
  }
  const iso = _iacPreorders[iacCartSlug(item)] || '';
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  return iso > today ? iso : '';
}
function iacPreorderLine(item, cart) {
  const iso = iacPreorderRelease(item, cart);
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  const when = new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(Date.UTC(y, m - 1, d)));
  return `<div class="cart-item-preorder" style="font-size:0.66rem;color:#e8a030;font-weight:700;margin:2px 0;">📅 Pre-order · ships on release, ${when}</div>`;
}
window.calcShipping = function(subtotal, mode) {
  // A visitor outside India (by IP, js/currency.js): shipping abroad goes by
  // weight and is added at checkout, so no Indian delivery fee or free delivery.
  if (window.IACCurrency && window.IACCurrency.abroad) return 0;
  const free = mode === 'cod' ? subtotal >= FREE_SHIPPING_THRESHOLD : subtotal > PREPAID_FREE_ABOVE;
  return free || iacHasFreeDelivery() ? 0 : SHIPPING_FEE;
};

// ── UI helpers ─────────────────────────────────────────────────────────────
function updateCartUI() {
  const cart  = getCart();
  const total = cart.reduce((s, i) => s + i.qty, 0);
  const sum   = cart.reduce((s, i) => s + i.price * i.qty, 0);
  const shipping = window.calcShipping(sum);
  const grand    = sum + shipping;

  // Nav badge (desktop top + mobile bottom) — bump animation when count changes
  ['cartBadge', 'cartBadgeMobile'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const prev = el._iacPrevCount;
    el.textContent = total > 0 ? total : '';
    el.style.display = total > 0 ? 'inline-flex' : 'none';
    if (total > 0 && prev !== undefined && total !== prev) {
      el.classList.remove('bump');
      void el.offsetWidth;            // restart animation
      el.classList.add('bump');
    }
    el._iacPrevCount = total;
  });

  // Sidebar items
  const itemsEl = document.getElementById('cartItems');
  const emptyEl = document.getElementById('cartEmpty');
  const footerEl = document.getElementById('cartFooter');
  const totalEl  = document.getElementById('cartTotal');

  if (!itemsEl) return;

  if (cart.length === 0) {
    itemsEl.innerHTML = '';
    if (emptyEl)  emptyEl.style.display = 'block';
    if (footerEl) footerEl.style.display = 'none';
    return;
  }

  if (emptyEl)  emptyEl.style.display = 'none';
  if (footerEl) footerEl.style.display = 'flex';
  // "Report a problem" under the checkout button (site-feedback.js provides
  // the form; it loads deferred, so the link appears from the next render).
  if (footerEl && window.IACBugReport && !footerEl.querySelector('.iac-cart-bug')) {
    const bug = document.createElement('button');
    bug.type = 'button';
    bug.className = 'iac-cart-bug';
    bug.textContent = 'Something not working? Report a problem';
    bug.style.cssText = 'background:none;border:0;padding:.4rem 0 0;margin:0 auto;font:inherit;font-size:.72rem;color:var(--muted,#8a7a62);text-decoration:underline;cursor:pointer;width:100%;text-align:center';
    bug.addEventListener('click', function () { if (typeof closeCart === 'function') closeCart(); window.IACBugReport.open(); });
    footerEl.appendChild(bug);
  }
  if (totalEl) {
    if (window.IACCurrency && window.IACCurrency.abroad) {
      totalEl.innerHTML = `₹ ${grand.toLocaleString('en-IN', { minimumFractionDigits: 2 })}<div style="font-size:0.6rem;color:var(--muted,#a09080);font-family:'Montserrat',sans-serif;margin-top:4px;letter-spacing:0.05em;">Shipping is worked out at checkout</div>`;
    } else if (shipping === 0) {
      const codShip = window.calcShipping(sum, 'cod');
      totalEl.innerHTML = `₹ ${grand.toLocaleString('en-IN', { minimumFractionDigits: 2 })}<div style="font-size:0.55rem;color:var(--ship-free,#2f6e37);letter-spacing:0.15em;text-transform:uppercase;font-family:'Montserrat',sans-serif;font-weight:500;margin-top:4px;">✓ Free Shipping${codShip ? ' on prepaid' : ''}</div>`
        + (codShip ? `<div style="font-size:0.58rem;color:var(--muted,#a09080);font-family:'Montserrat',sans-serif;margin-top:2px;letter-spacing:0.03em;">Cash on Delivery adds ₹${codShip} below ₹${FREE_SHIPPING_THRESHOLD}</div>` : '');
    } else {
      // The free-shipping gap is stated once, on the progress bar above the
      // add-on rows -- repeating it here just said the same sentence twice.
      totalEl.innerHTML = `₹ ${grand.toLocaleString('en-IN', { minimumFractionDigits: 2 })}<div style="font-size:0.6rem;color:var(--muted,#a09080);font-family:'Montserrat',sans-serif;margin-top:4px;letter-spacing:0.05em;">Subtotal ₹${sum.toLocaleString('en-IN')} + Shipping ₹${shipping}</div>`;
    }
  }

  itemsEl.innerHTML = cart.map(item => `
    <div class="cart-item" data-id="${esc(item.id)}">
      <div class="cart-item-img">
        ${item.img
          ? `<img src="${iacImg(item.img,140)}" alt="${esc(item.title)}" loading="lazy" onerror="this.style.display='none'" />`
          : `<div class="cart-item-img-placeholder"></div>`}
      </div>
      <div class="cart-item-info">
        <div class="cart-item-title">${esc(item.title)}</div>
        <div class="cart-item-author">${esc(item.author || '')}</div>
        ${iacPreorderLine(item, cart)}
        <div class="cart-item-price">₹ ${(item.price * item.qty).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</div>
        <div class="cart-item-controls">
          <button class="qty-btn" data-cart-act="dec" data-cart-id="${esc(item.id)}" aria-label="One fewer">−</button>
          <span class="qty-num">${item.qty}</span>
          <button class="qty-btn" data-cart-act="inc" data-cart-id="${esc(item.id)}" aria-label="One more">+</button>
          <button class="cart-remove" data-cart-act="remove" data-cart-id="${esc(item.id)}">Remove</button>
        </div>
      </div>
    </div>
  `).join('');

  // Free-delivery progress + add-ons, redrawn whenever the drawer is.
  try { renderCartRecommendations(); } catch (e) { /* never break the cart */ }
}

// ── Cart drawer: free-delivery progress + one-tap add-ons ──────────────────
// 84% of orders are a single book, and a single-book order averages Rs 311
// against a Rs 499 free-shipping threshold. So the customer is usually a couple
// of hundred rupees short and is never told what would close the gap. This
// shows the gap, and puts two books that people genuinely bought alongside what
// is already in the basket one tap away from it.
//
// Recommendations come from /frequently-bought, which ranks real co-purchases
// first and units actually sold second, so these are not "similar titles" --
// they are what other customers put in the same parcel.
const IAC_REC_CACHE = new Map();
let _iacRecToken = 0;

function iacCartSlug(item) {
  const m = String((item && (item.url || item.id)) || '').match(/\/product\/([^/?#]+)/i);
  return m ? decodeURIComponent(m[1]).toLowerCase() : '';
}

function injectCartRecStyles() {
  if (document.getElementById('iacCartRecStyles')) return;
  const style = document.createElement('style');
  style.id = 'iacCartRecStyles';
  style.textContent = `
    .iac-ship-nudge{margin:1rem 0 .2rem;padding:.75rem .85rem;border:1px solid rgba(201,168,76,.28);background:rgba(201,168,76,.07)}
    .iac-ship-nudge.is-free{border-color:rgba(109,191,109,.4);background:rgba(109,191,109,.08)}
    .iac-ship-text{font:600 .58rem Montserrat,sans-serif;letter-spacing:.13em;text-transform:uppercase;color:var(--gold,#c9a84c)}
    .iac-ship-nudge.is-free .iac-ship-text{color:#2f6e37}html:not([data-theme="light"]) .iac-ship-nudge.is-free .iac-ship-text{color:#6dbf6d}
    .iac-ship-bar{height:4px;margin-top:.5rem;background:rgba(138,106,31,.18);overflow:hidden}
    .iac-ship-fill{height:100%;background:var(--gold,#c9a84c);transition:width .35s ease}
    .iac-ship-nudge.is-free .iac-ship-fill{background:#6dbf6d}
    .iac-cart-rec{margin:.9rem 0 .3rem}
    .iac-cart-rec-head{font:600 .56rem Montserrat,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--muted,#a09080);margin-bottom:.6rem}
    .iac-cart-rec-row{display:grid;grid-template-columns:44px minmax(0,1fr) auto;gap:.6rem;align-items:center;padding:.55rem 0;border-top:1px solid rgba(138,106,31,.14)}
    .iac-cart-rec-img{width:44px;aspect-ratio:2/3;overflow:hidden;background:rgba(138,106,31,.06)}
    .iac-cart-rec-img img{width:100%;height:100%;object-fit:cover;display:block}
    .iac-cart-rec-name{font-family:'Cormorant Garamond',serif;font-size:.88rem;line-height:1.25;color:var(--cream,#f0e8d8);display:-webkit-box;-webkit-line-clamp:2;line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .iac-cart-rec-meta{font:.6rem Montserrat,sans-serif;color:var(--muted,#a09080);margin-top:.15rem}
    .iac-cart-rec-price{font-family:'Cormorant Garamond',serif;font-size:.95rem;color:var(--gold,#c9a84c);font-weight:600}
    .iac-cart-rec-add{display:block;margin-top:.25rem;font:700 .52rem Montserrat,sans-serif;letter-spacing:.12em;text-transform:uppercase;padding:.4rem .55rem;background:transparent;color:var(--gold,#c9a84c);border:1px solid var(--gold,#c9a84c);cursor:pointer;white-space:nowrap;min-height:32px}
    .iac-cart-rec-add:hover{background:var(--gold,#c9a84c);color:var(--bg,#0d0b08)}
    .iac-cart-rec-add[disabled]{opacity:.55;cursor:default}
  `;
  document.head.appendChild(style);
}

function cartRecHost() {
  let host = document.getElementById('iacCartRec');
  if (host) return host;
  const items = document.getElementById('cartItems');
  if (!items || !items.parentNode) return null;
  host = document.createElement('div');
  host.id = 'iacCartRec';
  items.insertAdjacentElement('afterend', host);
  return host;
}

// The free-delivery gap, drawn. Shown even at zero remaining, because "you have
// free delivery" is the reward that makes the next nudge credible.
function shipNudgeHtml(subtotal) {
  if (window.IACCurrency && window.IACCurrency.abroad) return '';
  if (subtotal < FREE_SHIPPING_THRESHOLD && iacHasFreeDelivery()) {
    return `<div class="iac-ship-nudge is-free">
      <div class="iac-ship-text">&#10003; Free delivery &mdash; a book in your cart ships free</div>
      <div class="iac-ship-bar"><div class="iac-ship-fill" style="width:100%"></div></div>
    </div>`;
  }
  if (subtotal >= FREE_SHIPPING_THRESHOLD) {
    return `<div class="iac-ship-nudge is-free">
      <div class="iac-ship-text">&#10003; You have free delivery</div>
      <div class="iac-ship-bar"><div class="iac-ship-fill" style="width:100%"></div></div>
    </div>`;
  }
  if (subtotal > PREPAID_FREE_ABOVE) {
    // Prepaid already ships free; the bar now counts towards free COD delivery.
    const codNeed = FREE_SHIPPING_THRESHOLD - subtotal;
    return `<div class="iac-ship-nudge is-free">
      <div class="iac-ship-text">&#10003; Free delivery on prepaid &middot; add &#8377;${codNeed.toLocaleString('en-IN')} more for free Cash on Delivery</div>
      <div class="iac-ship-bar"><div class="iac-ship-fill" style="width:${Math.round((subtotal / FREE_SHIPPING_THRESHOLD) * 100)}%"></div></div>
    </div>`;
  }
  const target = PREPAID_FREE_ABOVE + 1;
  const need = target - subtotal;
  const pct = Math.max(0, Math.min(100, Math.round((subtotal / target) * 100)));
  return `<div class="iac-ship-nudge">
    <div class="iac-ship-text">Add &#8377;${need.toLocaleString('en-IN')} more for FREE delivery on prepaid</div>
    <div class="iac-ship-bar"><div class="iac-ship-fill" style="width:${pct}%"></div></div>
  </div>`;
}

function recRowHtml(product) {
  const price = Number(product.price) || 0;
  const payload = encodeURIComponent(JSON.stringify({
    id: product.id || product.url, url: product.url, title: product.title,
    author: product.author || '', price, img: product.img || '', qty: 1,
  }));
  return `<div class="iac-cart-rec-row">
    <div class="iac-cart-rec-img">${product.img
      ? `<img src="${iacImg(product.img, 120)}" alt="${esc(product.title)}" loading="lazy" onerror="this.style.display='none'"/>`
      : ''}</div>
    <div>
      <div class="iac-cart-rec-name">${esc(product.title)}</div>
      <div class="iac-cart-rec-meta">${esc(product.author || '')}</div>
    </div>
    <div style="text-align:right;">
      <div class="iac-cart-rec-price">&#8377; ${price.toLocaleString('en-IN')}</div>
      <button class="iac-cart-rec-add" onclick="iacAddRecommended('${payload}', this)">+ Add</button>
    </div>
  </div>`;
}

function iacAddRecommended(payload, btn) {
  let item;
  try { item = JSON.parse(decodeURIComponent(payload)); } catch (e) { return; }
  if (!item || !item.id) return;
  try {
    const cart = getCart();
    const existing = cart.find(i => i.id === item.id);
    if (existing) existing.qty += 1;
    else cart.push(item);
    saveCart(cart);
  } catch (e) { return; }
  if (btn) { btn.textContent = '✓ Added'; btn.disabled = true; }
  // Re-render so the free-delivery bar moves immediately — that movement is the
  // whole point of showing it.
  if (typeof updateCartUI === 'function') updateCartUI();
}

async function renderCartRecommendations() {
  const host = cartRecHost();
  if (!host) return;
  const cart = getCart();
  if (!cart.length) { host.innerHTML = ''; return; }

  const subtotal = cart.reduce((s, i) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);
  injectCartRecStyles();
  host.innerHTML = shipNudgeHtml(subtotal);

  // Seed off the priciest book in the basket: it is the most characteristic of
  // what this customer is shopping for, and its partners are the ones most
  // likely to clear the remaining gap.
  const seedItem = cart.slice().sort((a, b) => (Number(b.price) || 0) - (Number(a.price) || 0))[0];
  const seed = iacCartSlug(seedItem);
  if (!seed) return;

  const inCart = cart.map(iacCartSlug).filter(Boolean);
  const key = seed + '|' + inCart.slice().sort().join(',');
  const token = ++_iacRecToken;

  let data = IAC_REC_CACHE.get(key);
  if (!data) {
    try {
      const res = await fetch(`/.netlify/functions/frequently-bought?slug=${encodeURIComponent(seed)}`
        + `&limit=1&exclude=${encodeURIComponent(inCart.join(','))}`);
      if (!res.ok) return;
      data = await res.json();
      IAC_REC_CACHE.set(key, data);
    } catch (e) { return; }
  }
  // The cart changed while we were fetching — a stale list would be wrong.
  if (token !== _iacRecToken) return;

  const shown = await window.IACBrowseHidden.filter(data.recommendations);
  if (token !== _iacRecToken) return;
  // One suggestion only (owner, 9 Nov 2026): a single strong pick reads as
  // advice; two read as an ad.
  const recs = shown.filter(p => p && p.title && Number(p.price) > 0).slice(0, 1);
  if (!recs.length) return;

  host.innerHTML = shipNudgeHtml(subtotal)
    + `<div class="iac-cart-rec">
        <div class="iac-cart-rec-head">${data.basis === 'co_purchase' ? 'Frequently bought together' : 'You may also like'}</div>
        ${recs.map(recRowHtml).join('')}
      </div>`;
}

function renderCart() { updateCartUI(); }

// Item buttons carry the id in a data attribute, not inside an inline
// onclick='...' string: an id with an apostrophe in it broke that JavaScript
// and left the buttons dead. One delegated listener serves the drawer and /cart/.
document.addEventListener('click', function (e) {
  const btn = e.target.closest && e.target.closest('[data-cart-act]');
  if (!btn) return;
  const id = btn.getAttribute('data-cart-id');
  const act = btn.getAttribute('data-cart-act');
  if (act === 'remove') removeFromCart(id);
  else if (act === 'inc') updateQty(id, +1);
  else if (act === 'dec') updateQty(id, -1);
  renderCart();
});

// ── Floating cart button ───────────────────────────────────────────────────
// Product pages have no bottom tab bar (the sticky Add to Cart / Buy Now bar
// sits there), and their header -- with the only cart button -- scrolls away.
// So once a shopper scrolled down a book page there was no way to reach the
// cart at all. On any page without the tab bar, show a small cart button
// whenever the header's own cart button is off screen.
(function floatingCart() {
  if (/^\/checkout/.test(location.pathname)) return;
  function init() {
    if (document.querySelector('.mob-nav') || document.getElementById('iacFloatCart')) return;
    const btn = document.createElement('button');
    btn.id = 'iacFloatCart';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Open cart');
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.2 8.2h11.6l-1 12.2H7.2Z"/><path d="M9.2 8.2V6.1a2.8 2.8 0 0 1 5.6 0v2.1"/></svg><span class="iac-float-badge" id="cartBadgeFloat"></span>';
    btn.style.cssText = 'position:fixed;top:calc(12px + env(safe-area-inset-top,0px));right:12px;z-index:900;width:46px;height:46px;border-radius:50%;border:1px solid var(--border,rgba(0,0,0,.12));background:var(--bg,#faf6ef);color:var(--gold,#9a6b1f);box-shadow:0 4px 16px rgba(0,0,0,.18);display:none;align-items:center;justify-content:center;cursor:pointer;padding:0';
    btn.addEventListener('click', function () {
      if (typeof openCart === 'function' && document.getElementById('cartItems')) openCart();
      else location.href = '/cart/';
    });
    document.body.appendChild(btn);
    const badge = btn.querySelector('.iac-float-badge');
    badge.style.cssText = 'position:absolute;top:-4px;right:-4px;min-width:18px;height:18px;padding:0 4px;border-radius:9px;background:var(--gold,#9a6b1f);color:var(--bg,#fff);font:600 11px/18px system-ui,sans-serif;text-align:center;display:none';
    const paintBadge = function () {
      const n = getCart().reduce((s, i) => s + i.qty, 0);
      badge.textContent = n > 0 ? String(n) : '';
      badge.style.display = n > 0 ? 'block' : 'none';
    };
    paintBadge();
    window.addEventListener('storage', function (e) { if (e.key === CART_KEY) paintBadge(); });
    const _update = updateCartUI;
    window.updateCartUI = updateCartUI = function () { _update(); paintBadge(); };

    const headerBtn = document.getElementById('pdpCartBtn')
      || document.querySelector('nav [onclick*="openCart"], nav a[href="/cart/"], header [onclick*="openCart"]');
    const show = function (on) { btn.style.display = on ? 'flex' : 'none'; };
    if (headerBtn && 'IntersectionObserver' in window) {
      new IntersectionObserver(function (entries) { show(!entries[0].isIntersecting); }).observe(headerBtn);
    } else {
      const onScroll = function () { show(window.scrollY > 160); };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

function openCart() {
  const sidebar = document.getElementById('cartSidebar');
  const overlay = document.getElementById('cartOverlay');
  if (sidebar) sidebar.classList.add('open');
  if (overlay) overlay.classList.add('show');
  document.body.style.overflow = 'hidden';
  updateCartUI();
}

function closeCart() {
  const sidebar = document.getElementById('cartSidebar');
  const overlay = document.getElementById('cartOverlay');
  if (sidebar) sidebar.classList.remove('open');
  if (overlay) overlay.classList.remove('show');
  document.body.style.overflow = '';
}

// Route same-site covers through Netlify Image CDN (resize + webp) to cut image
// bandwidth. Leaves data:, external, and legacy image-proxy URLs untouched.
function iacImg(src, w) {
  var s = String(src || '');
  if (!s || s.startsWith('data:')) return s;
  var p = s.replace(/^https?:\/\/inkandchai\.in/i, '');
  if (!(p.startsWith('/images/') || p.startsWith('/spimg/') || p.startsWith('/.netlify/functions/image-proxy'))) return s;
  return '/.netlify/images?url=' + encodeURIComponent(p) + '&w=' + w + '&fm=webp&q=72';
}

function esc(s) {
  return String(s || '')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Toast ──────────────────────────────────────────────────────────────────
function showToast(msg) {
  let t = document.getElementById('toastEl');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toastEl';
    t.style.cssText = `
      position:fixed; bottom:2rem; left:50%; transform:translateX(-50%) translateY(20px);
      background:#c9a84c; color:#0d0b08; padding:0.8rem 1.6rem;
      font-family:'Montserrat',sans-serif; font-size:0.72rem; letter-spacing:0.08em;
      opacity:0; transition:all 0.3s; z-index:9999; pointer-events:none;
      white-space:nowrap; max-width:90vw; text-overflow:ellipsis; overflow:hidden;
    `;
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.style.opacity = '1';
  t.style.transform = 'translateX(-50%) translateY(0)';
  clearTimeout(t._timer);
  t._timer = setTimeout(() => {
    t.style.opacity = '0';
    t.style.transform = 'translateX(-50%) translateY(20px)';
  }, 2800);
}

// ── Init on DOM ready ──────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  updateCartUI();
  initAplusContent();
  initReadSample();
  initMarketplaceLinks();
  initProductCouponBadge();
  initFrequentlyBoughtTogether();
  pdpExtraHost();            // before initRelatedShelf, which inserts above it
  initRelatedShelf();
  recordProductView();
  initNewArrivalsShelf();
  initHistoryShelf();

  // Close cart on overlay click
  const overlay = document.getElementById('cartOverlay');
  if (overlay) overlay.addEventListener('click', closeCart);

  // ESC key closes cart
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeCart();
  });
});

async function initProductCouponBadge() {
  if (!isProductDetailPage()) return;
  const slug = getProductPageSlug();
  if (!slug || document.getElementById('iacProductCouponBadge')) return;
  try {
    const res = await fetch(`/.netlify/functions/product-coupons?slugs=${encodeURIComponent(slug)}`, { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const coupon = data.coupons?.[0];
    if (!coupon) return;
    const offer = coupon.discount_type === 'percent'
      ? `${Number(coupon.discount_value)}% off`
      : `₹${Number(coupon.discount_value).toLocaleString('en-IN')} off`;
    const badge = document.createElement('div');
    badge.id = 'iacProductCouponBadge';
    badge.setAttribute('role', 'note');
    badge.style.cssText = 'display:inline-flex;align-items:center;gap:.45rem;margin:.65rem 0;padding:.55rem .75rem;border:1px solid rgba(201,168,76,.45);border-radius:8px;background:rgba(201,168,76,.09);color:var(--gold,#c9a84c);font-size:.72rem;line-height:1.4;font-weight:700;';
    badge.innerHTML = `🏷️ <span>${esc(coupon.label || offer)} · Use <strong>${esc(coupon.code)}</strong> at checkout</span>`;
    const price = document.querySelector('[data-product-price], .price');
    const stock = document.querySelector('.stock');
    const anchor = stock || price?.parentElement;
    if (anchor) anchor.insertAdjacentElement('afterend', badge);
  } catch (err) {
    console.warn('Product offer unavailable:', err.message);
  }
}

// ── Frequently Bought Together ─────────────────────────────────────────────
function isProductDetailPage() {
  const parts = location.pathname.split('/').filter(Boolean);
  return parts[0] === 'product' && Boolean(parts[1]);
}

function getProductPageSlug() {
  const parts = location.pathname.split('/').filter(Boolean);
  return parts[0] === 'product' && parts[1] ? parts[1].toLowerCase() : '';
}

// ── A+ Content ─────────────────────────────────────────────────────────────
// Insert the A+ host synchronously BEFORE the existing reels anchor. The reels
// implementation stays untouched, and FBT keeps inserting after the anchor,
// giving a stable order: A+ → reels → frequently bought together.
function initAplusContent() {
  if (!isProductDetailPage()) return;
  let host = document.querySelector('[data-iac-aplus]');
  const reelsAnchor = document.querySelector('[data-iac-reels], #bookstagramContent');
  const main = document.querySelector('main.wrap') || document.querySelector('main') || document.getElementById('productContent');
  if (!host) {
    host = document.createElement('section');
    host.setAttribute('data-iac-aplus', '');
    host.hidden = true;
    if (reelsAnchor && reelsAnchor.parentNode) reelsAnchor.insertAdjacentElement('beforebegin', host);
    else if (main && main.parentNode) main.insertAdjacentElement('afterend', host);
  }
  if (document.getElementById('iac-aplus-js')) {
    if (window.IACAplus) window.IACAplus.init();
    return;
  }
  const script = document.createElement('script');
  script.id = 'iac-aplus-js';
  script.src = '/js/aplus-content.js';
  script.defer = true;
  document.head.appendChild(script);
}

// ── Read sample ────────────────────────────────────────────────────────────
// The admin-uploaded "Read sample" PDF. read-sample.js asks whether this book
// has one and only then adds the button, so books without a sample are untouched.
function initReadSample() {
  if (!isProductDetailPage()) return;
  if (document.getElementById('iac-read-sample-js')) {
    if (window.IACReadSample) window.IACReadSample.init();
    return;
  }
  const script = document.createElement('script');
  script.id = 'iac-read-sample-js';
  script.src = '/js/read-sample.js';
  script.defer = true;
  document.head.appendChild(script);
}

// ── Also on Amazon / Flipkart ──────────────────────────────────────────────
// Store links set per book in the admin product editor. marketplace-links.js
// asks whether this book has any and only then adds the buttons.
function initMarketplaceLinks() {
  if (!isProductDetailPage()) return;
  if (document.getElementById('iac-marketplace-links-js')) {
    if (window.IACMarketplaceLinks) window.IACMarketplaceLinks.init();
    return;
  }
  const script = document.createElement('script');
  script.id = 'iac-marketplace-links-js';
  script.src = '/js/marketplace-links.js';
  script.defer = true;
  document.head.appendChild(script);
}

function getCurrentProductItem() {
  try {
    if (typeof currentItem !== 'undefined' && currentItem && currentItem.title) return currentItem;
  } catch {}
  return null;
}

function formatFbtPrice(value) {
  const n = Number(value) || 0;
  return '₹ ' + n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

function itemFromFbtProduct(product) {
  return {
    id: product.id || product.url || `/product/${product.slug}/`,
    title: product.title || '',
    author: product.author || '',
    price: Number(product.price) || 0,
    img: product.img || '',
    url: product.url || `/product/${product.slug}/`,
    sku: product.sku || '',
    qty: 1,
  };
}

function injectFbtStyles() {
  if (document.getElementById('iacFbtStyles')) return;
  const style = document.createElement('style');
  style.id = 'iacFbtStyles';
  style.textContent = `
    .iac-fbt{max-width:1260px;margin:1.7rem auto 0;padding:0 1rem}
    .iac-fbt.iac-fbt--inline{max-width:none;margin:1.2rem 0 1.4rem;padding:0}
    .iac-fbt--inline .iac-fbt-head{flex-wrap:wrap}
    .iac-fbt-inner{border:1px solid var(--border,rgba(138,106,31,.28));background:var(--panel,#fff);padding:1.2rem}
    .iac-fbt-head{display:flex;justify-content:space-between;gap:1rem;align-items:flex-start;margin-bottom:.85rem}
    .iac-fbt-title{font-family:"Cormorant Garamond",serif;font-size:1.45rem;line-height:1.1;color:var(--cream,#2a2018);font-weight:500}
    .iac-fbt-sub{font-size:.62rem;letter-spacing:.16em;text-transform:uppercase;color:var(--muted,#5a4a38);margin-top:.25rem}
    .iac-fbt-list{display:grid;gap:.65rem}
    .iac-fbt-row{display:grid;grid-template-columns:auto 52px minmax(0,1fr) auto;gap:.75rem;align-items:center;border-top:1px solid var(--border,rgba(138,106,31,.22));padding-top:.65rem}
    .iac-fbt-check{width:20px;height:20px;accent-color:var(--gold,#8a6a1f);cursor:pointer}
    .iac-fbt-img{width:52px;aspect-ratio:2/3;border:1px solid var(--border,rgba(138,106,31,.22));background:rgba(138,106,31,.06);overflow:hidden}
    .iac-fbt-img img{width:100%;height:100%;object-fit:cover;display:block}
    .iac-fbt-name{font-family:"Cormorant Garamond",serif;font-size:1rem;line-height:1.2;color:var(--cream,#2a2018);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .iac-fbt-link{color:inherit;text-decoration:none;cursor:pointer}
    .iac-fbt-link:hover,.iac-fbt-link:focus-visible{text-decoration:underline;text-underline-offset:3px;color:var(--gold,#8a6a1f)}
    .iac-fbt-author{font-size:.64rem;letter-spacing:.06em;color:var(--muted,#5a4a38);margin-top:.15rem}
    .iac-fbt-pill{display:inline-block;margin-left:.45rem;font:600 .52rem Montserrat,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--gold,#8a6a1f);border:1px solid var(--border,rgba(138,106,31,.28));padding:.12rem .35rem;vertical-align:middle}
    .iac-fbt-price{text-align:right;font-family:"Cormorant Garamond",serif;font-size:1.08rem;color:var(--gold,#8a6a1f);font-weight:600;white-space:nowrap}
    .iac-fbt-orig{display:block;font:.68rem Montserrat,sans-serif;color:var(--muted,#5a4a38);text-decoration:line-through;font-weight:400}
    .iac-fbt-foot{display:flex;justify-content:space-between;align-items:center;gap:1rem;margin-top:1rem;padding-top:1rem;border-top:1px dashed var(--border,rgba(138,106,31,.28));flex-wrap:wrap}
    .iac-fbt-total-label{display:block;font-size:.58rem;letter-spacing:.2em;text-transform:uppercase;color:var(--muted,#5a4a38)}
    .iac-fbt-total{font-family:"Cormorant Garamond",serif;font-size:1.55rem;color:var(--gold,#8a6a1f);font-weight:600}
    .iac-fbt-btn{font:700 .62rem Montserrat,sans-serif;letter-spacing:.2em;text-transform:uppercase;padding:.95rem 1.4rem;background:var(--gold,#8a6a1f);color:var(--bg,#fff);border:1px solid var(--gold,#8a6a1f);cursor:pointer}
    .iac-fbt-btn:hover{filter:brightness(1.05);transform:translateY(-1px)}
    @media(max-width:760px){
      .iac-fbt{margin:1.2rem auto 0;padding:0 1rem 0}
      .iac-fbt-inner{padding:1rem}
      .iac-fbt-row{grid-template-columns:auto 44px minmax(0,1fr);gap:.6rem}
      .iac-fbt-img{width:44px}
      .iac-fbt-price{grid-column:3;text-align:left;font-size:.95rem}
      .iac-fbt-foot{display:block}
      .iac-fbt-btn{width:100%;margin-top:.8rem}
    }
  `;
  document.head.appendChild(style);
}

function updateInjectedFbtTotal() {
  const rows = document.querySelectorAll('[data-iac-fbt-row]');
  let total = 0;
  let count = 0;
  rows.forEach((row) => {
    const check = row.querySelector('.iac-fbt-check');
    if (!check || !check.checked) return;
    total += Number(row.dataset.price) || 0;
    count += 1;
  });
  const totalEl = document.getElementById('iacFbtTotal');
  const countEl = document.getElementById('iacFbtCount');
  if (totalEl) totalEl.textContent = formatFbtPrice(total);
  if (countEl) countEl.textContent = `${count} selected`;
}

function addInjectedFbtToCart(button) {
  const rows = document.querySelectorAll('[data-iac-fbt-row]');
  const selected = [];
  rows.forEach((row) => {
    const check = row.querySelector('.iac-fbt-check');
    if (!check || !check.checked) return;
    try {
      selected.push(JSON.parse(row.dataset.item || '{}'));
    } catch {}
  });
  if (!selected.length) {
    showToast('Select at least one book');
    return;
  }

  if (button) {
    button.disabled = true;
    button.textContent = 'Adding...';
  }
  localStorage.removeItem('iac_buy_now_cart');
  const cart = getCart();
  selected.forEach((item) => {
    const clean = { ...item, qty: 1 };
    const existing = cart.find((cartItem) => cartItem.id === clean.id);
    if (existing) existing.qty = (existing.qty || 1) + 1;
    else cart.push(clean);
  });
  saveCart(cart);
  setTimeout(() => {
    if (button) {
      button.disabled = false;
      button.textContent = '+ Add selected bundle';
    }
    openCart();
    showToast(`${selected.length} books added to cart`);
  }, 180);
}

function renderInjectedFbt(data) {
  const current = getCurrentProductItem();
  const recommendations = Array.isArray(data.recommendations) ? data.recommendations.slice(0, 3) : [];
  if (!current || !recommendations.length) return;

  const existing = document.getElementById('iacFbtSection');
  if (existing) existing.remove();

  injectFbtStyles();
  const currentItemForCart = {
    ...current,
    id: current.id || current.url || location.pathname,
    url: current.url || location.pathname,
    price: Number(current.price) || 0,
    qty: 1,
  };
  const items = [currentItemForCart, ...recommendations.map(itemFromFbtProduct)];
  const rows = items.map((item, index) => {
    const original = index > 0 ? recommendations[index - 1]?.originalPrice || 0 : 0;
    const href = item.url || '#';
    const encoded = esc(JSON.stringify(item));
    return `
      <div class="iac-fbt-row" data-iac-fbt-row data-price="${Number(item.price) || 0}" data-item="${encoded}">
        <input class="iac-fbt-check" type="checkbox" checked onchange="updateInjectedFbtTotal()" aria-label="Select ${esc(item.title)}">
        <a class="iac-fbt-img" href="${esc(href)}" ${index === 0 ? 'onclick="event.preventDefault()"' : ''}>
          ${item.img ? `<img src="${esc(iacImg(item.img,140))}" alt="${esc(item.title)} cover" loading="lazy">` : ''}
        </a>
        <div>
          <div class="iac-fbt-name">${index === 0 ? esc(item.title) : `<a class="iac-fbt-link" href="${esc(href)}">${esc(item.title)}</a>`}${index === 0 ? '<span class="iac-fbt-pill">This item</span>' : ''}</div>
          <div class="iac-fbt-author">${esc(item.author || '')}</div>
        </div>
        <div class="iac-fbt-price">
          ${formatFbtPrice(item.price)}
          ${original > item.price ? `<span class="iac-fbt-orig">${formatFbtPrice(original)}</span>` : ''}
        </div>
      </div>
    `;
  }).join('');

  const section = document.createElement('section');
  section.id = 'iacFbtSection';
  section.className = 'iac-fbt';
  section.innerHTML = `
    <div class="iac-fbt-inner">
      <div class="iac-fbt-head">
        <div>
          <div class="iac-fbt-title">${esc(data.panel_title || 'Frequently bought together')}</div>
          <div class="iac-fbt-sub">${esc(data.panel_sub || 'Smart picks based on this book, category, author and price range')}</div>
        </div>
        <div class="iac-fbt-sub" id="iacFbtCount">0 selected</div>
      </div>
      <div class="iac-fbt-list">${rows}</div>
      <div class="iac-fbt-foot">
        <div>
          <span class="iac-fbt-total-label">Bundle total</span>
          <span class="iac-fbt-total" id="iacFbtTotal">₹ 0</span>
        </div>
        <button class="iac-fbt-btn" onclick="addInjectedFbtToCart(this)">+ Add selected bundle</button>
      </div>
    </div>
  `;

  // Place the FBT bar directly BELOW the #InkAndChaiBookstagram reels so the
  // reels always sit above it. The reels container ([data-iac-reels] on static
  // pages, #bookstagramContent on the dynamic template) is server-rendered and
  // present in the DOM even before reels.js finishes, so it's a stable anchor.
  // Fall back to just-after-<main> when no reels strip exists on the page.
  const reelsAnchor = document.querySelector('[data-iac-reels], #bookstagramContent');
  const main = document.querySelector('main.wrap') || document.querySelector('main') || document.getElementById('productContent');
  // A sponsored bundle goes high up, just under the buy box and delivery
  // details (before "About this book"), where it is seen without scrolling.
  const aboutAnchor = data.basis === 'sponsored' ? document.querySelector('.desc') : null;
  if (aboutAnchor && aboutAnchor.parentNode) {
    section.classList.add('iac-fbt--inline');
    aboutAnchor.insertAdjacentElement('beforebegin', section);
  } else if (reelsAnchor && reelsAnchor.parentNode) {
    reelsAnchor.insertAdjacentElement('afterend', section);
  } else if (main && main.parentNode) {
    main.insertAdjacentElement('afterend', section);
  }
  updateInjectedFbtTotal();
}

// ── You may also like ──────────────────────────────────────────────────────
// Ranked by the server (frequently-bought?mode=related, utils/related-books.js):
// same series, same author, bought together, then books about the same thing,
// one language and one format of each book. Baked pages get their build-time
// shelf replaced in place (same card markup, so the theme styles still apply);
// admin-added books, which had no shelf at all, get one added.
function relHeadingHtml(heading) {
  return heading && heading.kind === 'author' && heading.author
    ? `More by <em>${esc(heading.author)}</em>`
    : 'You May Also <em>Like</em>';
}

function fillBakedCard(card, p) {
  card.setAttribute('href', p.url);
  const img = card.querySelector('img');
  if (img) {
    img.loading = 'lazy';   // the shelf now runs to 24 books
    img.src = iacImg(p.img, 400);
    img.alt = p.title;
    img.removeAttribute('srcset');
    // A missing cover leaves an empty box; drop the card instead.
    let alt = p.img_alt || '';
    img.onerror = function () {
      if (alt) { img.src = alt; alt = ''; return; }   // R2 copy missing: try the original cover
      card.remove();
    };
  }
  const divs = card.querySelectorAll(':scope > div');
  if (divs[1]) divs[1].textContent = p.title;
  if (divs[2]) divs[2].textContent = p.author && !/^various$/i.test(p.author) ? p.author : '';
  if (divs[3]) divs[3].textContent = p.priceText || formatFbtPrice(p.price);
  return card;
}

function injectRelStyles() {
  if (document.getElementById('iacRelStyles')) return;
  const style = document.createElement('style');
  style.id = 'iacRelStyles';
  style.textContent = `
    .iac-rel{max-width:1260px;margin:2.2rem auto 0;padding:2rem 1rem 3rem;border-top:1px solid var(--border,rgba(138,106,31,.2))}
    .iac-rel h2{font-family:'Cormorant Garamond',Georgia,serif;font-weight:400;font-size:1.7rem;margin:0 0 1.4rem;color:var(--cream,inherit)}
    .iac-rel-grid{display:grid;grid-template-columns:repeat(6,1fr);gap:1.1rem}
    .iac-rel-card{display:block;text-decoration:none;color:inherit}
    .iac-rel-cover{aspect-ratio:2/3;overflow:hidden;margin-bottom:.6rem;border-radius:14px;background:var(--panel,rgba(0,0,0,.04))}
    .iac-rel-cover img{width:100%;height:100%;object-fit:contain;display:block}
    .iac-rel-name{font-size:.88rem;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .iac-rel-author{font-size:.7rem;color:var(--muted,#888);margin:.15rem 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .iac-rel-price{font-size:.84rem;font-weight:600;color:var(--gold,inherit)}
    @media (max-width:900px){.iac-rel-grid{grid-template-columns:repeat(3,1fr)}}
    @media (max-width:560px){.iac-rel-grid{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:.8rem;padding-bottom:.4rem}
      .iac-rel-card{flex:0 0 38%;scroll-snap-align:start}}
  `;
  document.head.appendChild(style);
}

function relCardHtml(p) {
  const author = p.author && !/^various$/i.test(p.author) ? p.author : '';
  return `<a class="iac-rel-card" href="${esc(p.url)}">
      <div class="iac-rel-cover"><img src="${esc(iacImg(p.img, 400))}" data-alt="${esc(p.img_alt || '')}" alt="${esc(p.title)}" loading="lazy" onerror="if(this.dataset.alt){this.src=this.dataset.alt;this.dataset.alt=''}else{this.closest('a').remove()}"></div>
      <div class="iac-rel-name">${esc(p.title)}</div>
      <div class="iac-rel-author">${esc(author)}</div>
      <div class="iac-rel-price">${esc(p.priceText || formatFbtPrice(p.price))}</div>
    </a>`;
}

async function initRelatedShelf() {
  if (!isProductDetailPage()) return;
  const slug = getProductPageSlug();
  if (!slug || document.getElementById('iacRelatedShelf')) return;
  let data;
  try {
    const res = await fetch(`/.netlify/functions/frequently-bought?slug=${encodeURIComponent(slug)}&mode=related&limit=24&fill=1&v=4`, { cache: 'force-cache' });
    if (!res.ok) return;
    data = await res.json();
  } catch (e) { return; }
  // An unknown book gets bestsellers back; the page's own shelf is better than that.
  if (!data || data.basis !== 'related') return;
  const shown = await window.IACBrowseHidden.filter(data.recommendations || []);
  const recs = shown.filter(p => p && p.url && p.title && p.img && Number(p.price) > 0);
  if (recs.length < 3) return;

  const bakedGrid = document.querySelector('.also-grid');
  if (bakedGrid) {
    const template = bakedGrid.querySelector('a[href*="/product/"]');
    const h2 = bakedGrid.parentElement && bakedGrid.parentElement.querySelector('h2');
    if (!template) return;
    const cards = recs.map(p => fillBakedCard(template.cloneNode(true), p));
    bakedGrid.replaceChildren(...cards);
    bakedGrid.parentElement.id = 'iacRelatedShelf';
    if (h2) {
      h2.innerHTML = relHeadingHtml(data.heading);
      // Baked inline colour is near-white, which vanishes on the light theme.
      h2.style.color = 'inherit';
    }
    return;
  }

  injectRelStyles();
  const section = document.createElement('section');
  section.id = 'iacRelatedShelf';
  section.className = 'iac-rel';
  section.innerHTML = `<h2>${relHeadingHtml(data.heading)}</h2><div class="iac-rel-grid">${recs.map(relCardHtml).join('')}</div>`;
  const footer = document.getElementById('iacPdpExtra') || document.querySelector('footer');
  const main = document.querySelector('main.wrap') || document.querySelector('main');
  if (footer && footer.parentNode) footer.insertAdjacentElement('beforebegin', section);
  else if (main && main.parentNode) main.insertAdjacentElement('afterend', section);
}

// ── New arrivals + browsing history on product pages (owner, 1 Dec 2026) ───
// Two more shelves under "You May Also Like": the newest books added in the
// admin (new-arrivals-custom), and the books THIS shopper looked at, kept in
// their own browser only (localStorage, nothing is sent anywhere).
const IAC_HISTORY_KEY = 'iac_recently_viewed';
const IAC_HISTORY_MAX = 30;
const IAC_EXTRA_SHOW = 20;   // one swipeable row, so it can run longer

/** Host for the extra shelves, just above the footer, in a fixed order. */
function pdpExtraHost() {
  if (!isProductDetailPage()) return null;
  let host = document.getElementById('iacPdpExtra');
  if (host) return host;
  const footer = document.querySelector('footer');
  const main = document.querySelector('main.wrap') || document.querySelector('main');
  if (!footer && !main) return null;
  host = document.createElement('div');
  host.id = 'iacPdpExtra';
  host.innerHTML = '<section id="iacNewArrivalsShelf" class="iac-rel" hidden></section><section id="iacHistoryShelf" class="iac-rel" hidden></section>';
  if (footer && footer.parentNode) footer.insertAdjacentElement('beforebegin', host);
  else main.insertAdjacentElement('afterend', host);
  return host;
}

/** This page's book, from its JSON-LD, falling back to the page itself. */
function currentPdpBook() {
  const slug = getProductPageSlug();
  if (!slug) return null;
  let ld = null;
  document.querySelectorAll('script[type="application/ld+json"]').forEach(sc => {
    if (ld) return;
    try {
      const d = JSON.parse(sc.textContent);
      const list = Array.isArray(d) ? d : (d['@graph'] || [d]);
      ld = list.find(x => x && (x['@type'] === 'Book' || x['@type'] === 'Product')) || null;
    } catch (e) { /* not ours */ }
  });
  const meta = (n) => (document.querySelector(`meta[property="${n}"]`) || {}).content || '';
  const h1 = document.querySelector('h1');
  const title = String((ld && ld.name) || (h1 && h1.textContent) || '').trim();
  const imgRaw = ld && ld.image ? (Array.isArray(ld.image) ? ld.image[0] : ld.image) : meta('og:image');
  const img = typeof imgRaw === 'object' && imgRaw ? (imgRaw.url || '') : String(imgRaw || '');
  const offer = ld && ld.offers ? (Array.isArray(ld.offers) ? ld.offers[0] : ld.offers) : null;
  let price = Number(offer && offer.price) || 0;
  if (!price) {
    const el = document.querySelector('[data-product-price]') || document.querySelector('.price');
    price = Number(String((el && (el.getAttribute('data-product-price') || (window.IACCurrency ? window.IACCurrency.rupeeText(el) : el.textContent))) || '').replace(/[^\d.]/g, '')) || 0;
  }
  const author = ld && ld.author ? String((Array.isArray(ld.author) ? ld.author[0] : ld.author).name || '') : '';
  if (!title || !img) return null;
  return { slug, url: `/product/${slug}/`, title, author, img, price };
}

function readBrowsingHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(IAC_HISTORY_KEY) || '[]');
    return Array.isArray(list) ? list.filter(b => b && b.slug && b.url && b.title && b.img) : [];
  } catch (e) { return []; }
}

function recordProductView() {
  if (!isProductDetailPage()) return;
  // Sold-out pages have no price to show; they are not worth a return visit.
  if (document.querySelector('.ic-unavail')) return;
  const book = currentPdpBook();
  if (!book) return;
  const list = [{ ...book, at: Date.now() }, ...readBrowsingHistory().filter(b => b.slug !== book.slug)].slice(0, IAC_HISTORY_MAX);
  try { localStorage.setItem(IAC_HISTORY_KEY, JSON.stringify(list)); } catch (e) { /* private mode */ }
}

function fillPdpShelf(section, headingHtml, books) {
  if (!section || !books.length) return;
  injectRelStyles();
  injectRowStyles();
  section.classList.add('iac-row');
  section.innerHTML = `<h2 style="display:flex;align-items:baseline;justify-content:space-between;gap:1rem;flex-wrap:wrap">${headingHtml}</h2>`
    + '<div class="iac-row-wrap"><button type="button" class="iac-row-btn prev" aria-label="Scroll left">‹</button>'
    + `<div class="iac-row-track">${books.map(relCardHtml).join('')}</div>`
    + '<button type="button" class="iac-row-btn next" aria-label="Scroll right">›</button></div>';
  section.hidden = false;
  const track = section.querySelector('.iac-row-track');
  const prev = section.querySelector('.iac-row-btn.prev');
  const next = section.querySelector('.iac-row-btn.next');
  const sync = () => {
    prev.disabled = track.scrollLeft <= 4;
    next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 4;
  };
  prev.addEventListener('click', () => track.scrollBy({ left: -track.clientWidth * 0.85, behavior: 'smooth' }));
  next.addEventListener('click', () => track.scrollBy({ left: track.clientWidth * 0.85, behavior: 'smooth' }));
  track.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync);
  sync();
}

// Amazon-style single row: small covers, swipe on touch, arrows on desktop.
function injectRowStyles() {
  if (document.getElementById('iacRowStyles')) return;
  const style = document.createElement('style');
  style.id = 'iacRowStyles';
  style.textContent = `
    .iac-row{padding-bottom:1.6rem}
    .iac-row h2{font-size:1.4rem;margin-bottom:.9rem}
    .iac-row-wrap{position:relative}
    .iac-row-track{display:flex;gap:.9rem;overflow-x:auto;scroll-snap-type:x proximity;scroll-behavior:smooth;
      -webkit-overflow-scrolling:touch;scrollbar-width:none;padding:.2rem .1rem .4rem}
    .iac-row-track::-webkit-scrollbar{display:none}
    .iac-row .iac-rel-card{flex:0 0 138px;width:138px;min-width:0;max-width:138px;scroll-snap-align:start}
    .iac-row .iac-rel-cover{border-radius:8px;margin-bottom:.4rem;width:100%;aspect-ratio:2/3}
    .iac-row .iac-rel-cover img{width:100%;height:100%;max-width:100%;object-fit:contain}
    .iac-row .iac-rel-name{font-size:.76rem}
    .iac-row .iac-rel-author{font-size:.64rem}
    .iac-row .iac-rel-price{font-size:.76rem}
    .iac-row-btn{position:absolute;top:calc(50% - 2.6rem);transform:translateY(-50%);z-index:2;width:38px;height:64px;
      border:1px solid var(--border,rgba(138,106,31,.3));border-radius:8px;background:var(--panel,#fff);color:inherit;
      font-size:1.7rem;line-height:1;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.12)}
    .iac-row-btn.prev{left:-.6rem}.iac-row-btn.next{right:-.6rem}
    .iac-row-btn:disabled{opacity:0;pointer-events:none}
    @media (hover:none),(max-width:760px){.iac-row-btn{display:none}}
    @media (max-width:560px){.iac-row .iac-rel-card{flex-basis:108px;width:108px;max-width:108px}.iac-row h2{font-size:1.2rem}}
  `;
  document.head.appendChild(style);
}

async function initNewArrivalsShelf() {
  const host = pdpExtraHost();
  if (!host) return;
  let books = [];
  try {
    const res = await fetch('/.netlify/functions/new-arrivals-custom');
    if (!res.ok) return;
    const data = await res.json();
    books = (data.books || []).map(b => ({
      slug: String(b.slug || '').toLowerCase(), url: `/product/${encodeURIComponent(b.slug)}/`,
      title: b.title, author: b.author, img: b.image, price: Number(b.price) || 0,
    }));
  } catch (e) { return; }
  const own = getProductPageSlug();
  books = (await window.IACBrowseHidden.filter(books)).filter(b => b.slug !== own && b.title && b.img && b.price > 0);
  fillPdpShelf(host.querySelector('#iacNewArrivalsShelf'),
    '<span>New <em>Arrivals</em></span><a href="/new-arrivals/" style="font-size:.85rem;font-family:inherit;color:var(--gold,inherit);text-decoration:none">See all →</a>',
    books.slice(0, IAC_EXTRA_SHOW));
}

async function initHistoryShelf() {
  const host = pdpExtraHost();
  if (!host) return;
  const own = getProductPageSlug();
  const books = (await window.IACBrowseHidden.filter(readBrowsingHistory())).filter(b => b.slug !== own);
  const section = host.querySelector('#iacHistoryShelf');
  fillPdpShelf(section,
    '<span>Your Browsing <em>History</em></span><button type="button" id="iacHistoryClear" style="font-size:.8rem;font-family:inherit;background:none;border:1px solid var(--border,rgba(138,106,31,.35));border-radius:999px;padding:.3rem .8rem;color:inherit;cursor:pointer">Clear history</button>',
    books.slice(0, IAC_EXTRA_SHOW));
  const clear = section && section.querySelector('#iacHistoryClear');
  if (clear) clear.addEventListener('click', () => {
    try { localStorage.removeItem(IAC_HISTORY_KEY); } catch (e) { /* ignore */ }
    section.hidden = true;
    section.innerHTML = '';
  });
}

async function initFrequentlyBoughtTogether() {
  if (!isProductDetailPage()) return;
  if (document.getElementById('fbtContent')) return;
  const slug = getProductPageSlug();
  if (!slug) return;

  try {
    const res = await fetch(`/.netlify/functions/frequently-bought?slug=${encodeURIComponent(slug)}`, { cache: 'force-cache' });
    if (!res.ok) return;
    const data = await res.json();
    data.recommendations = await window.IACBrowseHidden.filter(data.recommendations);
    renderInjectedFbt(data);
  } catch (err) {
    console.warn('Frequently bought together unavailable:', err.message);
  }
}

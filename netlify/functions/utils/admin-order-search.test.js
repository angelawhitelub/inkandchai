'use strict';

// Admin Orders: a search looks through every order whatever card is open, and a
// card shows only its own orders (owner, 22 Dec 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../../../public/admin/index.html'), 'utf8');
const cut = (from, to) => {
  const a = html.indexOf(from);
  assert.ok(a > 0, from);
  const b = html.indexOf(to, a);
  assert.ok(b > a, to);
  return html.slice(a, b);
};
const src = [
  cut('const CANCELLED_FAMILY', '// Cancelled tab sub-slices'),
  cut('function isInTransit(o)', '// Answered the failed-delivery'),
  cut('function paintFilterTabs(', '// Best-known moment an order'),
  cut('let _searchTexts = new WeakMap()', '// Search once the typing pauses'),
  cut('const searchCompact =', '// ── Book search summary'),
  cut('function bookLineTitle(', 'function bookStage('),
  cut('function bookTitleMatcher(', '// ── Lifetime net orders'),
  cut('// Is the text a book search?', '  // Cancelled tab: show the split'),
  '}',
].join('\n');

const order = (n, status, extra = {}) => ({
  id: `db${n}`, razorpay_order_id: `IC-20261201-AAA${n}Z`, status, customer_name: `Customer ${n}`, customer_phone: `900000000${n}`,
  created_at: '2026-12-01T06:00:00Z', cart_items: [{ title: n % 2 ? 'Peer-e-Kamil' : 'Itihasa' }], ...extra,
});
const ORDERS = [
  order(1, 'shipped', { tracking_id: '143449611111111' }), order(2, 'delivered'), order(3, 'paid', { created_at: '2026-12-22T06:00:00Z' }),
  order(4, 'cancelled'), order(5, 'cod_pending', { created_at: '2026-12-22T06:00:00Z' }), order(6, 'refunded', { cancelled_at: '2026-12-02' }),
  order(7, 'shipped', { last_courier_status: 'Undelivered' }), order(8, 'out_for_delivery'), order(9, 'rto'),
];

function admin() {
  const els = {};
  const document = {
    getElementById: (id) => (els[id] ||= { value: '', style: {}, innerHTML: '', textContent: '' }),
    querySelectorAll: () => [], querySelector: () => null,
  };
  const stubs = {
    document,
    orderIsUnshipped: (o) => ['paid', 'cod_pending'].includes(o.status),
    isPartialOrder: () => false, isPendingOnlineOrder: () => false, hasOpenCancelRequest: () => false, isDeliveryReplied: () => false,
    orderPreorder: () => ({}), isCourierCancelled: () => false, cancelledInRange: () => true, shipByMatches: () => true, intlCountry: () => '',
    renderBookSummary() {}, updateRegionCounts() {}, loadDupHolds() {},
    orderSearchHaystack: (o) => [o.razorpay_order_id, o.customer_name, o.customer_phone, o.tracking_id, o.cart_items[0].title].join(' ').toLowerCase(),
  };
  const make = new Function(...Object.keys(stubs), 'allOrders', `
    let filtered = [], currentFilter = '', currentRegion = '', tablePage = 1, tableView = null, cancelledRange = '', cancelledCourierOnly = false;
    let sortField = 'razorpay_order_id', sortAsc = true, _searchTimer = null; const _dupHolds = new Map();
    function paintRegion() {}
    ${src}
    return { setFilter, applyFilters, showEveryMatch,
      get at() { return tablePage; }, set at(n) { tablePage = n; }, sort(f) { sortField = f; applyFilters(); },
      get tab() { return currentFilter; }, get wide() { return _searchWide; },
      get shown() { return filtered.map((o) => Number(o.id.slice(2))).sort(); } };`);
  const page = make(...Object.values(stubs), ORDERS);
  page.type = (text) => { document.getElementById('searchBox').value = text; page.applyFilters(); return page.shown; };
  page.dates = (from, to) => { document.getElementById('dateFrom').value = from; document.getElementById('dateTo').value = to; page.applyFilters(); };
  page.note = () => document.getElementById('searchScopeNote').innerHTML;
  return page;
}

test('a shipped order is found while Unshipped is open', () => {
  const page = admin();
  page.setFilter(null, '__unshipped');
  assert.deepEqual(page.shown, [3, 5]);
  assert.deepEqual(page.type('IC-20261201-AAA1Z'), [1]);
  assert.deepEqual(page.type('143449611111111'), [1]);        // its AWB
  assert.deepEqual(page.type('9000000004'), [4]);             // a cancelled order, by phone
  assert.deepEqual(page.type(''), [3, 5]);                    // emptied: back to Unshipped
  assert.equal(page.tab, '__unshipped');
});

test('a card clicked after a search narrows it, until the text changes', () => {
  const page = admin();
  assert.deepEqual(page.type('peer'), [1, 3, 5, 7, 9]);
  page.setFilter(null, 'paid');
  assert.deepEqual(page.shown, [3]);
  assert.match(page.note(), /Showing 1 of 5 matching orders/);
  assert.deepEqual(page.type('itihasa'), [2, 4, 6, 8]);
  assert.equal(page.tab, '');
});

test('each card shows only its own orders', () => {
  const page = admin();
  const want = { '': [1, 2, 3, 5, 7, 8, 9], shipped: [1], delivered: [2], paid: [3], cancelled: [4, 6], cod_pending: [5], refunded: [6], __delivery_failed: [7], out_for_delivery: [8], rto: [9] };
  for (const [tab, ids] of Object.entries(want)) {
    page.setFilter(null, tab);
    assert.deepEqual(page.shown, ids, tab || 'All');
  }
});

test('a looked-up order shows even outside the chosen dates; a book search keeps them', () => {
  const page = admin();
  page.dates('2026-12-22', '2026-12-22');
  assert.deepEqual(page.type('IC-20261201-AAA2Z'), [2]);
  assert.equal(page.wide, true);
  assert.deepEqual(page.type('peer'), [3, 5]);
  assert.equal(page.wide, false);
  assert.match(page.note(), /Show all 5/);
  page.showEveryMatch();
  assert.deepEqual(page.shown, [1, 3, 5, 7, 9]);
});

test('a refresh or an action keeps the open page; a new view starts at page 1', () => {
  const page = admin();
  page.setFilter(null, 'shipped');
  page.at = 4;
  page.applyFilters();                       // the 90 s refresh, or after booking / editing an order
  assert.equal(page.at, 4);
  for (const change of [() => page.type('peer'), () => page.dates('2026-12-01', ''), () => page.sort('status'), () => page.setFilter(null, 'paid'), () => page.setFilter(null, 'paid')]) {
    page.at = 4;
    change();
    assert.equal(page.at, 1, String(change));
    page.at = 4;
    page.applyFilters();
    assert.equal(page.at, 4);
  }
  assert.doesNotMatch(cut('async function fetchOrders(', '// Never blank a populated table'), /tablePage\s*=/);
  assert.match(cut('function invApplyFilters()', 'function invSetSort('), /if \(view !== invView\) \{ invView = view; invPage = 0; \}/);
});

test('Edit order details: one row per book with shop suggestions; a click into a name never changes the order', () => {
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../public/admin/index.html'), 'utf8');
  assert.doesNotMatch(page, /iacEditBooks'/);
  assert.match(page, /admin-product-search\?close=1&limit=8&q=/);
  assert.match(page, /if \(books\.lines\) payload\.book_lines = books\.lines;/);
  assert.match(page, /same\.length === 1 && !look/);
});

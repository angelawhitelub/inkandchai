'use strict';

// Free delivery on prepaid orders above ₹200 (owner, 21 Dec 2026): the till, the
// checkout, the cart and the words on the pages must all say the same.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (p) => fs.readFileSync(path.join(__dirname, '../../..', p), 'utf8');
const checkout = read('public/checkout/index.html');
const { orderShipping } = require('./free-delivery');

test('the free-delivery bar is built into the shop pages, once', () => {
  for (const p of ['public/cart/index.html', 'public/checkout/index.html', 'public/books/index.html', 'public/track/index.html', 'public/category/index.html', 'public/hindi-books/index.html', 'public/404.html']) {
    const html = read(p);
    assert.equal(html.split('class="promo iac-ship-strip"').length - 1, 1, p);
    assert.match(html, /Free delivery<\/strong> on prepaid orders above ₹200</, p);
    assert.match(html, /<body[^>]*>\s*<!--IAC-SHIP-STRIP-->/, p);
  }
  // Product pages have their own bar; the admin and eBooks (nothing is delivered) have none.
  for (const p of ['public/admin/index.html', 'public/ebooks/index.html']) assert.ok(!read(p).includes('iac-ship-strip'), p);
  assert.match(read('worker/index.js'), /const PROMO_HTML = '🚚 <strong>Free delivery on prepaid orders above ₹200</);
});

test('visitors outside India do not keep the bar', () => {
  assert.match(read('public/cart/index.html'), /html\.iac-abroad :is\(\.iac-ship-strip,\.iac-free\)\{display:none!important\}/);
  assert.match(read('public/js/currency.js'), /classList\.toggle\('iac-abroad', api\.abroad\)/);
});

test('checkout and cart agree with the till: prepaid free above ₹200, COD from ₹499', () => {
  const cart = read('public/js/cart.js');
  const win = {};
  const src = cart.slice(cart.indexOf('const FREE_SHIPPING_THRESHOLD'), cart.indexOf('// ── UI helpers'));
  new Function('window', 'getCart', 'updateCartUI', 'iacCartSlug', 'fetch', src)(win, () => [], () => {}, () => '', () => Promise.reject(new Error('offline')));
  for (const [file, html] of [['checkout', checkout], ['generate_site.py', read('generate_site.py')]]) {
    const m = html.match(/function freeByAmount\(subtotal, method\) \{[\s\S]*?\n\}/);
    assert.ok(m, file);
    const limit = html.match(/const PREPAID_FREE_ABOVE = \d+;/);
    assert.ok(limit, file);
    const free = new Function(`const FREE_SHIPPING_THRESHOLD = 499; ${limit[0]} ${m[0]}; return freeByAmount;`)();
    for (const total of [49, 199, 200, 200.5, 201, 399, 498, 499, 1200]) {
      assert.equal(free(total, 'online') ? 0 : 40, orderShipping([], total, 'prepaid'), `${file} prepaid ${total}`);
      assert.equal(free(total, 'cod') ? 0 : 40, orderShipping([], total, 'cod'), `${file} cod ${total}`);
      assert.equal(win.calcShipping(total), orderShipping([], total, 'prepaid'), `cart prepaid ${total}`);
      assert.equal(win.calcShipping(total, 'cod'), orderShipping([], total, 'cod'), `cart cod ${total}`);
    }
  }
});

test('₹200 itself still pays delivery; ₹201 does not', () => {
  assert.equal(orderShipping([], 200, 'prepaid'), 40);
  assert.equal(orderShipping([], 201, 'prepaid'), 0);
  assert.equal(orderShipping([], 201, 'partial_cod'), 40);
  assert.equal(orderShipping([{ _free_delivery: true }], 99, 'prepaid'), 0);   // a book the admin set to ship free
});

test('small carts are told what is missing, and are never called free', () => {
  const src = checkout.slice(checkout.indexOf('function prepaidFreeNudge('), checkout.indexOf('// The free-delivery line under the summary'));
  const nudge = new Function('PREPAID_FREE_ABOVE', 'freeByAmount', 'getCart', `${src}; return prepaidFreeNudge;`)(200, (s, m) => (m === 'online' ? s > 200 : s >= 499), () => []);
  assert.match(nudge(199, []), /Add ₹2 more for <strong>free delivery<\/strong> when you pay online/);
  assert.match(nudge(200, []), /Add ₹1 more/);
  assert.match(nudge(99, []), /Add ₹102 more/);
  assert.equal(nudge(201, []), '');
  assert.equal(nudge(99, [{ _free_delivery: true }]), '');
  // The cart drawer's bar says the same.
  const cart = read('public/js/cart.js');
  const bar = new Function('window', 'iacHasFreeDelivery', `const FREE_SHIPPING_THRESHOLD = 499, PREPAID_FREE_ABOVE = 200, SHIPPING_FEE = 40;
    ${cart.slice(cart.indexOf('function shipNudgeHtml('), cart.indexOf('function recRowHtml('))}; return shipNudgeHtml;`)({}, () => false);
  assert.match(bar(199), /Add &#8377;2 more for FREE delivery when you pay online/);
  assert.doesNotMatch(bar(200), /is-free/);
  assert.match(bar(201), /Free delivery when you pay online/);
});

test('book cards promise free prepaid delivery only on books above ₹200', () => {
  const name = read('public/category/index.html').match(/book-card-[0-9a-f]{8}\.js/)[0];
  const js = read(`public/js/${name}`);
  assert.ok(read('generate_site.py').includes(js.slice(js.indexOf('function etaLine(b)'), js.indexOf('function repaintEta'))), 'template and file in step');
  const line = new Function('window', 'isSold', 'handlingOf', 'esc', 'etaText', `${js.slice(js.indexOf('function etaLine(b)'), js.indexOf('function repaintEta'))}; return etaLine;`)(
    { Intl }, () => false, () => 0, String, () => 'Wed, 23 Dec');
  for (const [p, shown] of [['₹ 99', false], ['₹ 200', false], ['₹ 201', true], ['Rs. 199', false], ['₹ 1,299', true], ['', false]]) {
    assert.equal(line({ p }).includes('Free delivery on prepaid'), shown, p);
  }
});

// Owner, 20 Dec 2026: "show customers on checkout that they will save n rupees
// (cod handling + delivery fee) as total by paying prepaid".
function saving({ total, noCod = false, intl = false, gate = null, step = 1, bookFree = false }) {
  const src = checkout.slice(checkout.indexOf('function prepaidSaving(cart)'), checkout.indexOf('// The same saving as a box'));
  const delivery = (t, c, method) => ((method === 'online' ? t > 200 : t >= 499) || bookFree ? 0 : 40);
  return new Function('isIntl', '_checkoutStep', '_codGate', 'cartSubtotal', 'calcShipping', 'cartHasNoCod', 'codShortfall', 'orderTotals', 'partialPaymentTotals',
    `${src}; const s = prepaidSaving([{}]); return { ...s, text: s.total > 0 ? prepaidSavingText(s).replace(/<[^>]+>/g, '|') : '' };`)(
    () => intl, step, gate && { gate }, () => total, delivery, () => noCod, () => Math.max(0, 199 - total),
    () => ({ codFee: total < 999 ? 30 : 0 }), () => ({ eligible: total + delivery(total, null, 'cod') >= 299 }));
}

test('the checkout adds up what paying online saves: delivery fee + COD handling fee', () => {
  const small = saving({ total: 329 });
  assert.deepEqual([small.total, small.delivery, small.fee], [70, 40, 30]);
  assert.match(small.text, /Save ₹70 by paying online/);
  assert.doesNotMatch(small.text, /fee/);                   // the total only (owner)
  const mid = saving({ total: 650 });                       // COD delivery already free
  assert.deepEqual([mid.total, mid.delivery, mid.fee], [30, 0, 30]);
  assert.equal(saving({ total: 199 }).total, 30);           // both ways pay delivery: only the COD fee is saved
  assert.equal(saving({ total: 1200 }).total, 0);           // COD costs the same: nothing claimed
  assert.equal(saving({ total: 329, bookFree: true }).total, 30);
});

test('no saving is claimed against a way of paying the customer does not have', () => {
  assert.equal(saving({ total: 120 }).total, 0);                                   // below the COD minimum and the 10% option
  assert.equal(saving({ total: 329, intl: true }).total, 0);
  assert.equal(saving({ total: 329, step: 2, gate: { cod_blocked: true, partial_ok: false } }).total, 0);
  const partial = saving({ total: 329, noCod: true });                             // only the 10% option: no handling fee there
  assert.deepEqual([partial.total, partial.fee, partial.against], [40, 0, 'partial']);
  assert.match(partial.text, /Save ₹40 by paying in full online/);
});

test('a banner published with the old limit shows the current offer', () => {
  const { renderSlide } = require('./banner-slide');
  const html = renderSlide({ stats: [{ num: '₹499+', label: 'free delivery' }, { num: 'COD', label: 'UPI available' }] }, []);
  assert.ok(html.includes('prepaid delivery above ₹200') && !html.includes('₹499+') && html.includes('UPI available'));
  const day = renderSlide({ stats: [{ num: 'FREE', label: 'delivery on prepaid' }] }, []);   // published on 20 Dec
  assert.ok(day.includes('prepaid delivery above ₹200'));
});

test('editing the books of a paid order counts free delivery', async () => {
  const { rebuildOrderBooks } = require('./order-books-rebuild');
  const price = async (t) => ({ title: t, price: 150 });
  const paid = (amount) => ({ status: 'paid', razorpay_payment_id: 'pay_1', amount_paise: amount * 100, cart_items: [{ title: 'A', qty: 1, price: 150 }] });   // ₹40 or none: what was paid decides
  assert.equal((await rebuildOrderBooks('B', paid(150), price)).warning, '');       // paid on 20 Dec: no ₹40
  assert.equal((await rebuildOrderBooks('B', paid(190), price)).warning, '');       // paid with the ₹40
});

test('no page still promises the old limits (₹399, or none)', () => {
  const old = /(prepaid|free)[^<>\n]{0,40}(above|over) (₹|Rs\.|&#8377;)\s?399|(all|every) prepaid orders?|every order you pay|every order paid[^.\n]{0,60}(ships? free|whatever)/i;
  for (const f of ['worker/index.js', 'public/js/cart.js', 'public/checkout/index.html', 'public/cart/index.html', 'public/shipping-policy/index.html',
    'public/about/index.html', 'public/manifest.json', 'public/books-under-499/index.html', 'netlify/functions/ink-ai.js', 'netlify/functions/whatsapp-bot.js',
    'netlify/functions/product-page.js', 'netlify/functions/utils/reading-lists.js']) {
    const lines = read(f).split('\n').filter((l) => /deliver|ship/i.test(l) && old.test(l));
    assert.deepEqual(lines.map((l) => l.trim().slice(0, 160)), [], f);
  }
});

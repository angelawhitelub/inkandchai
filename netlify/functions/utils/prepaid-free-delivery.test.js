'use strict';

// Free delivery on every prepaid order (owner, 20 Dec 2026): the till, the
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
    assert.match(html, /Free delivery<\/strong> on all prepaid orders/, p);
    assert.match(html, /<body[^>]*>\s*<!--IAC-SHIP-STRIP-->/, p);
  }
  // Product pages have their own bar; the admin and eBooks (nothing is delivered) have none.
  for (const p of ['public/admin/index.html', 'public/ebooks/index.html']) assert.ok(!read(p).includes('iac-ship-strip'), p);
  assert.match(read('worker/index.js'), /const PROMO_HTML = '🚚 <strong>Free delivery on all prepaid orders/);
});

test('visitors outside India do not keep the bar', () => {
  assert.match(read('public/cart/index.html'), /html\.iac-abroad :is\(\.iac-ship-strip,\.iac-free\)\{display:none!important\}/);
  assert.match(read('public/js/currency.js'), /classList\.toggle\('iac-abroad', api\.abroad\)/);
});

test('checkout and cart agree with the till: prepaid free at any total, COD from ₹499', () => {
  const cart = read('public/js/cart.js');
  const win = {};
  const src = cart.slice(cart.indexOf('const FREE_SHIPPING_THRESHOLD'), cart.indexOf('// ── UI helpers'));
  new Function('window', 'getCart', 'updateCartUI', 'iacCartSlug', 'fetch', src)(win, () => [], () => {}, () => '', () => Promise.reject(new Error('offline')));
  for (const [file, html] of [['checkout', checkout], ['generate_site.py', read('generate_site.py')]]) {
    const m = html.match(/function freeByAmount\(subtotal, method\) \{[\s\S]*?\n\}/);
    assert.ok(m, file);
    const free = new Function(`const FREE_SHIPPING_THRESHOLD = 499; ${m[0]}; return freeByAmount;`)();
    for (const total of [49, 199, 399, 400, 498, 499, 1200]) {
      assert.equal(free(total, 'online') ? 0 : 40, orderShipping([], total, 'prepaid'), `${file} prepaid ${total}`);
      assert.equal(free(total, 'cod') ? 0 : 40, orderShipping([], total, 'cod'), `${file} cod ${total}`);
      assert.equal(win.calcShipping(total), orderShipping([], total, 'prepaid'), `cart prepaid ${total}`);
      assert.equal(win.calcShipping(total, 'cod'), orderShipping([], total, 'cod'), `cart cod ${total}`);
    }
  }
});

// Owner, 20 Dec 2026: "show customers on checkout that they will save n rupees
// (cod handling + delivery fee) as total by paying prepaid".
function saving({ total, noCod = false, intl = false, gate = null, step = 1, bookFree = false }) {
  const src = checkout.slice(checkout.indexOf('function prepaidSaving(cart)'), checkout.indexOf('// The same saving as a box'));
  const delivery = (t, c, method) => (method === 'online' || t >= 499 || bookFree ? 0 : 40);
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
  assert.ok(html.includes('delivery on prepaid') && !html.includes('₹499+') && html.includes('UPI available'));
});

test('editing the books of a paid order counts free delivery', async () => {
  const { rebuildOrderBooks } = require('./order-books-rebuild');
  const price = async (t) => ({ title: t, price: 150 });
  const paid = (amount) => ({ status: 'paid', razorpay_payment_id: 'pay_1', amount_paise: amount * 100, cart_items: [{ title: 'A', qty: 1, price: 150 }] });
  assert.equal((await rebuildOrderBooks('B', paid(150), price)).warning, '');       // paid since 20 Dec: no ₹40
  assert.equal((await rebuildOrderBooks('B', paid(190), price)).warning, '');       // paid before it, with the ₹40
});

test('no page still promises the old ₹399 limit', () => {
  const old = /(prepaid|free)[^<>\n]{0,40}(above|over) (₹|Rs\.|&#8377;)\s?399/i;
  for (const f of ['worker/index.js', 'public/js/cart.js', 'public/checkout/index.html', 'public/cart/index.html', 'public/shipping-policy/index.html',
    'public/about/index.html', 'public/manifest.json', 'public/books-under-499/index.html', 'netlify/functions/ink-ai.js', 'netlify/functions/whatsapp-bot.js',
    'netlify/functions/product-page.js', 'netlify/functions/utils/reading-lists.js']) {
    const lines = read(f).split('\n').filter((l) => /deliver|ship/i.test(l) && old.test(l));
    assert.deepEqual(lines.map((l) => l.trim().slice(0, 160)), [], f);
  }
});

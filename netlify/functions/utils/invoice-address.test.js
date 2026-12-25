/**
 * The invoice (public/js/invoice.js, one copy for My Orders and the admin) must
 * show the GST-registered address and never the courier pickup point, and its
 * lines must add up to what was charged.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '../../../public', f), 'utf8');

const win = {};
// eslint-disable-next-line no-new-func
new Function('window', read('js/invoice.js'))(win);
const order = (o = {}) => ({
  status: 'delivered', created_at: '2026-12-06T10:00:00Z', razorpay_order_id: 'IC-TEST', amount_paise: 48900, razorpay_payment_id: 'pay_1',
  customer_name: 'Test Reader', customer_address: '1 Test Street, Pune 411001', tracking_id: '1',
  cart_items: [{ title: 'A Book', price: 489, qty: 1 }], ...o,
});
const sums = (o) => { const m = win.iacInvoiceMoney(order(o)); return [m.subtotal, m.discount, m.shipping, m.total]; };

test('invoice: Sold By is the GST-registered address', () => {
  const html = win.iacInvoiceHtml(order());
  const soldBy = html.slice(html.indexOf('Sold By'), html.indexOf('Ship To</h4>'));
  assert.match(soldBy, /2379, Third Floor, Kucha Meer Hashim/);
  assert.match(soldBy, /Turkman Gate, Near Masjid/);
  assert.match(soldBy, /New Delhi, Delhi – 110006/);
  assert.doesNotMatch(html, /Ansari Road|2969|Mai Dass|9625836117/);
});

test('invoice: discount, delivery and part payment add up to the total', () => {
  const two = [{ title: 'A', price: 300, qty: 2 }, { title: 'B', price: 400 }];
  assert.deepEqual(sums(), [489, 0, 0, 489]);
  assert.deepEqual(sums({ cart_items: two, amount_paise: 75100 }), [1000, 249, 0, 751]);          // no coupon on record
  assert.deepEqual(sums({ amount_paise: 51900 }), [489, 0, 30, 519]);
  const c = { code: 'X10', discount: 100 };
  assert.deepEqual(sums({ cart_items: two.map((i) => ({ ...i, _coupon: c })), amount_paise: 94000 }), [1000, 100, 40, 940]);
  assert.deepEqual(sums({ cart_items: two.map((i) => ({ ...i, _coupon: c })), amount_paise: 100000 }), [1000, 0, 0, 1000]);
  const part = { mode: 'partial_cod', deposit: 54, balance: 485, full_total: 539 };
  assert.deepEqual(sums({ cart_items: [{ title: 'A', price: 499, qty: 1, _payment: part }], amount_paise: 5400 }), [499, 0, 40, 539]);
  const split = [{ title: 'A', price: 300, qty: 1, _split: { children: ['IC-TEST-S2'], original_cart: two } }];
  assert.deepEqual(sums({ cart_items: split, amount_paise: 100000 }), [1000, 0, 0, 1000]);
  assert.match(win.iacInvoiceHtml(order({ cart_items: two, amount_paise: 75150 })), /Discount<\/span><span>−₹248\.50/);
  assert.doesNotMatch(win.iacInvoiceHtml(order()), /Discount/);
});

test('invoice: payment wording, escaping and the print window', () => {
  const pay = (o) => win.iacInvoiceHtml(order(o)).match(/Payment<\/span>([^<]*)/)[1];
  assert.equal(pay(), 'Paid');
  assert.equal(pay({ status: 'shipped' }), 'Prepaid (Online)');
  assert.equal(pay({ status: 'shipped', razorpay_payment_id: null }), 'Cash on Delivery');
  assert.equal(pay({ source: 'replacement', amount_paise: 0 }), 'Free Replacement (No Charge)');
  assert.equal(pay({ source: 'clone', amount_paise: 0, razorpay_payment_id: null }), 'Prepaid (No Charge on This Parcel)');
  assert.doesNotMatch(win.iacInvoiceHtml(order({ source: 'clone', amount_paise: 0, razorpay_payment_id: null })), /COD/);
  assert.doesNotMatch(win.iacInvoiceHtml(order({ customer_name: '<img src=x>' })), /<img/);
  assert.doesNotMatch(win.iacInvoiceHtml(order()), /window\.onload/);
  assert.match(win.iacInvoiceHtml(order(), { print: true }), /window\.onload = function \(\) \{ window\.print\(\); \};<\/script>/);
});

test('My Orders: only after delivery, and the page opens inside the click', async () => {
  const src = read('js/auth.js');
  const start = src.indexOf('window.iacDownloadInvoice = function');
  const code = src.slice(start, src.indexOf('// ── Cancel order block', start));
  const log = []; let tag = null;
  const w = { open: () => { log.push('open'); return { document: { write: (h) => log.push(h.slice(0, 15)), close() {} }, close: () => log.push('closed') }; } };
  const doc = { createElement: () => (tag = { remove() {} }), head: { appendChild: () => log.push('script') } };
  // eslint-disable-next-line no-new-func
  new Function('window', 'alert', 'document', code)(w, (m) => log.push(m), doc);
  w.iacDownloadInvoice(order({ status: 'shipped' }));
  assert.match(log.pop(), /once your order is delivered/);
  w.iacDownloadInvoice(JSON.stringify(order()));
  assert.deepEqual([log, tag.src], [['open', 'script'], '/js/invoice.js']);
  tag.onerror(); assert.deepEqual(log.slice(2, 3), ['closed']);
  w.iacInvoiceHtml = win.iacInvoiceHtml; tag.onload(); assert.equal(log.pop(), '<!DOCTYPE html>');
});

test('admin: the invoice button, and when there is no invoice to give', () => {
  const page = read('admin/index.html');
  const cut = (name) => { const a = page.indexOf('function ' + name + '('); return page.slice(a, page.indexOf('\n}', a) + 2); };
  // eslint-disable-next-line no-new-func
  const block = new Function(['isPartialOrder', 'isFreeCopy', 'orderPayKind', 'invoiceBlock'].map(cut).join('\n') + '\nreturn invoiceBlock;')();
  for (const status of ['delivered', 'shipped', 'paid', 'out_for_delivery']) assert.equal(block(order({ status })), '', status);
  assert.equal(block(order({ status: 'cod_pending', razorpay_payment_id: null })), '');
  assert.equal(block(order({ status: 'refunded' })), '');
  assert.match(block(order({ status: 'refunded', tracking_id: null })), /before it was sent/);
  assert.match(block(order({ status: 'cancelled' })), /cancelled/);
  assert.match(block(order({ status: 'pending_phonepe', razorpay_payment_id: null })), /not finished/);
  assert.match(block(order({ source: 'replacement', amount_paise: 0, cart_items: [{ title: 'A', price: 1, _replacement: { original_order_id: 'IC-OLD' } }] })), /original order, IC-OLD/);
  assert.match(page, /<script src="\/js\/invoice\.js/);
  assert.match(read('admin/order-panel.js'), /Download invoice/);
});

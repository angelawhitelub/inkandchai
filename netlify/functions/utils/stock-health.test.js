'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const SH = require('./stock-health');
const { buildRestockPdf, restockCsv } = require('./restock-pdf');
const job = require('../restock-alert-scheduled');

const DAY = 86400000;
const NOW = Date.parse('2026-12-09T05:00:00Z');
const ago = (d) => new Date(NOW - d * DAY).toISOString();
let n = 0;
const line = (slug, extra = {}) => ({ title: `Book ${slug}`, slug, qty: 1, ...extra });
const order = (o = {}) => ({ razorpay_order_id: `order_${++n}`, status: 'delivered', created_at: ago(30), cart_items: [line('a')], ...o });
const delivered = (slug, d = 30, extra = {}) => order({ created_at: ago(d), delivered_at: ago(d - 4), shipment_moved_at: ago(d - 1), cart_items: [line(slug)], ...extra });

test('missing reports: _missing stamp, missing-book replacement, missing-item ticket', () => {
  const stamped = delivered('a', 30, { cart_items: [line('a', { _missing: true }), line('b')] });
  const orig = delivered('a', 20);
  const repl = order({ status: 'delivered', source: 'replacement', cart_items: [line('a', { _replacement: { reason: 'missing_item', original_order_id: orig.razorpay_order_id } })] });
  const ticketed = delivered('a', 15);
  const books = SH.bookStats({ orders: [stamped, orig, repl, ticketed], tickets: [{ category: 'missing_item', order_id: ticketed.razorpay_order_id, message: 'not there' }], now: NOW });
  const a = books.get('a');
  assert.equal(a.delivered, 3);
  assert.equal(a.missing, 3);
  assert.equal(books.get('b').missing, 0);
});

test('a replacement for a book already stamped missing on the original is not counted twice', () => {
  const orig = delivered('a', 20, { cart_items: [line('a', { _missing: true })] });
  const repl = order({ source: 'replacement', cart_items: [line('a', { _replacement: { reason: 'missing_item', original_order_id: orig.razorpay_order_id } })] });
  assert.equal(SH.bookStats({ orders: [orig, repl], now: NOW }).get('a').missing, 1);
});

test('a ticket on a two-book order counts only the book it names', () => {
  const o = delivered('x', 10, { cart_items: [{ title: 'Midnight Library Novel', slug: 'ml', qty: 1 }, { title: 'Atomic Habits', slug: 'ah', qty: 1 }] });
  const books = SH.bookStats({ orders: [o], tickets: [{ category: 'missing_item', order_id: o.razorpay_order_id, message: 'Atomic Habits was not in the parcel' }], now: NOW });
  assert.equal(books.get('ah').missing, 1);
  assert.equal(books.get('ml').missing, 0);
});

test('never-placed and payment-failed orders are ignored', () => {
  const books = SH.bookStats({ orders: [
    order({ status: 'payment_failed' }),
    order({ status: 'cancelled', cancellation_reason: 'Payment failed' }),
  ], now: NOW });
  assert.equal(books.size, 0);
});

test('out-of-stock and unpicked cancels count; a customer cancel does not', () => {
  const books = SH.bookStats({ orders: [
    order({ status: 'cancelled', created_at: ago(10), cancellation_reason: 'No inventory / out of stock' }),
    order({ status: 'cancelled', created_at: ago(10), cancellation_source: 'auto_cancel_unpicked_10d' }),
    order({ status: 'cancelled', created_at: ago(10), cancellation_reason: 'Customer changed mind' }),
  ], now: NOW });
  assert.equal(books.get('a').oos_cancel, 2);
  assert.equal(books.get('a').recent_oos, 2);
});

test('waiting: open recent orders not picked up, copies, AWB, oldest; stale rows ignored', () => {
  const books = SH.bookStats({ orders: [
    order({ status: 'paid', created_at: ago(5), cart_items: [line('w', { qty: 2 })] }),
    order({ status: 'shipped', created_at: ago(1), tracking_id: 'AWB1', last_courier_status: 'Pending Pickup', cart_items: [line('w')] }),
    order({ status: 'shipped', created_at: ago(4), tracking_id: 'AWB2', last_courier_status: 'In Transit', cart_items: [line('w')] }),
    order({ status: 'paid', created_at: ago(90), cart_items: [line('w')] }),
  ], now: NOW });
  const w = books.get('w');
  assert.equal(w.waiting_orders, 2);
  assert.equal(w.waiting_copies, 3);
  assert.equal(w.waiting_booked, 1);
  assert.equal(w.waiting_oldest_days, 5);
  assert.equal(w.stuck, 1);
  assert.equal(w.recent_picked, 1);
});

test('a bare-title line borrows the slug the same title has elsewhere', () => {
  const books = SH.bookStats({ orders: [delivered('peer-e-kamil', 20, { cart_items: [{ title: 'Peer e Kamil', slug: 'peer-e-kamil' }] }), order({ status: 'paid', created_at: ago(3), cart_items: [{ title: 'Peer-e-Kamil' }] })], now: NOW });
  assert.equal(books.size, 1);
  assert.equal(books.get('peer-e-kamil').waiting_orders, 1);
});

test('classify: missing-book reports and the pickup cycle decide', () => {
  const base = { delivered: 40, missing: 0, missing_rate: 0, stuck: 0, recent_oos: 0, pickup_rate: 98, pickup_samples: 20, pickup_median_days: 2 };
  assert.equal(SH.classify(base), 'regular');
  assert.equal(SH.classify({ ...base, missing: 3, missing_rate: 7.5 }), 'short');
  assert.equal(SH.classify({ ...base, stuck: 9, pickup_rate: 40 }), 'short');
  assert.equal(SH.classify({ ...base, pickup_median_days: 6 }), 'short');
  assert.equal(SH.classify({ ...base, pickup_median_days: 4 }), 'mixed');
  assert.equal(SH.classify({ ...base, delivered: 1, pickup_rate: null, pickup_samples: 0, pickup_median_days: null }), 'new');
});

test('restockList: waited minDays+ or often short, most copies first', () => {
  const books = new Map([
    ['a', { title: 'A', slug: 'a', waiting_copies: 3, waiting_orders: 3, waiting_booked: 1, waiting_oldest_days: 1, class: 'regular', missing: 0, oos_cancel: 0, part_refund: 0 }],
    ['b', { title: 'B', slug: 'b', waiting_copies: 2, waiting_orders: 2, waiting_booked: 0, waiting_oldest_days: 1, class: 'short', missing: 0, oos_cancel: 0, part_refund: 0 }],
    ['c', { title: 'C', slug: 'c', waiting_copies: 9, waiting_orders: 9, waiting_booked: 9, waiting_oldest_days: 4, class: 'mixed', missing: 0, oos_cancel: 0, part_refund: 0 }],
    ['d', { title: 'D', slug: 'd', waiting_copies: 0, waiting_orders: 0, waiting_booked: 0, waiting_oldest_days: 0, class: 'short', missing: 0, oos_cancel: 0, part_refund: 0 }],
  ]);
  assert.deepEqual(SH.restockList(books, { minDays: 2 }).map((r) => r.title), ['C', 'B']);
});

test('restock PDF and CSV build, with non-Latin titles folded', async () => {
  const rows = [{ title: 'पीर-ए-कामिल Peer e Kamil', slug: 'pk', copies: 5, orders: 4, booked: 1, oldest_days: 8, class: 'short', missing_rate: 6.1, pickup_rate: 50, pickup_median_days: 5.5, delivered: 30, stuck: 3, source: 'Publisher' }];
  const pdf = await buildRestockPdf(rows, { minDays: 2, generatedAt: new Date(NOW) });
  assert.ok(pdf.bytes.length > 1000);
  assert.equal(pdf.copies, 5);
  assert.equal(pdf.oldestDays, 8);
  const csv = restockCsv(rows);
  assert.match(csv, /Often out of stock/);
  assert.match(csv, /https:\/\/inkandchai\.in\/product\/pk/);
  assert.ok((await buildRestockPdf([], {})).bytes.length > 500);
});

test('the job keeps only what stock-health reads of a cart line', () => {
  const s = job._test.slimItem({ title: 'T', slug: 's', qty: 2, img: 'x'.repeat(500), price: 1, _missing: true, _replacement: { reason: 'missing_item', original_order_id: 'o1', note: 'n' } });
  assert.deepEqual(s, { title: 'T', slug: 's', qty: 2, _missing: true, _replacement: { reason: 'missing_item', original_order_id: 'o1' } });
});

test('the job refuses anonymous HTTP', async () => {
  const r = await job.handler({ httpMethod: 'POST', headers: {}, body: '{"dry_run":true}' });
  assert.ok([401, 403, 503].includes(r.statusCode));
  assert.doesNotMatch(r.body, /books/);
});

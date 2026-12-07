const test = require('node:test');
const assert = require('node:assert');
const { PDFDocument } = require('pdf-lib');
const { buildOrderSummaryPdf, prepare, aggregateProducts, sortOrders, ageDays } = require('./order-summary-pdf');
const { _test } = require('../admin-pickup-report-pdf');

const NOW = new Date('2026-12-07T06:00:00Z');

test('order summary: late (>3 days) first oldest first, then most copies', () => {
  const orders = prepare([
    { order_id: 'A', order_date: '2026-12-06', items: [{ name: 'One', qty: 1 }] },
    { order_id: 'B', order_date: '2026-12-06', items: [{ name: 'One', qty: 3 }] },
    { order_id: 'C', order_date: '2026-11-30', items: [{ name: 'Two', qty: 1 }] },
    { order_id: 'D', order_date: '2026-11-20', items: [{ name: 'Two', qty: 1 }] },
  ], NOW);
  assert.deepStrictEqual(sortOrders(orders).map((o) => o.order_id), ['D', 'C', 'B', 'A']);
  assert.strictEqual(ageDays('2026-12-03', NOW), 4);
  assert.strictEqual(orders.find((o) => o.order_id === 'A').late, false);
});

test('product totals: alone vs with others, most copies first', () => {
  const orders = prepare([
    { order_id: 'A', items: [{ name: 'One', qty: 2 }] },
    { order_id: 'B', items: [{ name: 'One', qty: 1 }, { name: 'Two', qty: 1 }] },
  ], NOW);
  const t = aggregateProducts(orders);
  assert.strictEqual(t[0][0], 'One');
  assert.deepStrictEqual({ ...t[0][1] }, { sku: '', qty: 3, order_count: 2, alone: 1, with_others: 1 });
});

test('builds a PDF with totals then orders on a new page', async () => {
  const orders = Array.from({ length: 120 }, (_, i) => ({
    order_id: `IC-CW-20261206-${String(i).padStart(5, '0')}`, order_date: i % 5 ? '2026-12-06' : '2026-11-28',
    payment_mode: i % 2 ? 'COD' : 'Prepaid', panel: i % 3 ? 'XpressBees' : 'NimbusPost', awb: `AWB${i}`,
    items: [{ name: `Book ${i % 7} with a rather long title that has to wrap inside its column`, qty: 1 + (i % 3) }, ...(i % 4 ? [] : [{ name: 'पीर-ए-कामिल', slug: 'peer-e-kamil-hindi', qty: 1 }])],
  }));
  const { bytes, summary } = await buildOrderSummaryPdf({ orders, title: 'Pickup Pending Report', now: NOW });
  const doc = await PDFDocument.load(bytes);
  assert.ok(doc.getPageCount() >= 3);
  assert.strictEqual(summary.orders, 120);
  assert.strictEqual(summary.late, 24);
});

test('join: panel suffix finds our order, books from our record, an order in both panels listed once', () => {
  const mine = new Map([['IC-CW-1', { razorpay_order_id: 'IC-CW-1', created_at: '2026-12-05T20:00:00Z', status: 'paid', razorpay_payment_id: 'pay_x', cart_items: [{ title: 'Ours', qty: 2 }] }]]);
  const { orders, both, unmatched } = _test.joinRows([
    { panel: 'XpressBees', courier: 'XpressBees', number: 'IC-CW-1-R1', awb: 'X1', items: [] },
    { panel: 'NimbusPost', courier: 'DTDC', number: 'IC-CW-1', awb: 'N1', items: [] },
    { panel: 'NimbusPost', courier: 'Delhivery', number: '407-123', awb: 'N2', panel_date: '2026-12-06', panel_pay: 'Prepaid', items: [{ name: 'Amazon book', qty: 1 }] },
  ], mine);
  assert.strictEqual(orders.length, 2);
  assert.strictEqual(orders[0].order_id, 'IC-CW-1');
  assert.strictEqual(orders[0].order_date, '2026-12-06');
  assert.deepStrictEqual(orders[0].items.map((i) => [i.name, i.qty]), [['Ours', 2]]);
  assert.strictEqual(both.length, 1);
  assert.strictEqual(unmatched, 1);
  assert.strictEqual(orders[1].items[0].name, 'Amazon book');
});

test('panel dates and payment', () => {
  assert.strictEqual(_test.panelDay('06-12-2026 21:06'), '2026-12-06');
  assert.strictEqual(_test.panelDay('2026-12-06 21:06:00'), '2026-12-06');
  assert.strictEqual(_test.panelDay(1765040000), '2025-12-06');
  assert.strictEqual(_test.payFromPanel('cod'), 'COD');
  assert.strictEqual(_test.payFromPanel('PREPAID'), 'Prepaid');
});

test('handler: one panel failing still builds, and says so', async () => {
  const db = { from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) };
  const xbLabels = {
    lib: { makeCaller: () => null },
    _test: { readyShipments: async () => [{ order_id: '407-1', awb_number: 'X1', order_payment_type: 'COD', products: [{ name: 'B', qty: 1 }] }] },
  };
  const npCall = async () => ({ httpStatus: 500, data: null, raw: 'down' });
  const res = await _test.handle({ httpMethod: 'GET', queryStringParameters: {} }, { skipAuth: true, db, xbLabels, npCall, now: () => NOW });
  const body = JSON.parse(res.body);
  assert.strictEqual(res.statusCode, 200);
  assert.ok(body.pdf);
  assert.strictEqual(body.summary.xpressbees, 1);
  assert.match(body.summary.errors[0], /^NimbusPost/);
});

test('XpressBees string products are read', () => {
  assert.deepStrictEqual(_test.panelItems({ products: 'Ikigai', product_qty: '2', products_sku: 'IKI' }), [{ name: 'Ikigai', sku: 'IKI', qty: 2 }]);
});

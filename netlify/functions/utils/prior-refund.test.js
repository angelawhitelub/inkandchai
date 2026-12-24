'use strict';
// Owner, 28 Nov 2026: refund some books of an order still to ship; the rest ship,
// and no automatic refund pays the same money again.
const test = require('node:test');
const assert = require('node:assert/strict');
const pr = require('./prior-refund');
const { quoteUnpickedCancel } = require('./unpicked-cancel');
const { quoteLateCancel } = require('./prepaid-late-cancel');
const { refundOnCancel } = require('./not-picked-up');

const DAY = 864e5;
const order = (over = {}) => ({
  id: 'o1', razorpay_order_id: 'IC-20261118-DDDDD', status: 'shipped', amount_paise: 89800,
  razorpay_payment_id: 'pay_abc', created_at: new Date(Date.now() - 9 * DAY).toISOString(),
  tracking_id: '1434000000003', cart_items: [], ...over,
});
const partRefunded = (over = {}) => order({ refund_id: 'rfnd_1', refund_state: 'PROCESSED', refund_items: [{ title: 'Book B', qty: 1, amount: 299 }], ...over });

test('a part refund keeps the status of an order still shipping, not of a delivered one', () => {
  for (const s of ['paid', 'shipped', 'partial_cod_pending', 'out_for_delivery']) assert.equal(pr.keepStatusOnPartial({ status: s }), true, s);
  for (const s of ['delivered', 'cancelled', 'rto', 'refunded']) assert.equal(pr.keepStatusOnPartial({ status: s }), false, s);
});

test('a failed refund is not a prior refund', () => {
  assert.equal(pr.hasPriorRefund(partRefunded()), true);
  assert.equal(pr.hasPriorRefund(partRefunded({ refund_state: 'FAILED' })), false);
  assert.equal(pr.hasPriorRefund(order()), false);
  assert.equal(pr.priorRefundRs(partRefunded()), 299);
});

test('part-refunded: no customer self-cancel with a "full refund"', () => {
  assert.equal(quoteUnpickedCancel(order()).eligible, true);
  assert.equal(quoteUnpickedCancel(partRefunded()).reason, 'prior_refund');
  assert.equal(quoteLateCancel(partRefunded()).reason, 'prior_refund');
});

test('Not Picked Up says the rest of the refund is by hand', () => {
  const f = refundOnCancel(partRefunded());
  assert.equal(f.via, 'manual');
  assert.equal(f.amount_rs, 599);
  assert.match(f.message, /part refunded already \(₹299\)/);
  assert.equal(refundOnCancel(order()).via, 'gateway');
});

// ── 25 Dec 2026: the order stays paid, and a refunded book is not sent ──────
const cart = () => [
  { title: 'Itihasa: A "Hindu"  History', qty: 1, price: 299, _payment: { mode: 'full' } },
  { title: '12 Laws of Life', qty: 1, price: 154 },
  { title: 'The Art of Being Alone', qty: 2, price: 58 },
];
const npv = (over = {}) => order({
  status: 'paid', tracking_id: null, amount_paise: 56900, cart_items: cart(),
  refund_id: 'REFUND-X-A0', refund_state: 'COMPLETED', refund_items: [{ title: '12 Laws of Life', qty: 1, amount: 154 }], ...over,
});
const titles = (list) => list.map((i) => `${i.title} x${i.qty}`);

test('booksToShip leaves out the refunded book and nothing else', () => {
  assert.deepEqual(titles(pr.booksToShip(npv())), ['Itihasa: A "Hindu"  History x1', 'The Art of Being Alone x2']);
  // one of two copies
  assert.deepEqual(titles(pr.booksToShip(npv({ refund_items: [{ title: 'The Art of Being Alone', qty: 1, amount: 58 }] }))).at(-1), 'The Art of Being Alone x1');
  // a cart kept as text, a title the refund window cleaned, and the money notes move on
  const first = pr.booksToShip(npv({ cart_items: JSON.stringify(cart()), refund_items: [{ title: 'Itihasa: A Hindu History', qty: 1, amount: 299 }] }));
  assert.deepEqual(titles(first), ['12 Laws of Life x1', 'The Art of Being Alone x2']);
  assert.deepEqual(first[0]._payment, { mode: 'full' });
});

test('booksToShip keeps every book when no book was refunded', () => {
  for (const o of [npv({ refund_state: 'FAILED' }), npv({ refund_id: null }), npv({ refund_items: null }),
    npv({ refund_items: [{ title: 'Part refund', qty: 1, amount: 50 }, { title: 'Shipping / other charges', qty: 1, amount: 40 }] })]) {
    assert.equal(pr.booksToShip(o).length, 3);
  }
  assert.deepEqual(pr.booksToShip({}), []);
});

test('an order with nothing left to send does not stay open', () => {
  const o = npv({ refund_id: null, refund_state: null, refund_items: null });
  const lines = (items, paise) => pr.refundLines(o, items, paise, 'R1');
  assert.equal(pr.closedByRefund(o, lines([{ title: '12 Laws of Life', qty: 1, amount: 154 }], 15400)), '');
  assert.equal(pr.closedByRefund(o, lines([], 5000)), '');
  const all = cart().map((i) => ({ title: i.title, qty: i.qty, amount: 100 }));
  assert.equal(pr.closedByRefund(o, lines(all, 30000)), 'partially_refunded');
  // the rest of the money in a second refund
  assert.equal(pr.closedByRefund(npv(), pr.refundLines(npv(), [], 41500, 'R2')), 'refunded');
});

test('a smaller typed amount is recorded as what really went back', () => {
  const l = pr.refundLines(order({ refund_id: null }), [{ title: 'A', qty: 1, amount: 300 }, { title: 'B', qty: 1, amount: 200 }], 25000, 'R1');
  assert.deepEqual(l.map((i) => i.amount), [150, 100]);
  assert.equal(l[0].ref, 'R1');
});

test('a second refund cannot be more than what is left', () => {
  assert.match(pr.overRefund(npv(), 56900), /₹154 of this order was already refunded, so at most ₹415 is left/);
  assert.equal(pr.overRefund(npv(), 41500), '');
  assert.equal(pr.overRefund(order(), 89800), '');
});

test('a failed part refund never touches the order status and keeps an earlier refund', () => {
  const fresh = pr.failedPartRefund(npv({ refund_id: null, refund_state: null, refund_items: null }), 'R1', 'no balance');
  assert.equal(fresh.refund_state, 'FAILED');
  assert.ok(!('status' in fresh));
  // second one refused at once: the row still names the first
  assert.deepEqual(Object.keys(pr.failedPartRefund(npv(), 'R2', 'x')).sort(), ['refund_last_error', 'refund_updated_at']);
  // second one failed later: its lines go, the first one stays
  const later = npv({ refund_id: 'R2', refund_state: 'PENDING', refund_items: pr.refundLines(npv(), [{ title: 'The Art of Being Alone', qty: 2, amount: 116 }], 11600, 'R2') });
  const back = pr.failedPartRefund(later, 'R2', 'x');
  assert.equal(back.refund_id, 'REFUND-X-A0');
  assert.equal(back.refund_state, 'COMPLETED');
  assert.deepEqual(back.refund_items.map((i) => i.title), ['12 Laws of Life']);
});

test('customers and the GST report still see a part refund on an order that ships on', () => {
  assert.equal(pr.isPartRefunded(npv()), true);
  assert.equal(pr.isPartRefunded(npv({ status: 'delivered' })), true);
  assert.equal(pr.isPartRefunded({ status: 'partially_refunded' }), true);
  for (const o of [npv({ refund_state: 'PENDING' }), npv({ status: 'cancelled' }), npv({ status: 'refunded' }), order()]) assert.equal(pr.isPartRefunded(o), false);
});

test('NimbusPost and the Not Picked Up list get only the books still to send', async () => {
  const o = npv({ customer_name: 'Test Person', customer_phone: '9000000001', customer_address: 'House 1, Test Street, New Delhi, Delhi 110001', customer_email: '' });
  const p = await require('./nimbuspost-import').buildPayload(o);
  assert.equal(p.products.length, 2);
  assert.ok(!p.products.some((x) => /12 Laws/.test(x.name)));
  assert.equal(p.payment_method, 'prepaid');
  const npu = require('./not-picked-up');
  assert.deepEqual(npu.itemsOf(o).map((i) => i.title), ['Itihasa: A "Hindu" History', 'The Art of Being Alone']);
  assert.ok(!/12 Laws/.test(npu.booksOf(o)));
});

test('the admin page uses the same rule as the server', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../public/admin/index.html'), 'utf8');
  const cut = (name) => { const at = html.indexOf(`function ${name}(`); return html.slice(at, html.indexOf('\n}\n', at) + 3); };
  const page = new Function(`${html.match(/function itemQty\(i\).*\n/)[0]}${cut('itemsWithRefunds')}${cut('itemsToShip')}return { itemsWithRefunds, itemsToShip };`)();
  for (const o of [npv(), npv({ refund_state: 'FAILED' }), npv({ refund_items: [{ title: 'The Art of Being Alone', qty: 1, amount: 58 }] }), npv({ refund_items: [{ title: 'Itihasa: A Hindu History', qty: 1, amount: 299 }] })]) {
    assert.deepEqual(titles(page.itemsToShip(o)), titles(pr.booksToShip(o)));
  }
  assert.equal(page.itemsWithRefunds(npv())[1]._back, 1);
});

test('XpressBees: the refunded book is not on the label, the money is unchanged', async () => {
  const keys = { XPRESSBEES_PICKUP_NAME: 'T', XPRESSBEES_PICKUP_ADDRESS: 'T', XPRESSBEES_PICKUP_CITY: 'Delhi', XPRESSBEES_PICKUP_STATE: 'Delhi', XPRESSBEES_PICKUP_PINCODE: '110006', XPRESSBEES_PICKUP_PHONE: '9000000002', XPRESSBEES_WAREHOUSE_NAME: 'T' };
  const old = {}; for (const k of Object.keys(keys)) { old[k] = process.env[k]; process.env[k] = keys[k]; }
  try {
    const { buildOrder } = require('../xpressbees-ship');
    const o = npv({ customer_name: 'Test Person', customer_phone: '9000000001', customer_address: 'House 1, Test Street, New Delhi, Delhi 110001' });
    const { payload } = await buildOrder(o);
    assert.equal(payload.order_items.length, 2);
    assert.ok(!payload.order_items.some((i) => /12 Laws/.test(i.name)));
    assert.equal(payload.collectable_amount, 0);
  } finally { for (const k of Object.keys(old)) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
});

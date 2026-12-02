const test = require('node:test');
const assert = require('node:assert/strict');
const { _handle } = require('../admin-refund-notice');

const order = (over = {}) => ({ id: 7, razorpay_order_id: 'IC-CW-1', status: 'refunded', amount_paise: 33900, razorpay_payment_id: 'pay_X', customer_email: 'a@b.c', customer_phone: '9999912345', refund_notified_at: null, ...over });
const fakeDb = (row) => {
  const updates = [];
  const q = { select: () => q, eq: () => q, limit: async () => ({ data: row ? [row] : [], error: null }), update: (u) => { updates.push(u); return { eq: () => Promise.resolve({}) }; } };
  return { db: { from: () => q }, updates };
};
const ev = (body) => ({ httpMethod: 'POST', body: JSON.stringify({ order_id: 'IC-CW-1', ...body }) });
const base = (row, extra = {}) => { const f = fakeDb(row); return { f, deps: { db: f.db, requireAdmin: () => null, ...extra } }; };

test('dry run by default: amount + reference come from Razorpay, nothing sent', async () => {
  let sent = 0;
  const { deps } = base(order(), { razorpayRefunds: async () => ({ amountPaise: 33900, refundId: 'rfnd_1', statuses: ['processed'], count: 1 }), send: async () => { sent += 1; return { sent: true }; } });
  const r = await _handle(ev({}), deps);
  const b = JSON.parse(r.body);
  assert.equal(r.statusCode, 200); assert.equal(b.dry_run, true);
  assert.equal(b.would_send.amount, 339); assert.equal(b.would_send.reference, 'rfnd_1'); assert.equal(b.would_send.partial, false);
  assert.equal(sent, 0);
});

test('send: passes Razorpay amount + reference, fills the order refund record', async () => {
  let args;
  const { f, deps } = base(order(), { razorpayRefunds: async () => ({ amountPaise: 33900, refundId: 'rfnd_1', statuses: ['processed'], count: 1 }), send: async (...a) => { args = a; return { sent: true }; } });
  const r = await _handle(ev({ dry_run: false, amount: 1 }), deps);
  assert.equal(r.statusCode, 200);
  assert.equal(args[1], 33900, 'typed amount ignored for Razorpay');
  assert.equal(args[2].refundRef, 'rfnd_1');
  assert.deepEqual(f.updates[0], { refund_amount_paise: 33900, refund_id: 'rfnd_1' });
});

test('refuses: not refunded, already told, no refund on Razorpay, more than paid', async () => {
  const rz = (amountPaise, count = 1) => async () => ({ amountPaise, refundId: 'r', statuses: [], count });
  for (const [row, extra, code] of [
    [order({ status: 'cancelled' }), {}, 409],
    [order({ refund_notified_at: '2026-12-01' }), {}, 409],
    [order(), { razorpayRefunds: rz(0, 0) }, 409],
    [order(), { razorpayRefunds: rz(50000) }, 409],
  ]) {
    let sent = 0;
    const { deps } = base(row, { send: async () => { sent += 1; return { sent: true }; }, ...extra });
    const r = await _handle(ev({ dry_run: false }), deps);
    assert.equal(r.statusCode, code); assert.equal(sent, 0);
  }
});

test('non-Razorpay payment needs a typed amount', async () => {
  const { deps } = base(order({ razorpay_payment_id: 'OM123' }));
  const r = await _handle(ev({}), deps);
  assert.equal(r.statusCode, 400); assert.equal(JSON.parse(r.body).need_amount, true);
  const r2 = await _handle(ev({ amount: 300 }), deps);
  assert.equal(JSON.parse(r2.body).would_send.amount, 300);
  assert.equal(JSON.parse(r2.body).would_send.partial, true);
});

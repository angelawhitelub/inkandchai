const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const bindings = require('../../../worker/shims/runtime-bindings');
const L = require('./refund-log');
const { signAdminToken } = require('./admin-auth');

process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-key-for-refund-log';

async function withLog(fn) {
  const { RefundLog } = await import('../../../worker/refund-log.js');
  const db = new DatabaseSync(':memory:');
  const sql = { exec: (q, ...a) => { const s = db.prepare(q); const rows = /^\s*SELECT/i.test(q) ? s.all(...a) : (s.run(...a), []); return { toArray: () => rows }; } };
  const obj = new RefundLog({ storage: { sql } });
  bindings.bindEnv({ REFUND_LOG: { idFromName: (n) => n, get: () => ({ fetch: (u, i) => obj.fetch(new Request(u, i)) }) } });
  try { return await fn(); } finally { bindings.bindEnv(null); }
}
const NO = 'IC-20261228-AAAAA'; const ID = '11111111-1111-4111-8111-111111111111';
const post = (b) => ({ method: 'POST', body: JSON.stringify(b) });
const patch = (b) => ({ method: 'PATCH', body: JSON.stringify(b) });
const ROW = `https://x.supabase.co/rest/v1/orders?id=eq.${ID}`;
const as = (token) => ({ headers: { 'x-admin-token': token } });
const events = () => L.forOrder({ id: ID, razorpay_order_id: NO });
const res = (b, status = 200) => new Response(b === null ? null : JSON.stringify(b), { status });
const phonepe = (id = `REFUND-${NO}-A0`) => ['https://api.phonepe.com/apis/pg/payments/v2/refund', post({ merchantRefundId: id, originalMerchantOrderId: NO, amount: 47900 })];
async function send(input, init, answer) { const act = L.describe(input, init); assert.ok(act, 'not recognised'); await L.record(act, answer); }

test('recognises a refund at each payment company, and nothing else', () => {
  assert.deepEqual(L.describe(...phonepe()), { kind: 'refund', gateway: 'PhonePe', refund_id: `REFUND-${NO}-A0`, amount: 47900, order_no: NO });
  const rz = L.describe('https://api.razorpay.com/v1/payments/pay_abc/refund', post({ amount: 1000, notes: { order_id: NO } }));
  assert.equal(rz.gateway, 'Razorpay'); assert.equal(rz.payment_id, 'pay_abc'); assert.equal(rz.order_no, NO);
  const cf = L.describe(`https://api.cashfree.com/pg/orders/${NO}/refunds`, post({ refund_amount: 479.5, refund_id: `REFUND-${NO}-A1` }));
  assert.equal(cf.amount, 47950); assert.equal(cf.order_no, NO);
  assert.equal(L.describe('https://api.phonepe.com/apis/pg/checkout/v2/pay', post({ amount: 1 })), null);
  assert.equal(L.describe('https://api.phonepe.com/apis/pg/payments/v2/refund/X/status', { method: 'GET' }), null);
  assert.equal(L.describe('https://example.com/refund', post({})), null);
  assert.equal(L.describe('https://api.razorpay.com/v1/orders', post({ amount: 1 })), null);
});

test('recognises an order being cancelled, but not a failed payment', async () => {
  assert.deepEqual(L.describe(ROW, patch({ status: 'cancelled', cancellation_reason: 'x' })).ids, [ID]);
  assert.equal(L.describe(ROW, patch({ status: 'shipped', note: 'cancelled' })), null);
  assert.equal(L.describe(ROW, patch({ status: 'cancelled', cancellation_reason: 'payment_failed' })), null);
  assert.equal(L.describe('https://x.supabase.co/rest/v1/return_requests?id=eq.1', patch({ status: 'cancelled' })), null);
  await L.run({ fn: 'cashfree-webhook' }, async () => assert.equal(L.describe(ROW, patch({ status: 'cancelled' })), null));
});

test('who: customer, owner login, owner key, employee, timed job', async () => {
  const who = (fn, event, cron) => L.run({ fn, event, cron }, async () => L.current().by);
  const staff = signAdminToken({ sub: 'email:Staff@Example.com', role: 'support', ttlMs: 60000 });
  const owner = signAdminToken({ sub: 'admin', role: 'owner', ttlMs: 60000 });
  assert.equal(await who('phonepe-refund', as(staff)), 'staff@example.com');
  assert.equal(await who('phonepe-refund', as(owner)), 'owner');
  assert.equal(await who('phonepe-refund', { headers: { 'x-admin-key': process.env.ADMIN_SECRET } }), 'owner-key');
  assert.equal(await who('phonepe-refund', as(signAdminToken({ sub: 'system:rto', role: 'owner', ttlMs: 60000 }))), 'automatic');
  assert.equal(await who('phonepe-refund', { headers: {} }), 'automatic');
  assert.equal(await who('cancel-order', as(owner)), 'customer');          // an admin cookie on the same browser changes nothing
  assert.equal(await who('unpicked-auto-cancel-scheduled', as(owner)), 'automatic');
  assert.equal(await who('razorpay-refund', as(owner), true), 'automatic');
  assert.match(L.whoText('staff@example.com'), /^Employee: staff@example\.com$/);
});

test("a customer's cancel that goes through the admin code stays the customer's", async () => withLog(async () => {
  await L.run({ fn: 'cancel-unpicked-order', event: {} }, () => L.scope({ customer: true, how: 'Not picked up 9 days after ordering', reason: 'Too slow' }, () =>
    L.run({ fn: 'update-order-status', event: as(signAdminToken({ sub: 'system:x', role: 'owner', ttlMs: 60000 })) }, async () => {
      await send(ROW, patch({ status: 'cancelled' }), res([{ id: ID, razorpay_order_id: NO }]));
      await send(...phonepe(), res({ refundId: 'P1', state: 'PENDING', amount: 47900 }));
    })));
  const [c, r] = await events();
  assert.equal(c.kind, 'cancel'); assert.equal(r.kind, 'refund');
  for (const e of [c, r]) { assert.equal(e.by, 'customer'); assert.equal(e.via, 'cancel-unpicked-order'); assert.equal(e.how, 'Not picked up 9 days after ordering'); assert.equal(e.reason, 'Too slow'); }
  assert.equal(r.state, 'sent'); assert.equal(r.amount, 47900);
}));

test('a guarded update that matched nothing is not a cancel; no returned rows is', async () => withLog(async () => {
  await send(ROW, patch({ status: 'cancelled' }), res([]));
  await send(ROW, patch({ status: 'cancelled' }), res({ message: 'x' }, 400));
  assert.equal((await events()).length, 0);
  await send(ROW, patch({ status: 'cancelled' }), res(null, 204));
  assert.equal((await events()).length, 1);
}));

test('refused and unanswered refunds are kept as failed; the retry replaces them, a repeat does not count twice', async () => withLog(async () => {
  await send(...phonepe(), null);
  let [e] = await events();
  assert.equal(e.state, 'failed'); assert.match(e.error, /No answer/); assert.equal(e.ok, 0);
  await send(...phonepe(), res({ state: 'PENDING' }));
  await send(...phonepe(), res({ message: 'duplicate' }, 400));
  const all = await events();
  assert.equal(all.length, 1); assert.equal(all[0].ok, 1); assert.equal(all[0].state, 'sent');
  await send(...phonepe(`REFUND-${NO}-A1`), res({ message: 'Total refund amount is more than forward amount' }, 400));
  e = (await events()).pop();
  assert.equal(e.error, 'Total refund amount is more than forward amount');
}));

test('money returned by hand is noted with the person', async () => withLog(async () => {
  const staff = signAdminToken({ sub: 'email:a@example.com', role: 'support', ttlMs: 60000 });
  await L.run({ fn: 'admin-issue-store-credit', event: as(staff) }, () => L.note({ kind: 'refund', order: { id: ID, razorpay_order_id: NO }, amount: 5000, gateway: 'Store credit', refund_id: 'SCRATCH-1', how: 'Store credit given' }));
  const last = await L.lastRefund({ id: ID, razorpay_order_id: NO });
  assert.equal(last.who, 'Employee: a@example.com'); assert.equal(last.how, 'Store credit given');
}));

test('nothing breaks when the log is missing or broken', async () => {
  bindings.bindEnv(null);
  await send(...phonepe(), res({ state: 'PENDING' }));
  await L.note({ kind: 'refund', order: {} });
  bindings.bindEnv({ REFUND_LOG: { idFromName: () => 'x', get: () => ({ fetch: async () => { throw new Error('down'); } }) } });
  const err = console.error; console.error = () => {};
  try { await send(...phonepe(), res({ state: 'PENDING' })); assert.equal(await L.lastRefund({ id: ID }), null); }
  finally { console.error = err; bindings.bindEnv(null); }
  assert.equal(L.describe(null, null), null); assert.equal(L.describe('not a url', post({})), null);
});

test('older orders are explained only as far as the order itself goes', () => {
  const made = '2026-12-01T10:00:00Z';
  const old = (o) => L.explainOld({ created_at: made, status: 'refunded', ...o });
  const seven = old({ cancellation_source: 'admin', cancellation_requested_at: '2026-12-10T11:00:00Z', cancellation_request_note: 'Customer cancel: not picked up — 7+ days after ordering' });
  assert.equal(seven.by, 'customer'); assert.match(seven.how, /7\+ days, 9 days after ordering/);
  assert.equal(old({ cancellation_source: 'customer_late' }).by, 'customer');
  assert.deepEqual(old({ cancellation_source: 'admin', cancellation_reason: 'No inventory / out of stock' }), { by: '', how: 'Cancelled in the admin', reason: 'No inventory / out of stock' });
  assert.deepEqual(old({}), { by: '', how: '', reason: '' });
  assert.equal(old({ rto_back_at: made }).how, 'Parcel came back undelivered');
});

test('says what a refund button paid back', () => {
  assert.equal(L.paidBack({ full: true }), 'Full refund');
  assert.equal(L.paidBack({ full: false, items: [{ title: 'A' }], amountPaise: 100, totalPaise: 500 }), 'Part refund for A');
  assert.equal(L.paidBack({ full: false, amountPaise: 10000, totalPaise: 50000, rto: true }), 'Part refund, ₹100 of ₹500; the parcel came back undelivered');
});

test('the history screen: newer bank state wins, totals leave failed refunds out', async () => {
  const T = require('../admin-refund-log')._test;
  const order = { id: ID, razorpay_order_id: NO, customer_name: 'A', refund_id: `REFUND-${NO}-A0`, refund_state: 'COMPLETED', refund_utr: 'U1' };
  const ev = { at: 1, kind: 'refund', order_no: NO, amount: 47900, gateway: 'PhonePe', refund_id: `REFUND-${NO}-A0`, ok: 1, state: 'sent', by: 'owner', via: 'phonepe-refund' };
  const row = T.show(ev, order);
  assert.equal(row.state, 'done'); assert.equal(row.utr, 'U1'); assert.equal(row.amount, 479); assert.equal(row.via, 'Refund button in the admin');
  assert.equal(T.show({ ...ev, refund_id: 'other' }, order).state, 'sent');
  const t = T.totals([row, T.show({ ...ev, ok: 0 }, order), { kind: 'cancel', by: 'customer', who: 'Customer', reason: 'I ordered by mistake: sorry', amount: 0 }]);
  assert.deepEqual(t.people.find((p) => p.by === 'owner'), { by: 'owner', who: 'You (owner login)', refunds: 1, amount: 479, cancels: 0, failed: 1 });
  assert.deepEqual(t.reasons, [{ label: 'I ordered by mistake', count: 1 }]);
  assert.equal(T.isRefund({ status: 'cancelled', cancellation_reason: 'payment_failed', refund_state: 'FAILED' }), false);
});

test('the history is for the owner only', async () => {
  const { handler } = require('../admin-refund-log');
  const staff = signAdminToken({ sub: 'email:a@example.com', role: 'support', ttlMs: 60000 });
  assert.equal((await handler({ httpMethod: 'GET', headers: {} })).statusCode, 401);
  assert.equal((await handler({ httpMethod: 'GET', headers: { 'x-admin-token': staff } })).statusCode, 403);
});

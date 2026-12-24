'use strict';
// Owner, 25 Dec 2026: "fix part refunded orders so they stay paid and ship".
// The refund button kept the order 'paid', then PhonePe's callback made it
// partially_refunded, which no courier books (IC-CW-20261224-NPV6S).
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ID = 'IC-20261224-TEST1';
const REF = `REFUND-${ID}-A0`;
const base = (over = {}) => ({
  id: 'u1', razorpay_order_id: ID, status: 'paid', amount_paise: 56900, razorpay_payment_id: 'OM1',
  customer_name: 'Test', customer_email: 'test@example.com', customer_phone: '9000000001',
  cart_items: [{ title: 'Book A', qty: 1, price: 415 }, { title: 'Book B', qty: 1, price: 154 }], ...over,
});

/** The webhook with a one-row database and recorded messages. */
function load(row) {
  const log = { updates: [], emails: [], refundNotes: [], other: [] };
  const db = {
    from: () => {
      let patch = null;
      const q = {
        select: () => q, eq: () => q, is: () => q, in: () => q, order: () => q, limit: () => q,
        update: (p) => { patch = p; return q; },
        maybeSingle: async () => ({ data: { ...row }, error: null }),
        then: (ok, no) => { if (patch) { Object.assign(row, patch); log.updates.push(patch); } return Promise.resolve({ data: [{ ...row }], error: null }).then(ok, no); },
      };
      return q;
    },
  };
  const note = (name) => async (...a) => { log.other.push(name); return a.length ? { won: true, via: 'test' } : null; };
  const stubs = {
    '@supabase/supabase-js': { createClient: () => db },
    './utils/email': { sendEmail: async (m) => { log.emails.push(m); } },
    './utils/order-cover': { sendOrderConfirmed: note('order confirmed'), coverAndTitleHtml: () => '' },
    './utils/paid-notify-once': { claimPaidNotify: note('claim') },
    './utils/scratch-cards': { generateCardForOrder: note('scratch card') },
    './utils/order-cancelled-notification': { notifyOrderCancelled: note('cancelled') },
    './utils/refund-notifications': { sendRefundInitiated: async (o, paise, opts) => { log.refundNotes.push({ paise, items: opts.items }); } },
    './utils/return-auto-refund': { settleReturnRefundEvent: async () => null },
    './utils/nimbus-push-once': { pushToNimbusOnce: note('courier push') },
  };
  const file = path.join(__dirname, '../phonepe-webhook.js');
  const real = Module._load;
  Module._load = function (request, parent, ...rest) {
    if (parent && parent.filename === file && stubs[request]) return stubs[request];
    return real.call(this, request, parent, ...rest);
  };
  try { delete require.cache[file]; return { hook: require(file), log }; }
  finally { Module._load = real; }
}
const refund = (state, amount, id = REF) => ({ event: `pg.refund.${state.toLowerCase()}`, payload: { merchantRefundId: id, originalMerchantOrderId: ID, state, amount } });

test('a completed part refund leaves the order paid, and is not read as a new payment', async () => {
  const row = base({ refund_id: REF, refund_state: 'PENDING', refund_items: [{ title: 'Book B', qty: 1, amount: 154, ref: REF }] });
  const { hook, log } = load(row);
  const res = await hook.processEvent(refund('COMPLETED', 15400));
  assert.equal(res.statusCode, 200);
  assert.equal(row.status, 'paid');
  assert.equal(row.refund_state, 'COMPLETED');
  assert.ok(log.updates.every((u) => !('status' in u)));
  assert.deepEqual(log.other, []);                       // no confirmation, scratch card or courier push
  assert.equal(log.refundNotes.length, 1);
  assert.deepEqual(log.refundNotes[0].items.map((i) => i.title), ['Book B']);
});

test('the same for one already shipped, and while the refund is pending', async () => {
  for (const [status, state, want] of [['shipped', 'COMPLETED', 'COMPLETED'], ['paid', 'PENDING', 'PENDING'], ['partial_cod_pending', 'COMPLETED', 'COMPLETED']]) {
    const row = base({ status });
    const { hook, log } = load(row);
    await hook.processEvent(refund(state, 15400));
    assert.equal(row.status, status);
    assert.equal(row.refund_state, want);
    assert.deepEqual(log.other, []);
  }
});

test('a part refund that fails: the order ships on and the owner is told', async () => {
  const row = base({ refund_id: REF, refund_state: 'PENDING', refund_items: [{ title: 'Book B', qty: 1, amount: 154, ref: REF }] });
  const { hook, log } = load(row);
  await hook.processEvent(refund('FAILED', 15400));
  assert.equal(row.status, 'paid');
  assert.equal(row.refund_state, 'FAILED');
  assert.equal(row.refund_items, null);
  assert.equal(log.emails.length, 1);
  assert.match(log.emails[0].subject, /Part refund failed: IC-20261224-TEST1 \(₹154\)/);
  assert.equal(log.refundNotes.length, 0);
});

test('full refunds and refunds after delivery work as before', async () => {
  for (const [status, amount, want] of [['paid', 56900, 'refunded'], ['delivered', 15400, 'partially_refunded'], ['refund_pending', 15400, 'partially_refunded']]) {
    const row = base({ status });
    const { hook } = load(row);
    await hook.processEvent(refund('COMPLETED', amount));
    assert.equal(row.status, want);
  }
  const row = base();
  const { hook, log } = load(row);
  await hook.processEvent(refund('FAILED', 56900));
  assert.equal(row.status, 'refund_failed');
  assert.equal(log.emails.length, 0);
});

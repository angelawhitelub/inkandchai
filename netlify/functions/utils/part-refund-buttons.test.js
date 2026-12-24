'use strict';
// The admin's Refund button on an order still to ship (utils/prior-refund):
// PhonePe / Cashfree (phonepe-refund) and Razorpay (razorpay-refund).
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ID = 'IC-20261224-TEST2';
const books = [{ title: 'Book A', qty: 1, price: 415 }, { title: 'Book B', qty: 1, price: 154 }];
const base = (over = {}) => ({ id: 'u1', razorpay_order_id: ID, status: 'paid', amount_paise: 56900, razorpay_payment_id: 'OM1', cart_items: books, refund_attempts: 0, ...over });
const bookB = { amount_rupees: 154, refund_items: [{ title: 'Book B', qty: 1, amount: 154 }] };

async function press(name, row, body, gateway) {
  const file = path.join(__dirname, `../${name}.js`);
  const sent = []; const notes = [];
  const db = { from: () => {
    let patch = null;
    const q = { select: () => q, eq: () => q, or: () => q, limit: () => q, in: () => q, order: () => q,
      update: (p) => { patch = p; return q; },
      single: async () => ({ data: { ...row }, error: null }), maybeSingle: async () => ({ data: { ...row }, error: null }),
      then: (ok, no) => { if (patch) Object.assign(row, patch); return Promise.resolve({ data: [{ ...row }], error: null }).then(ok, no); } };
    return q;
  } };
  const realNotes = require('./refund-notifications');
  const stubs = {
    '@supabase/supabase-js': { createClient: () => db },
    './utils/admin-auth': { requireAdmin: () => null },
    './utils/refund-notifications': { ...realNotes, sendRefundInitiated: async (o, paise, opts) => { if (!opts.state || opts.state === 'COMPLETED') notes.push({ paise, told: o.refund_notified_at }); } },
    './utils/phonepe-link': { refundOrderId: async (id) => id },
    './utils/razorpay-refund': { issueRazorpayRefund: async (pid, paise) => { sent.push(paise); return gateway.razorpay(); } },
  };
  const realLoad = Module._load, realFetch = global.fetch, realTimer = global.setTimeout;
  const env = { SUPABASE_URL: 'x', SUPABASE_SERVICE_KEY: 'x', PHONEPE_CLIENT_ID: 'x', PHONEPE_CLIENT_SECRET: 'x', PHONEPE_CLIENT_VERSION: '1', RAZORPAY_KEY_ID: 'x', RAZORPAY_KEY_SECRET: 'x' };
  const before = { ...process.env }; Object.assign(process.env, env);
  Module._load = function (request, parent, ...rest) {
    if (parent && parent.filename === file && stubs[request]) return stubs[request];
    return realLoad.call(this, request, parent, ...rest);
  };
  global.setTimeout = (fn, ms, ...a) => realTimer(fn, 0, ...a);
  global.fetch = async (url, opts = {}) => {
    const reply = (status, data) => ({ ok: status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
    if (/oauth\/token/.test(url)) return reply(200, { access_token: 't', expires_in: 3600 });
    if (/\/status$/.test(url)) return reply(200, { state: gateway.state });
    if (/refund$/.test(url)) { sent.push(JSON.parse(opts.body).amount); return gateway.reject ? reply(400, { message: gateway.reject }) : reply(200, { refundId: 'OMR1', state: 'PENDING' }); }
    throw new Error('unexpected ' + url);
  };
  try {
    delete require.cache[file];
    const res = await require(file).handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({ order_id: ID, ...body }) });
    return { res, out: JSON.parse(res.body), sent, notes };
  } finally {
    Module._load = realLoad; global.fetch = realFetch; global.setTimeout = realTimer;
    for (const k of Object.keys(env)) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
  }
}

test('PhonePe: one book refunded, the order stays paid with the refund on record', async () => {
  for (const state of ['COMPLETED', 'PENDING']) {
    const row = base();
    const { res, sent, notes } = await press('phonepe-refund', row, bookB, { state });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(sent, [15400]);
    assert.equal(row.status, 'paid');
    assert.equal(row.refund_state, state);
    assert.deepEqual(row.refund_items, [{ title: 'Book B', qty: 1, amount: 154, ref: `REFUND-${ID}-A0` }]);
    assert.equal(notes.length, state === 'COMPLETED' ? 1 : 0);
  }
});

test('PhonePe refuses a part refund: still paid, and nothing for the retry job to send in full', async () => {
  for (const gateway of [{ reject: 'Insufficient balance' }, { state: 'FAILED' }]) {
    const row = base();
    const { res } = await press('phonepe-refund', row, bookB, gateway);
    assert.equal(res.statusCode, 500);
    assert.equal(row.status, 'paid');
    assert.equal(row.refund_state, 'FAILED');
    assert.equal(row.refund_attempts, 1);
  }
  // after delivery it is retried, with the part amount only
  const row = base({ status: 'delivered' });
  await press('phonepe-refund', row, bookB, { reject: 'Insufficient balance' });
  assert.equal(row.status, 'refund_failed');
  assert.equal(row.refund_amount_paise, 15400);
});

test('PhonePe: a second refund of the rest closes the order; more than is left is refused', async () => {
  const first = { refund_id: `REFUND-${ID}-A0`, refund_state: 'COMPLETED', refund_attempts: 1, refund_notified_at: '2026-12-24T10:00:00Z', refund_items: [{ title: 'Book B', qty: 1, amount: 154 }] };
  const over = base(first);
  const no = await press('phonepe-refund', over, {}, { state: 'COMPLETED' });
  assert.equal(no.res.statusCode, 400);
  assert.match(no.out.error, /at most ₹415 is left/);
  assert.deepEqual(no.sent, []);
  const row = base(first);
  const { sent, notes } = await press('phonepe-refund', row, { amount_rupees: 415, refund_items: [{ title: 'Book A', qty: 1, amount: 415 }] }, { state: 'COMPLETED' });
  assert.deepEqual(sent, [41500]);
  assert.equal(row.status, 'refunded');
  assert.deepEqual(row.refund_items.map((i) => i.title), ['Book B', 'Book A']);
  assert.equal(notes[0].told, null);
});

test('PhonePe: full refund as before', async () => {
  const row = base();
  await press('phonepe-refund', row, {}, { state: 'COMPLETED' });
  assert.equal(row.status, 'refunded');
  const bad = base();
  await press('phonepe-refund', bad, {}, { reject: 'Insufficient balance' });
  assert.equal(bad.status, 'refund_failed');
});

test('Razorpay follows the same rule', async () => {
  const pay = { razorpay_payment_id: 'pay_1' };
  const row = base(pay);
  await press('razorpay-refund', row, bookB, { razorpay: () => ({ id: 'rfnd_1', status: 'processed' }) });
  assert.equal(row.status, 'paid');
  assert.deepEqual(row.refund_items, [{ title: 'Book B', qty: 1, amount: 154, ref: 'rfnd_1' }]);
  const refused = base(pay);
  const r = await press('razorpay-refund', refused, bookB, { razorpay: () => { throw new Error('no balance'); } });
  assert.equal(r.res.statusCode, 500);
  assert.equal(refused.status, 'paid');
  const full = base(pay);
  await press('razorpay-refund', full, {}, { razorpay: () => { throw new Error('no balance'); } });
  assert.equal(full.status, 'refund_failed');
  const every = base(pay);
  await press('razorpay-refund', every, { amount_rupees: 520, refund_items: [{ title: 'Book A', qty: 1, amount: 366 }, { title: 'Book B', qty: 1, amount: 154 }] }, { razorpay: () => ({ id: 'rfnd_2', status: 'processed' }) });
  assert.equal(every.status, 'partially_refunded');
});

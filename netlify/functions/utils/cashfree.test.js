'use strict';
// Cashfree as a second online gateway (owner, 22 Dec 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs'), path = require('path');
const Module = require('node:module');
Object.assign(process.env, { CASHFREE_APP_ID: 'app', CASHFREE_SECRET_KEY: 'shh', CASHFREE_CHECKOUT: 'on', PHONEPE_CLIENT_ID: 'p', PHONEPE_CLIENT_SECRET: 'p', ADMIN_SECRET: 'adm', SITE_URL: 'https://inkandchai.in', SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_KEY: 'k' });

const kv = {};
let rows = []; let dbError = null; const inserted = [];
const get = (r, k) => (r[k] === undefined ? null : r[k]);
function table(name) {
  const f = []; let patch = null; let ins = null; let one = false;
  const api = new Proxy({}, { get(_t, k) {
    if (k === 'then') return (res, rej) => {
      if (dbError) return Promise.resolve({ data: null, error: { message: dbError } }).then(res, rej);
      if (ins) { if (name === 'orders') { inserted.push(ins); rows.push({ id: 'n1', ...ins }); } return Promise.resolve({ data: null, error: null }).then(res, rej); }
      const hit = name === 'orders' ? rows.filter((r) => f.every((x) => x(r))) : [];
      if (patch) hit.forEach((r) => Object.assign(r, patch));
      const data = hit.map((r) => ({ ...r }));
      return Promise.resolve({ data: one ? data[0] || null : data, error: null }).then(res, rej);
    };
    return (...a) => {
      if (k === 'update') patch = a[0]; else if (k === 'insert') ins = a[0];
      else if (k === 'eq') f.push((r) => get(r, a[0]) === a[1]); else if (k === 'is') f.push((r) => get(r, a[0]) === a[1]);
      else if (k === 'in') f.push((r) => a[1].includes(get(r, a[0])));
      else if (k === 'maybeSingle' || k === 'single') one = true;
      return api;
    };
  } });
  return api;
}
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@netlify/blobs') return { getStore: (n) => (n === 'cashfree' ? { get: async (k) => kv[k] || null, setJSON: async (k, v) => { kv[k] = JSON.parse(JSON.stringify(v)); } } : { get: async () => null, set: async () => {}, setJSON: async () => {} }) };
  if (id === '@supabase/supabase-js') return { createClient: () => ({ from: table }) };
  return realLoad.call(this, id, ...rest);
};

// Every outside request goes through here; an unexpected host fails the test.
let answers = {}; let asked = [];
global.fetch = async (url, o = {}) => {
  const m = `${o.method || 'GET'} ${String(url).replace('https://api.cashfree.com/pg', 'CF')}`;
  asked.push([m, o.body ? String(o.body) : '', o.headers || {}]);
  const a = answers[m];
  if (a === undefined) return { ok: false, status: 599, json: async () => ({}), text: async () => '' };
  if (a instanceof Error) throw a;
  const [status, data] = a;
  return { ok: status < 300, status, json: async () => data, text: async () => JSON.stringify(data) };
};
const reset = (r = [], a = {}) => { rows = r; answers = a; asked = []; dbError = null; inserted.length = 0; cf._forget(); };
const did = (re) => asked.filter(([m]) => re.test(m));

const cf = require('./cashfree');
const core = require('./phonepe-core');
const { issuePhonePeRefund } = require('./phonepe-refund-core');
// Side effects of a paid order that this file is not about.
const told = [];
for (const [m, fns] of Object.entries({
  './email': { sendEmail: async (x) => { told.push(['email', x.subject]); } },
  './order-cover': { sendOrderConfirmed: async () => { told.push(['wa']); } },
  './nimbus-push-once': { pushToNimbusOnce: async () => { told.push(['push']); } },
  './shiprocket': { autoPushOrderToShiprocket: async () => {} },
  './scratch-cards': { generateCardForOrder: async () => {}, redeemScratchCardForOrder: async () => {} },
  './pincode-valid': { pincodeRejection: async () => null },
  './country-blocks': { findCountryBlock: async () => ({ blocked: false }) },
  './pricing': { resolveCartPrices: async (c) => ({ cart: c.map((i) => ({ ...i, price: 450 })), subtotal: 450 }), makeOrderId: async () => ID },
  './order-fallback': { stashLostOrder: async () => {}, mirrorOrder: async () => {} },
  './neon-mirror': { neonMirrorOrder: async () => {} },
  './ad-click': { recordAdClick: async () => {} },
  './order-source': { recordOrderSource: async () => {} },
  './order-ip': { recordOrderIp: async () => {} },
  './promotions': { storeCodeDiscount: async () => null },
})) Object.assign(require(m), fns);

const ID = 'IC-20261222-ABCDE';
const order = (o = {}) => ({ id: 'o1', razorpay_order_id: ID, razorpay_payment_id: null, amount_paise: 45000, status: 'pending_phonepe', customer_name: 'Asha K', customer_phone: '9800000000', customer_email: 'a@example.com', customer_address: 'X', created_at: '2026-12-22T09:00:00Z', cart_items: [{ title: 'Jaun', qty: 1, price: 450, _gateway: 'cashfree' }], paid_notified_at: null, ...o });
const paid = (o = {}) => order({ status: 'paid', razorpay_payment_id: 'cf_777', ...o });
const PAID = { [`GET CF/orders/${ID}`]: [200, { order_status: 'PAID', order_amount: 450, cf_order_id: 'c9' }], [`GET CF/orders/${ID}/payments`]: [200, [{ cf_payment_id: 1, payment_status: 'FAILED' }, { cf_payment_id: 777, payment_status: 'SUCCESS', bank_reference: 'UTR1' }]] };
const post = (body) => ({ httpMethod: 'POST', headers: {}, body: JSON.stringify(body) });
const hook = (body, key = 'shh') => {
  const raw = JSON.stringify(body); const ts = '1766400000000';
  return { httpMethod: 'POST', body: raw, headers: { 'x-webhook-timestamp': ts, 'x-webhook-signature': crypto.createHmac('sha256', key).update(ts + raw).digest('base64') } };
};
const success = { type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: ID, order_amount: 450 }, payment: { cf_payment_id: '777', payment_status: 'SUCCESS', payment_amount: 450 } } };

test('which gateway an order used', () => {
  assert.equal(cf.gatewayOf('pay_1'), 'razorpay'); assert.equal(cf.gatewayOf('OMO1'), 'phonepe'); assert.equal(cf.gatewayOf('cf_1'), 'cashfree');
  assert.equal(cf.gatewayOf(order()), 'cashfree');
  assert.equal(cf.gatewayOf(order({ cart_items: [{}] })), 'phonepe');
  assert.equal(cf.gatewayLabel(paid()), 'Cashfree');
  assert.equal(cf.orderOfRefund('REFUND-IC-CW-20261222-D9L2N-A3'), 'IC-CW-20261222-D9L2N');
});

test('checkout: the server price is charged, the order is saved, and only our own fields go to Cashfree', async () => {
  reset([], { 'POST CF/orders': [200, { payment_session_id: 'sess', cf_order_id: 'c9' }] });
  const create = require('../cashfree-create-order').handler;
  const body = { cart: [{ slug: 'x', title: 'X', qty: 1, price: 1, _gateway: 'phonepe' }], customer: { name: 'Asha', phone: '+91 98000 00000', email: 'a@example.com', address: '12 Test Street, Delhi' } };
  const r = await create(post(body));
  const out = JSON.parse(r.body);
  assert.deepEqual([r.statusCode, out.order_id, out.payment_session_id, out.mode], [200, ID, 'sess', 'production']);
  const [, sent, headers] = did(/POST CF\/orders$/)[0]; const o = JSON.parse(sent);
  assert.equal(o.order_amount, inserted[0].amount_paise / 100);
  assert.ok(o.order_amount >= 450);
  assert.equal(o.order_id, ID);
  assert.equal(headers['x-api-version'], '2023-08-01');
  assert.match(o.order_meta.return_url, /cashfree-verify-status\?id=IC-/);
  assert.match(o.order_meta.notify_url, /^https:\/\/inkandchai\.in\/.*cashfree-webhook$/);
  assert.doesNotMatch(r.body, /shh/);
  assert.equal(inserted[0].status, 'pending_phonepe');
  assert.equal(inserted[0].cart_items[0]._gateway, 'cashfree');
  // A PhonePe order can never be marked as Cashfree by the browser.
  reset(); await require('../phonepe-create-order').handler(post({ ...body, cart: [{ ...body.cart[0], _gateway: 'cashfree' }] }));
  assert.equal(inserted[0].cart_items[0]._gateway, undefined);
});

test('switched off, checkout does not offer it and the server refuses it', async () => {
  const create = require('../cashfree-create-order').handler;
  process.env.CASHFREE_CHECKOUT = 'off'; reset();
  assert.deepEqual(JSON.parse((await create({ httpMethod: 'GET' })).body), { enabled: false, razorpay: true, international: true });
  assert.equal(JSON.parse((await create(post({ cart: [1], customer: {} }))).body).code, 'cashfree_off');
  process.env.CASHFREE_CHECKOUT = 'on';
  assert.deepEqual(JSON.parse((await create({ httpMethod: 'GET' })).body), { enabled: true, razorpay: true, international: true });
  assert.equal((await create(post({ probe: true }))).statusCode, 401);
});

test('status: only a paid order is paid; a failed try leaves it open; expiry closes it', async () => {
  const ask = async (st, pays) => { reset([], { [`GET CF/orders/${ID}`]: [200, { order_status: st, order_amount: 450, cf_order_id: 'c9' }], ...(pays ? { [`GET CF/orders/${ID}/payments`]: [200, pays] } : {}) }); return (await cf.getOrderStatus(ID)).data; };
  assert.deepEqual([(await ask('ACTIVE', [{ payment_status: 'FAILED' }])).state, (await ask('ACTIVE', [])).detail], ['PENDING', 'NOT_PAID']);
  assert.equal((await ask('ACTIVE', [{ payment_status: 'PENDING' }])).detail, undefined);
  assert.equal((await ask('EXPIRED', [{ payment_status: 'USER_DROPPED' }])).state, 'FAILED');
  assert.equal((await ask('EXPIRED', [{ payment_status: 'PENDING' }])).state, 'PENDING');
  assert.equal((await ask('EXPIRED', null)).state, 'PENDING');          // could not check: never cancel
  reset([], PAID); const d = (await cf.getOrderStatus(ID)).data;
  assert.deepEqual([d.state, d.amount, d.paymentDetails[0].transactionId], ['COMPLETED', 45000, 'cf_777']);
});

test('coming back paid: order marked, customer told once even with the webhook', async () => {
  reset([order()], PAID); told.length = 0;
  const back = await require('../cashfree-verify-status').handler({ queryStringParameters: { id: ID } }, {});
  assert.match(back.headers.Location, /\/checkout\/\?paid=1&id=IC-20261222-ABCDE&v=450/);
  assert.deepEqual([rows[0].status, rows[0].razorpay_payment_id, rows[0].amount_paise], ['paid', 'cf_777', 45000]);
  const w = await require('../cashfree-webhook').handler(hook(success));
  assert.equal(w.statusCode, 200);
  assert.equal(told.filter(([k]) => k === 'wa').length, 1);
  assert.equal(told.filter(([k, s]) => k === 'email' && /Payment received —/.test(s)).length, 1);
});

test('coming back unpaid: nothing is cancelled and the page says why', async () => {
  reset([order()], { [`GET CF/orders/${ID}`]: [200, { order_status: 'ACTIVE' }], [`GET CF/orders/${ID}/payments`]: [200, []] });
  const back = await require('../cashfree-verify-status').handler({ queryStringParameters: { id: ID } }, {});
  assert.match(back.headers.Location, /failed=1.*code=NOT_PAID/);
  assert.equal(rows[0].status, 'pending_phonepe');
});

test('webhook: bad signature refused; a late repeat never reopens a shipped or refunded order', async () => {
  const h = require('../cashfree-webhook').handler;
  reset([order()]);
  assert.equal((await h(hook(success, 'wrong'))).statusCode, 401);
  assert.equal(rows[0].status, 'pending_phonepe');
  for (const status of ['shipped', 'delivered', 'refunded', 'refund_pending', 'cancelled']) {
    reset([paid({ status })]); await h(hook(success)); assert.equal(rows[0].status, status);
  }
  reset([order({ status: 'cancelled' })]);                       // paid just after we gave up on it
  await h(hook(success)); assert.equal(rows[0].status, 'paid');
  reset([order()]);
  await h(hook({ type: 'PAYMENT_FAILED_WEBHOOK', data: { order: { order_id: ID }, payment: { payment_status: 'FAILED' } } }));
  assert.equal(rows[0].status, 'pending_phonepe');
  reset([order()]); dbError = 'down';
  assert.equal((await h(hook(success))).statusCode, 500);        // Cashfree will send it again
});

test('webhook: a refund event settles the order; the dashboard Test message gets a 200; both are noted', async () => {
  const h = require('../cashfree-webhook').handler;
  const R0 = `REFUND-${ID}-A0`;
  const refund = (st) => ({ type: 'REFUND_STATUS_WEBHOOK', data: { refund: { cf_refund_id: 5, refund_id: R0, order_id: ID, refund_amount: 450, refund_status: st, refund_arn: 'ARN9' } } });
  reset([paid({ status: 'refund_pending', refund_id: R0, refund_state: 'PENDING' })]);
  assert.equal((await h(hook(refund('SUCCESS')))).statusCode, 200);
  assert.deepEqual([rows[0].status, rows[0].refund_state], ['refunded', 'COMPLETED']);
  assert.equal((await h(hook(refund('CANCELLED')))).statusCode, 200);      // a late, older event
  assert.equal(rows[0].status, 'refunded');
  reset([paid({ status: 'refund_pending', refund_id: R0 })]);
  assert.equal((await h(hook(refund('SUCCESS'), 'wrong'))).statusCode, 401);
  assert.equal(rows[0].status, 'refund_pending');
  const test_ = { type: 'WEBHOOK', data: { test_object: { test_key: 'test_value' } } };
  assert.equal((await h(hook(test_, 'wrong'))).statusCode, 200);
  assert.equal((await h(hook(test_))).statusCode, 200);
  assert.deepEqual([kv.hooks.REFUND_STATUS_WEBHOOK.count, kv.hooks.REFUND_STATUS_WEBHOOK.order, kv.hooks.WEBHOOK.count, kv.hooks.BAD_SIGNATURE.count > 0], [2, ID, 1, true]);
});

test('the admin check reads payment, refunds and events, and needs the admin key', async () => {
  const h = require('../cashfree-create-order').handler;
  reset([], { ...PAID, [`GET CF/orders/${ID}/refunds`]: [200, [{ refund_id: 'r', refund_status: 'SUCCESS', refund_amount: 450, refund_arn: 'ARN9', cf_refund_id: 5 }]] });
  assert.equal((await h(post({ probe: true, order: ID }))).statusCode, 401);
  const adm = (b) => h({ ...post(b), headers: { 'x-admin-key': 'adm' } }).then((r) => JSON.parse(r.body));
  const o = await adm({ probe: true, order: ID });
  assert.deepEqual([o.state, o.refunds[0].state, o.refunds[0].amount], ['COMPLETED', 'COMPLETED', 45000]);
  assert.equal(did(/POST/).length, 0);
  assert.equal((await adm({ probe: true, hooks: true })).hooks.WEBHOOK.count, 1);
});

test('refunds of Cashfree orders go to Cashfree, never PhonePe, and the reverse', async () => {
  const R0 = `REFUND-${ID}-A0`;
  const shape = { refund_status: 'PENDING', refund_id: R0, cf_refund_id: 5, refund_amount: 200 };
  reset([paid()], { [`POST CF/orders/${ID}/refunds`]: [200, shape], [`GET CF/orders/${ID}/refunds/${R0}`]: [200, { ...shape, refund_status: 'SUCCESS', refund_arn: 'ARN9' }] });
  const r = await issuePhonePeRefund({ displayId: ID, amountPaise: 20000, attempt: 0 });
  assert.deepEqual([r.ok, r.state, r.nextStatus, r.merchantRefundId], [true, 'PENDING', 'refund_pending', R0]);
  assert.deepEqual([JSON.parse(did(/POST/)[0][1]).refund_amount, JSON.parse(did(/POST/)[0][1]).refund_id], [200, R0]);
  const s = await core.getRefundStatus(R0);
  assert.deepEqual([s.state, core.refundUtrFrom(s.data)], ['COMPLETED', 'ARN9']);
  assert.equal(did(/phonepe/).length, 0);

  reset([paid({ razorpay_payment_id: 'OMO1' })]);
  await issuePhonePeRefund({ displayId: ID, amountPaise: 20000 }).catch(() => {});
  assert.equal(did(/CF/).length, 0);
});

test('if we cannot tell which gateway an order used, no refund is sent anywhere', async () => {
  reset([paid()]); dbError = 'down';
  await assert.rejects(issuePhonePeRefund({ displayId: ID, amountPaise: 20000 }), /which gateway/);
  await assert.rejects(core.issueRefund({ merchantRefundId: 'x', originalMerchantOrderId: ID, amountPaise: 1 }), /which gateway/);
  assert.equal(asked.length, 0);
});

test('the admin Refund button on a Cashfree order', async () => {
  const R0 = `REFUND-${ID}-A0`; const done = { refund_status: 'SUCCESS', refund_id: R0, cf_refund_id: 5, refund_arn: 'ARN9', refund_amount: 450 };
  reset([paid()], { [`POST CF/orders/${ID}/refunds`]: [200, done] });
  const r = await require('../phonepe-refund').handler({ ...post({ order_id: ID }), headers: { 'x-admin-key': 'adm' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([rows[0].status, rows[0].refund_id], ['refunded', R0]);
  assert.equal(did(/phonepe/).length, 0);
  reset([paid()], { [`POST CF/orders/${ID}/refunds`]: [400, { message: 'insufficient balance' }] });
  const bad = await require('../phonepe-refund').handler({ ...post({ order_id: ID }), headers: { 'x-admin-key': 'adm' } });
  assert.match(bad.body, /insufficient balance/);
  assert.equal(rows[0].status, 'refund_failed');
});

test('the hourly retry never sends a second refund while the first cannot be checked', async () => {
  const retry = () => require('../phonepe-retry-refunds-background').handler({ ...post({ order_ids: [ID], force: true }), headers: { 'x-admin-key': 'adm' } });
  const row = () => paid({ status: 'refund_pending', refund_id: `REFUND-${ID}-A0`, refund_attempts: 1, refund_amount_paise: 20000 });
  reset([row()]);                                                 // Cashfree answers 599 to everything
  await retry(); assert.equal(did(/POST CF/).length, 0);
  const nf = [404, { message: 'refund not found' }];
  reset([row()], { [`GET CF/orders/${ID}/refunds/REFUND-${ID}-A0`]: nf, [`GET CF/orders/${ID}/refunds/REFUND-${ID}-A1`]: nf, [`POST CF/orders/${ID}/refunds`]: [200, { refund_status: 'PENDING', refund_id: 'r' }] });
  await retry(); assert.equal(did(/POST CF/).length, 1);
  assert.equal(JSON.parse(did(/POST CF/)[0][1]).refund_amount, 200);
});

test('reconcile: an expired unpaid order is closed, a paid one is marked paid', async () => {
  const run = () => require('../phonepe-reconcile').handler({ ...post({ id: ID }), headers: { 'x-admin-key': 'adm' } });
  const oauth = { 'POST https://api.phonepe.com/apis/identity-manager/v1/oauth/token': [200, { access_token: 't', expires_in: 3000 }] };
  reset([order()], { ...oauth, ...PAID }); await run();
  assert.deepEqual([rows[0].status, rows[0].razorpay_payment_id], ['paid', 'cf_777']);
  assert.equal(did(/phonepe\.com.*order/).length, 0);
});

test('the keys are nowhere in the code', () => {
  const root = path.join(__dirname, '../../..');
  for (const f of ['wrangler.toml', 'public/checkout/index.html', 'scripts/set-cashfree-keys.sh', 'netlify/functions/utils/cashfree.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /cfsk_ma_|\b[0-9a-f]{34}\b/, f);
  }
});

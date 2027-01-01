'use strict';
// Payment links made by hand in the admin, paid through Cashfree (owner, 2 Jan 2027).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Module = require('node:module');
Object.assign(process.env, { CASHFREE_APP_ID: 'app', CASHFREE_SECRET_KEY: 'shh', PAY_LINK_SECRET: 's', ADMIN_SECRET: 'adm', STORE_OWNER_EMAIL: 'owner@example.com', SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_KEY: 'k' });

const copy = (x) => JSON.parse(JSON.stringify(x));
let orderReads = 0;
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@netlify/blobs') return { getStore: (n) => ({ get: async () => null, set: async () => {}, setJSON: async (k) => assert.notEqual(k, 'payment-links', `names and phone numbers copied to ${n}`) }) };
  if (id === '@supabase/supabase-js') return { createClient: () => { orderReads += 1; throw new Error('a link must never touch an order'); } };
  return realLoad.call(this, id, ...rest);
};

// The Durable Object the links are kept in: its own code, on a plain Map.
const disk = new Map(); let turn = Promise.resolve();
const storage = { get: async (k) => (disk.has(k) ? copy(disk.get(k)) : undefined), put: async (o) => { for (const [k, v] of Object.entries(o)) disk.set(k, copy(v)); } };
const store = import('../../../worker/doc-store.js').then(({ DocStore }) => new DocStore({ storage, blockConcurrencyWhile: (fn) => { const r = turn.then(fn); turn = r.catch(() => {}); return r; } }));
require('../../../worker/shims/runtime-bindings').bindEnv({ DOC_STORE: { idFromName: (n) => { assert.equal(n, 'payment-links'); return n; }, get: () => ({ fetch: async (u, o) => (await store).fetch(new Request(u, o)) }) } });
const items = () => ((disk.get('value') || {}).items || []);

// A pretend Cashfree: orders by id. Any other host fails the test.
let shop; let refuse; let down; let asked; let none;
global.fetch = async (url, o = {}) => {
  const path = String(url).replace('https://api.cashfree.com/pg', '');
  assert.notEqual(path, String(url), `asked someone else: ${url}`);
  const method = o.method || 'GET'; const body = o.body ? JSON.parse(o.body) : null;
  asked.push(`${method} ${path}`);
  const say = (status, data) => ({ ok: status < 300, status, json: async () => copy(data) });
  if (down) return say(503, { message: 'down for a moment' });
  if (method === 'POST') {
    assert.equal(path, '/orders');
    if (refuse) return say(400, { message: refuse });
    if (shop.has(body.order_id)) return say(409, { message: 'order with same id is already present' });
    shop.set(body.order_id, { status: 'ACTIVE', body, pays: [] });
    return say(200, { payment_session_id: `page-${body.order_id}`, cf_order_id: 'c1', order_status: 'ACTIVE' });
  }
  const [, id, pays] = /^\/orders\/([^/]+)(\/payments)?$/.exec(path);
  const it = shop.get(id);
  if (!it) return say(none, { message: 'Order Reference Id does not exist' });
  if (pays) return say(200, it.pays);
  if (method === 'PATCH') { if (it.status === 'ACTIVE') it.status = 'TERMINATED'; return say(200, { order_status: it.status }); }
  return say(200, { order_status: it.status, order_amount: it.body.order_amount, cf_order_id: 'c1', payment_session_id: `page-${id}` });
};
const P = require('./payment-links');
const { linkUrl } = require('./phonepe-link');
const payPage = require('../pay-link')._test.handle;
const webhook = require('../cashfree-webhook').handler;
const admin = require('../admin-payment-links').handler;
const { signAdminToken } = require('./admin-auth');

const NOW = Date.parse('2027-01-02T10:00:00+05:30');
const MIN = 60000; const DAY = 86400000;
let mails; let deps;
test.beforeEach(() => {
  disk.clear(); shop = new Map(); refuse = ''; down = false; asked = []; none = 404; mails = []; orderReads = 0;
  deps = { now: NOW, sendEmail: async (m) => { mails.push(m); return { ok: true }; } };
});
const typed = (o = {}) => ({ amount: '499', phone: '98000 00000', name: 'Asha  K', purpose: 'Extra delivery charge', ...o });
const make = async (o) => { const r = await P.create(typed(o), 'owner', deps); assert.ok(r.link, r.error); return r.link; };
const one = (id) => items().find((l) => l.id === id);
const pay = (cfOrder) => Object.assign(shop.get(cfOrder), { status: 'PAID', pays: [{ cf_payment_id: 1, payment_status: 'FAILED' }, { cf_payment_id: 900, payment_status: 'SUCCESS', bank_reference: 'UTR9', payment_completion_time: '2027-01-02T10:05:00+05:30' }] });
const open = (id, method = 'GET', back) => payPage({ httpMethod: method, path: new URL(linkUrl(id)).pathname, queryStringParameters: back ? { back: String(back) } : {} }, deps);
const pressPay = async (id) => JSON.parse((await open(id, 'POST')).body);

test('what is typed: any amount, a mobile number, the rest may stay empty', () => {
  const ok = (o) => P.parse(typed(o), NOW).link; const no = (o) => P.parse(typed(o), NOW).error;
  assert.deepEqual([ok({ amount: '₹1,29,999.5' }).amount, ok({ amount: 1 }).amount, ok({ amount: '499.05' }).amount], [12999950, 100, 49905]);
  for (const amount of ['', '0', '0.99', '-5', '12.345', 'abc', null, '1e3']) assert.match(no({ amount }), /amount/, String(amount));
  for (const phone of ['', '12345', '5800000000', '+91 98000', null]) assert.match(no({ phone }), /mobile number/, String(phone));
  assert.deepEqual(['+91 98000-00000', '098000 00000', '0091 98000 00000'].map((phone) => ok({ phone }).phone), ['9800000000', '9800000000', '9800000000']);
  // A New York number is not turned into an Indian one.
  assert.equal(ok({ phone: '+1 (917) 555-0123' }).phone, '+19175550123');
  assert.equal(ok({ purpose: '', order: 'ic-20261222-abcde' }).purpose, 'Order IC-20261222-ABCDE');
  assert.equal(ok({ order: 'IC-20261222-ABCDE' }).purpose, 'Extra delivery charge (order IC-20261222-ABCDE)');
  assert.equal(ok({ purpose: '', order: '' }).purpose, 'Payment to Ink and Chai');
  assert.match(no({ order: '40617' }), /order number/);
  const end = (o) => new Date(ok(o).until + 5.5 * 3600000).toISOString().slice(0, 16);
  assert.deepEqual([end({ days: 1 }), end({ days: '30' }), end({ days: 400 })], ['2027-01-03T23:59', '2027-02-01T23:59', '2027-01-09T23:59']);
});

test('Cashfree sees the exact amount and the customer; the link is ours and signed', async () => {
  const l = await make({ amount: '499.5', order: 'IC-20261222-ABCDE' });
  const b = shop.get(`${l.id}_1`).body;
  assert.deepEqual([b.order_amount, b.order_currency, b.customer_details], [499.5, 'INR', { customer_id: 'c9800000000', customer_phone: '9800000000', customer_name: 'Asha K' }]);
  assert.equal(b.order_note, 'Extra delivery charge order IC-20261222-ABCDE');
  assert.equal(b.order_meta.return_url, `${linkUrl(l.id)}?back=1`);
  assert.match(b.order_meta.notify_url, /^https:\/\/inkandchai\.in\/\.netlify\/functions\/cashfree-webhook$/);
  assert.match(P.view(l, NOW).url, /^https:\/\/inkandchai\.in\/pay\/PL-[2-9A-Z]{8}\/[\w-]{24}$/);
  assert.equal(P.view(l, NOW).sid, undefined);
  assert.equal((await open(l.id.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')))).statusCode, 404);          // well signed, but never made
  assert.equal((await payPage({ httpMethod: 'GET', path: `/pay/${l.id}/${'a'.repeat(24)}` }, deps)).statusCode, 404);
});

test('an amount Cashfree refuses is seen by whoever makes the link, and nothing is saved', async () => {
  refuse = 'order_amount is above the limit';
  await assert.rejects(P.create(typed({ amount: '9999999' }), 'owner', deps), /above the limit/);
  assert.deepEqual(items(), []);
});

test('looking opens nothing; Pay opens one page, the same one for 15 minutes, then a new one with the old one closed', async () => {
  const l = await make(); asked = [];
  const seen = await open(l.id);
  assert.match(seen.body, /<h1>Extra delivery charge<\/h1><div class="amt">₹499<\/div>/);
  assert.match(seen.body, /Pay ₹499<\/button>[\s\S]*until 9 January 2027/);
  assert.equal(seen.headers['Referrer-Policy'], 'strict-origin');
  assert.equal(asked.some((a) => !a.startsWith('GET')), false);
  assert.equal(one(l.id).pressed, undefined);
  assert.deepEqual(await pressPay(l.id), { session: `page-${l.id}_1`, mode: 'production' });
  deps.now += 14 * MIN;
  assert.equal((await pressPay(l.id)).session, `page-${l.id}_1`);
  assert.equal(one(l.id).pressed, NOW);
  deps.now += 2 * MIN;
  assert.equal((await pressPay(l.id)).session, `page-${l.id}_2`);
  assert.deepEqual([shop.get(`${l.id}_1`).status, shop.get(`${l.id}_2`).status, shop.size], ['TERMINATED', 'ACTIVE', 2]);
  // Days later its page has run out by itself.
  shop.get(`${l.id}_2`).status = 'EXPIRED'; deps.now += 3 * DAY;
  assert.equal((await pressPay(l.id)).session, `page-${l.id}_3`);
});

test('two presses at the same moment end on one Cashfree order', async () => {
  const l = await make(); deps.now += DAY; shop.get(`${l.id}_1`).status = 'EXPIRED';
  const two = await Promise.all([pressPay(l.id), pressPay(l.id)]);
  assert.deepEqual(two.map((r) => r.session), [`page-${l.id}_2`, `page-${l.id}_2`]);
  assert.equal(shop.size, 2);
});

test('a press that failed half way does not block the link', async () => {
  const l = await make(); deps.now += DAY; shop.get(`${l.id}_1`).status = 'EXPIRED';
  refuse = 'try later';
  await open(l.id, 'POST').then((r) => assert.equal(r.statusCode, 503));
  refuse = ''; deps.now += 5000;
  assert.equal((await pressPay(l.id)).session, `page-${l.id}_2`);
  // And when Cashfree never got the order at all, however it says so:
  for (const [i, status] of [[2, 404], [4, 400]]) {
    none = status; deps.now += DAY; shop.get(`${l.id}_${i}`).status = 'EXPIRED'; refuse = 'try later'; await open(l.id, 'POST');
    refuse = ''; deps.now += DAY;
    assert.equal((await pressPay(l.id)).session, `page-${l.id}_${i + 2}`);
  }
});

test('eight changes at the same moment are all saved', async () => {
  const ids = (await Promise.all(Array.from({ length: 8 }, () => make()))).map((l) => l.id);
  assert.deepEqual(items().map((l) => l.id).sort(), [...ids].sort());
  const done = await Promise.all(ids.map((id) => P.cancel(id, 'owner', deps)));
  assert.deepEqual(done.map((r) => r.link.state), Array(8).fill('cancelled'));
  await Promise.all(ids.map((id) => P.remove(id, deps)));
  assert.deepEqual(items(), []);
});

test('paid: the webhook, the return and the list together tell the owner once, and it stays paid', async () => {
  const l = await make({ name: 'Asha <K>' }); await pressPay(l.id); pay(`${l.id}_1`);
  const [back] = await Promise.all([open(l.id, 'GET', 1), P.onEvent({ merchantOrderId: `${l.id}_1` }, deps), P.readAll(deps)]);
  await P.onEvent({ merchantOrderId: `${l.id}_1` }, deps);                                  // Cashfree repeats itself
  assert.match(back.body, /Payment received[\s\S]*₹499[\s\S]*Payment number 900/);
  const v = P.view(one(l.id), NOW);
  assert.deepEqual([v.state, v.payment, v.utr, v.ended, v.twice], ['paid', '900', 'UTR9', Date.parse('2027-01-02T10:05:00+05:30'), false]);
  assert.equal(mails.length, 1);
  assert.deepEqual([mails[0].to, mails[0].subject], ['owner@example.com', '₹499 received by payment link from Asha <K>']);
  assert.match(mails[0].html, /Asha &lt;K&gt;, 9800000000/);
  deps.now += 60 * DAY;
  assert.match((await open(l.id)).body, /Payment received/);
  assert.deepEqual(await pressPay(l.id), {});
  assert.equal(shop.size, 1);
});

test('a payment still in progress: no second page, no cancel, and the page says not to pay again', async () => {
  const l = await make(); shop.get(`${l.id}_1`).pays = [{ cf_payment_id: 5, payment_status: 'PENDING' }];
  deps.now += 20 * MIN;
  assert.deepEqual(await pressPay(l.id), {});
  const wait = await open(l.id, 'GET', 1);
  assert.match(wait.body, /waiting for Cashfree to confirm your payment[\s\S]*do not pay again/);
  assert.match(wait.body, /http-equiv="refresh" content="5;url=\/pay\/PL-\w+\/[\w-]+\?back=2"/);
  assert.match((await P.cancel(l.id, 'owner', deps)).error, /paying right now/);
  assert.equal(shop.size, 1);
});

test('a try that failed: the page says so and can be used again', async () => {
  const l = await make(); await pressPay(l.id); shop.get(`${l.id}_1`).pays = [{ cf_payment_id: 5, payment_status: 'FAILED' }];
  assert.match((await open(l.id, 'GET', 1)).body, /id="msg">That payment did not go through/);
  assert.match((await open(l.id)).body, /id="msg" hidden>/);
});

test('cancel closes a page that is open; money that still comes in is never lost', async () => {
  const l = await make(); await pressPay(l.id);
  const r = await P.cancel(l.id, 'staff@example.com', deps);
  assert.deepEqual([r.link.state, r.link.cancelled_by, shop.get(`${l.id}_1`).status], ['cancelled', 'staff@example.com', 'TERMINATED']);
  assert.match((await open(l.id)).body, /was cancelled/);
  assert.deepEqual(await pressPay(l.id), {});
  pay(`${l.id}_1`);
  await P.onEvent({ merchantOrderId: `${l.id}_1` }, deps);
  assert.equal(one(l.id).state, 'paid');
  assert.equal(mails.length, 1);
  assert.equal((await P.cancel(l.id, 'owner', deps)).link.state, 'paid');
});

test('if Cashfree does not close the page, the link is not called cancelled', async () => {
  const l = await make(); await pressPay(l.id);
  const real = global.fetch;
  global.fetch = async (u, o = {}) => (o.method === 'PATCH' ? { ok: true, status: 200, json: async () => ({ order_status: 'PAID' }) } : real(u, o));
  try { await assert.rejects(P.cancel(l.id, 'owner', deps), /not closed \(PAID\)/); } finally { global.fetch = real; }
  assert.equal(one(l.id).state, 'open');
});

test('paid twice by any road: the owner hears of it', async () => {
  const l = await make(); shop.get(`${l.id}_1`).status = 'EXPIRED'; deps.now += DAY;
  await pressPay(l.id); pay(`${l.id}_2`); await P.onEvent({ merchantOrderId: `${l.id}_2` }, deps);
  pay(`${l.id}_1`);
  await P.onEvent({ merchantOrderId: `${l.id}_1` }, deps); await P.onEvent({ merchantOrderId: `${l.id}_1` }, deps);
  assert.deepEqual(mails.map((m) => /^Paid twice/.test(m.subject)), [false, true]);
  assert.equal(P.view(one(l.id), NOW).twice, true);
});

test('an expired link takes no money; only a finished unpaid one can be taken off the list', async () => {
  const l = await make({ days: 1 }); const other = await make();
  assert.match((await P.remove(l.id, deps)).error, /Cancel/);
  deps.now += 3 * DAY;
  assert.match((await P.remove(l.id, deps)).error, /Cancel/);                 // its last page can still be paid
  shop.get(`${l.id}_1`).status = 'EXPIRED';
  assert.match((await open(l.id)).body, /has expired[\s\S]*until 3 January 2027/);
  assert.deepEqual(await pressPay(l.id), {});
  assert.equal(P.view(one(l.id), deps.now).state, 'expired');
  assert.deepEqual(await P.remove(l.id, deps), { removed: l.id });
  assert.deepEqual(items().map((x) => x.id), [other.id]);
  assert.equal((await open(l.id)).statusCode, 404);
  pay(`${other.id}_1`); assert.match((await P.remove(other.id, deps)).error, /paid link stays/);
});

test('Cashfree not answering: nothing is marked and nobody is told it is paid', async () => {
  const l = await make(); pay(`${l.id}_1`); down = true;
  const r = await open(l.id, 'GET', 1);
  assert.equal(r.statusCode, 503);
  assert.match(r.body, /do not pay again/);
  assert.equal((await P.readAll(deps)).length, 1);
  assert.equal(one(l.id).state, 'open');
  down = false;
  assert.equal((await P.readAll(deps))[0].state, 'paid');
});

test('opening the list asks Cashfree only about links that may have been paid', async () => {
  const a = await make(); const b = await make(); shop.get(`${a.id}_1`).status = 'EXPIRED'; pay(`${b.id}_1`);
  deps.now += DAY;
  await P.readAll(deps); asked = [];
  const all = await P.readAll(deps);
  assert.deepEqual([asked, all.map((l) => l.state)], [[], ['paid', 'open']]);
});

test('the webhook: a signed event pays the link and never looks at an order; a forged one does nothing', async () => {
  const l = await make(); pay(`${l.id}_1`);
  const hook = (body, key = 'shh') => { const raw = JSON.stringify(body); return webhook({ httpMethod: 'POST', body: raw, headers: { 'x-webhook-timestamp': '1', 'x-webhook-signature': crypto.createHmac('sha256', key).update(`1${raw}`).digest('base64') } }); };
  const paidEvent = { type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: `${l.id}_1`, order_amount: 499 }, payment: { cf_payment_id: 900, payment_status: 'SUCCESS' } } };
  assert.equal((await hook(paidEvent, 'wrong')).statusCode, 401);
  assert.equal(one(l.id).state, 'open');
  down = true; assert.equal((await hook(paidEvent)).statusCode, 500);                       // Cashfree sends it again
  down = false; const real = require('./email').sendEmail; require('./email').sendEmail = async (m) => { mails.push(m); };
  try { assert.deepEqual(JSON.parse((await hook(paidEvent)).body), { link: l.id, where: 'paid' }); } finally { require('./email').sendEmail = real; }
  assert.equal(one(l.id).state, 'paid');
  const refund = (st) => ({ type: 'REFUND_STATUS_WEBHOOK', data: { refund: { cf_refund_id: 7, refund_id: 'r7', order_id: `${l.id}_1`, refund_amount: 200, refund_status: st } } });
  await hook(refund('PENDING')); assert.equal(P.view(one(l.id), NOW).refunded, 0);
  await hook(refund('SUCCESS')); await hook(refund('SUCCESS'));
  assert.deepEqual([P.view(one(l.id), NOW).refunded, P.view(one(l.id), NOW).state], [20000, 'paid']);
  assert.equal(orderReads, 0);
});

test('the admin endpoint: closed without a sign-in; remembers which employee made the link; the box closes it', async () => {
  const ask = (method, body, headers = {}, staffAccess) => admin({ httpMethod: method, path: '/.netlify/functions/admin-payment-links', headers, body: body && JSON.stringify(body), staffAccess });
  assert.equal((await ask('GET')).statusCode, 401);
  const staff = { 'x-admin-token': signAdminToken({ sub: 'email:Staff@Example.com', role: 'support' }) };
  const r = await ask('POST', { action: 'create', ...typed() }, staff);
  assert.equal(r.statusCode, 200, r.body);
  const { link } = JSON.parse(r.body);
  assert.deepEqual([link.by, link.state, link.amount, link.sid], ['staff@example.com', 'open', 49900, undefined]);
  assert.match(link.url, /^https:\/\/inkandchai\.in\/pay\//);
  assert.deepEqual(JSON.parse((await ask('GET', null, staff)).body).links.map((l) => l.id), [link.id]);
  const shut = require('./staff-permissions').accessFor(['staff@example.com'], { 'staff@example.com': { payment_links: false } });
  assert.equal((await ask('POST', { action: 'create', ...typed() }, staff, shut)).statusCode, 403);
  const owner = { 'x-admin-key': 'adm' };
  assert.deepEqual([(await ask('POST', { action: 'create', ...typed({ phone: '1' }) }, owner)).statusCode, (await ask('POST', { action: 'send-money' }, owner)).statusCode], [400, 400]);
  refuse = 'order_amount is above the limit';
  const no = await ask('POST', { action: 'create', ...typed() }, owner);
  assert.deepEqual([no.statusCode, JSON.parse(no.body).error], [502, 'Cashfree: order_amount is above the limit']);
  refuse = 'order amount cannot be greater than the max order amount set with Cashfree';       // its words on 2 Jan 2027
  assert.match(JSON.parse((await ask('POST', { action: 'create', ...typed({ amount: '500000' }) }, owner)).body).error, /^This is more than your Cashfree account allows in one payment\./);
  assert.equal(JSON.parse((await ask('POST', { action: 'cancel', id: link.id }, owner)).body).link.cancelled_by, 'owner');
});

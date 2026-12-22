'use strict';
// PhonePe payment links for WhatsApp-bot orders and Pay Later (22 Dec 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
process.env.PAY_LINK_SECRET = 'test-secret';
const Module = require('node:module');
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@netlify/blobs') return { getStore: () => ({ get: async () => null, setJSON: async () => {} }) };
  if (id === '@supabase/supabase-js') return { createClient: () => Module._testDb };
  return realLoad.call(this, id, ...rest);
};
const L = require('./phonepe-link');
const { settleBotPayment } = require('./bot-payment');
const payLink = require('../pay-link')._test.handle;
const { pollPaymentStatuses } = require('../bot-order-followup-background')._test;

const NOW = Date.parse('2026-12-22T10:00:00Z');
const BOT = 'IC-W-20261222-ABCDE', PLO = 'IC-20261210-L2345';
const clone = (x) => JSON.parse(JSON.stringify(x));
const botRow = (o = {}) => ({ id: 1, order_id: BOT, customer_name: 'Asha', customer_phone: '9800000000', address: 'X', books: 'Peer e Kamil', amount_paise: 45000, payment_mode: 'prepaid', payment_link: 'x', payment_status: 'created', razorpay_payment_link_id: L.UNOPENED, status: 'new', order_pushed_id: null, customer_cancelled_at: null, created_at: '2026-12-22T09:00:00Z', ...o });
const plRow = (link = L.UNOPENED, o = {}) => ({ id: 'o1', razorpay_order_id: PLO, razorpay_payment_id: null, amount_paise: 56900, status: 'delivered', customer_name: 'Asha', customer_phone: '9800000000', cart_items: [{ title: 'Jaun', qty: 1, _payment: { mode: 'pay_later', state: 'link_sent', link_id: link, link_url: 'u' } }], ...o });

function fakeDb(tables) {
  const get = (r, k) => (k.includes('->') ? k.split(/->>?/).reduce((v, p) => (v == null ? v : v[p]), r) : r[k]);
  return { tables, from(t) {
    const rows = tables[t] || []; const f = []; let patch = null, max = Infinity;
    const like = (p) => new RegExp('^' + p.replace(/%/g, '.*').replace(/_/g, '.') + '$');
    const api = {
      select: () => api, order: () => api, update: (p) => { patch = p; return api; }, limit: (n) => { max = n; return api; },
      eq: (k, v) => { f.push((r) => get(r, k) === v); return api; }, is: (k, v) => { f.push((r) => (get(r, k) ?? null) === v); return api; },
      in: (k, vs) => { f.push((r) => vs.includes(get(r, k))); return api; }, gt: (k, v) => { f.push((r) => get(r, k) > v); return api; },
      like: (k, p) => { f.push((r) => like(p).test(get(r, k) || '')); return api; },
      then(res, rej) {
        const hit = rows.filter((r) => f.every((x) => x(r))).slice(0, max);
        if (patch) hit.forEach((r) => Object.assign(r, clone(patch)));
        return Promise.resolve({ data: clone(hit), error: null }).then(res, rej);
      },
    };
    return api;
  } };
}
/** A pretend PhonePe: pages by id, each with a state. */
function gateway(states = {}) {
  const pages = { ...states }; const made = []; const pushed = []; const said = []; const alerts = []; const marked = [];
  const deps = {
    now: NOW,
    getOrderStatus: async (id) => (id in pages
      ? { ok: true, status: 200, data: { state: pages[id], amount: deps.amount, orderId: 'OMO1', paymentDetails: pages[id] === 'COMPLETED' ? [{ state: 'FAILED', transactionId: 'OMbad' }, { state: 'COMPLETED', transactionId: 'OM123' }] : [] } }
      : { ok: false, status: 404, data: { code: 'ORDER_NOT_FOUND' } }),
    createPage: async (p) => { made.push(p); assert.ok(!(p.moid in pages), `reused ${p.moid}`); pages[p.moid] = 'PENDING'; return `https://phonepe.test/${p.moid}`; },
    pushBotOrder: async (_db, row) => { pushed.push(row.order_id); return { ok: true, order_id: row.order_id, status: 'paid' }; },
    sendText: async (to, t) => { said.push([to, t]); return { ok: true }; },
    ownerAlert: async (t) => { alerts.push(t); },
  };
  return { deps, pages, made, pushed, said, alerts, marked };
}
const urlPath = (id) => new URL(L.linkUrl(id)).pathname;
const call = (method, id, db, deps, back) => payLink({ httpMethod: method, path: urlPath(id), queryStringParameters: back ? { back: String(back) } : {}, headers: {} }, { ...deps, db });

test('ids: a link page is never mistaken for a checkout order', () => {
  assert.equal(L.isLinkPayment(`${BOT}_L1`), true);
  for (const id of [BOT, PLO, 'IC-CW-20261222-D9L2N', 'IC-20261222-L2345-S2']) { assert.equal(L.isLinkPayment(id), false, id); assert.equal(L.baseOrderId(id), id); }
  assert.equal(L.baseOrderId(`${PLO}_L12`), PLO);
  const s = L.buildState(`${BOT}_L3`, 5, 'https://a/b?x=1|2');
  assert.deepEqual(L.parseState(s), { moid: `${BOT}_L3`, n: 3, at: 5, url: 'https://a/b?x=1|2' });
});

test('the link is signed: another order or a changed signature opens nothing', async () => {
  const db = fakeDb({ bot_order_requests: [botRow()] });
  const { deps } = gateway();
  const link = await L.createPhonePeLink({ amountPaise: 45000, referenceId: BOT });
  assert.match(link.short_url, /^https:\/\/inkandchai\.in\/pay\/IC-W-20261222-ABCDE\/[\w-]{24}$/);
  const sig = link.short_url.split('/').pop();
  for (const p of [`/pay/IC-W-20261222-ZZZZZ/${sig}`, `/pay/${BOT}/${'a'.repeat(24)}`, `/pay/${BOT}`, '/pay/%E0%A4%A/x']) {
    assert.equal((await payLink({ httpMethod: 'GET', path: p }, { ...deps, db })).statusCode, 404, p);
  }
});

test('looking at the link opens no PhonePe page; Pay opens one, and a second tap goes back to it', async () => {
  const db = fakeDb({ bot_order_requests: [botRow()] });
  const g = gateway();
  const seen = await call('GET', BOT, db, g.deps);
  assert.match(seen.body, /Pay ₹450 with PhonePe/);
  assert.equal(g.made.length, 0);
  const a = await call('POST', BOT, db, g.deps);
  const b = await call('POST', BOT, db, g.deps);
  assert.equal(a.statusCode, 303);
  assert.equal(a.headers.Location, `https://phonepe.test/${BOT}_L1`);
  assert.equal(b.headers.Location, a.headers.Location);
  assert.equal(g.made.length, 1);
  assert.equal(g.made[0].amountPaise, 45000);
});

test('two taps at the same moment still open one page', async () => {
  const db = fakeDb({ bot_order_requests: [botRow()] });
  const g = gateway();
  const rs = await Promise.all([call('POST', BOT, db, g.deps), call('POST', BOT, db, g.deps)]);
  assert.equal(g.made.length, 1);
  assert.deepEqual(rs.map((r) => r.statusCode).sort(), [200, 303]);
});

test('a new page only after the last one failed; an old page still pending is never replaced', async () => {
  const st = L.buildState(`${BOT}_L1`, NOW - 3600000, 'https://phonepe.test/old');
  const db = fakeDb({ bot_order_requests: [botRow({ razorpay_payment_link_id: st })] });
  const g = gateway({ [`${BOT}_L1`]: 'PENDING' });
  const w = await call('POST', BOT, db, g.deps);
  assert.match(w.body, /please do not pay again/);
  assert.equal(g.made.length, 0);
  g.pages[`${BOT}_L1`] = 'FAILED';
  const r = await call('POST', BOT, db, g.deps);
  assert.equal(r.headers.Location, `https://phonepe.test/${BOT}_L2`);
});

test('PhonePe not answering: no page is opened and nothing is marked', async () => {
  const st = L.buildState(`${BOT}_L1`, NOW - 1000, 'https://phonepe.test/old');
  const db = fakeDb({ bot_order_requests: [botRow({ razorpay_payment_link_id: st })] });
  const g = gateway();
  g.deps.getOrderStatus = async () => ({ ok: false, status: 500, data: {} });
  assert.equal((await call('POST', BOT, db, g.deps)).statusCode, 503);
  assert.equal(g.made.length, 0);
  assert.equal(db.tables.bot_order_requests[0].payment_status, 'created');
});

test('paid: the webhook, the return and the poll together move the order once', async () => {
  const st = L.buildState(`${BOT}_L1`, NOW - 60000, 'https://phonepe.test/1');
  const db = fakeDb({ bot_order_requests: [botRow({ razorpay_payment_link_id: st })] });
  const g = gateway({ [`${BOT}_L1`]: 'COMPLETED' }); g.deps.amount = 45000;
  const [back] = await Promise.all([
    call('GET', BOT, db, g.deps, 1),
    L.settleByPage(db, `${BOT}_L1`, g.deps),
    pollPaymentStatuses(db, { now: NOW, fetchLinkStatus: (id) => L.fetchLinkStatus(id, g.deps), settleBotPayment: (d, r) => settleBotPayment(d, r, g.deps) }),
  ]);
  assert.match(back.body, /Payment received/);
  assert.deepEqual(g.pushed, [BOT]);
  assert.equal(g.said.filter(([to]) => to === '9800000000').length, 1);
  assert.equal(db.tables.bot_order_requests[0].payment_status, 'paid');
  assert.match((await call('POST', BOT, db, g.deps)).body, /Payment received/);
});

test('less money than due is never marked paid; the owner is told', async () => {
  const st = L.buildState(`${BOT}_L1`, NOW - 60000, 'u');
  const db = fakeDb({ bot_order_requests: [botRow({ razorpay_payment_link_id: st })] });
  const g = gateway({ [`${BOT}_L1`]: 'COMPLETED' }); g.deps.amount = 100;
  await call('GET', BOT, db, g.deps, 1);
  assert.equal(db.tables.bot_order_requests[0].payment_status, 'created');
  assert.equal(g.pushed.length, 0);
  assert.match(g.alerts[0], /Not marked paid/);
});

test('cancelled, expired or already-COD bot orders cannot be paid', async () => {
  for (const [o, re] of [[{ customer_cancelled_at: 'x' }, /cancelled/], [{ created_at: '2026-12-10T00:00:00Z' }, /expired/], [{ order_pushed_id: BOT }, /already confirmed/]]) {
    const db = fakeDb({ bot_order_requests: [botRow(o)] }); const g = gateway();
    for (const m of ['GET', 'POST']) assert.match((await call(m, BOT, db, g.deps)).body, re);
    assert.equal(g.made.length, 0);
  }
});

test('Pay Later: paid once with the real payment id, and the order stays delivered', async () => {
  const db = fakeDb({ orders: [plRow()] });
  const g = gateway(); g.deps.amount = 56900;
  const r = await call('POST', PLO, db, g.deps);
  assert.equal(r.headers.Location, `https://phonepe.test/${PLO}_L1`);
  g.pages[`${PLO}_L1`] = 'COMPLETED';
  await L.settleByPage(db, `${PLO}_L1`, g.deps);
  await L.settleByPage(db, `${PLO}_L1`, g.deps);
  const o = db.tables.orders[0];
  assert.equal(o.razorpay_payment_id, 'OM123');
  assert.equal(o.status, 'delivered');
  assert.equal(o.cart_items[0]._payment.state, 'paid');
  assert.equal(g.alerts.length, 1);
  assert.equal(await L.refundOrderId(PLO, { db }), `${PLO}_L1`);
});

test('an expired Pay Later page changes nothing on the order (webhook)', async () => {
  const db = fakeDb({ orders: [plRow(L.buildState(`${PLO}_L1`, NOW, 'u'))] });
  Module._testDb = db;
  Object.assign(process.env, { PHONEPE_WEBHOOK_USER: 'u', PHONEPE_WEBHOOK_PASS: 'p' });
  const core = require('./phonepe-core'); const real = core.getOrderStatus;
  core.getOrderStatus = async () => ({ ok: true, status: 200, data: { state: 'FAILED' } });
  const before = clone(db.tables.orders[0]);
  const res = await require('../phonepe-webhook').handler({ httpMethod: 'POST', headers: { authorization: 'Basic ' + Buffer.from('u:p').toString('base64') }, body: JSON.stringify({ event: 'checkout.order.failed', payload: { merchantOrderId: `${PLO}_L1`, state: 'FAILED' } }) });
  core.getOrderStatus = real;
  assert.equal(JSON.parse(res.body).state, 'FAILED');
  assert.deepEqual(db.tables.orders[0], before);
});

test('an earlier page paid late: refunds follow the paid page, and a second payment alerts the owner', async () => {
  const db = fakeDb({ orders: [plRow(L.buildState(`${PLO}_L2`, NOW, 'u'))] });
  const g = gateway({ [`${PLO}_L1`]: 'COMPLETED', [`${PLO}_L2`]: 'PENDING' }); g.deps.amount = 56900;
  await L.settleByPage(db, `${PLO}_L1`, g.deps);
  assert.equal(db.tables.orders[0].razorpay_payment_id, 'OM123');
  assert.equal(await L.refundOrderId(PLO, { db }), `${PLO}_L1`);
  g.pages[`${PLO}_L2`] = 'COMPLETED';
  assert.equal((await L.settleByPage(db, `${PLO}_L2`, g.deps)).duplicate, true);
  assert.match(g.alerts.at(-1), /paid twice/);
});

test('refunds: link orders name the paid page, checkout orders their own id, a failed lookup too', async () => {
  const db = fakeDb({ bot_order_requests: [botRow({ payment_status: 'paid', razorpay_payment_link_id: L.buildState(`${BOT}_L2`, 1, 'u') })], orders: [{ razorpay_order_id: 'IC-20261222-AAAAA', cart_items: [{ title: 'x' }] }] });
  assert.equal(await L.refundOrderId(BOT, { db }), `${BOT}_L2`);
  assert.equal(await L.refundOrderId('IC-20261222-AAAAA', { db }), 'IC-20261222-AAAAA');
  assert.equal(await L.refundOrderId(BOT, { db: { from() { throw new Error('down'); } } }), BOT);
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const f of ['phonepe-refund.js', 'phonepe-retry-refunds-background.js', 'utils/phonepe-refund-core.js']) {
    assert.match(read(f), /refundOrderId\(displayId/, f);
    assert.doesNotMatch(read(f), /originalMerchantOrderId: displayId/, f);
  }
});

test('a cancelled bot order paid late is kept out of Orders and the owner is told', async () => {
  process.env.STORE_OWNER_PHONE = '9111111111';
  const row = botRow({ customer_cancelled_at: 'x', status: 'cancelled_by_customer' });
  const g = gateway(); const db = fakeDb({ bot_order_requests: [row] });
  await settleBotPayment(db, clone(row), g.deps);
  delete process.env.STORE_OWNER_PHONE;
  assert.equal(g.pushed.length, 0);
  assert.match(g.said[0][1], /cancelled this order before paying/);
});

test('new links are PhonePe everywhere; old Razorpay links are still checked', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../../..', f), 'utf8');
  for (const f of ['whatsapp-bot.js', 'utils/pay-later-link.js']) assert.doesNotMatch(read(`netlify/functions/${f}`), /createRazorpayPaymentLink/, f);
  assert.match(read('netlify/functions/bot-order-followup-background.js'), /'plink%'/);
  assert.doesNotMatch(read('netlify/functions/utils/pay-later-notify.js'), /Razorpay (payment link|page)/);
  assert.match(read('worker/index.js'), /startsWith\('\/pay\/'\)/);
  assert.match(read('wrangler.toml'), /"\/pay\/\*"/);
  assert.match(read('public/sw.js'), /checkout\|pay\|/);
});

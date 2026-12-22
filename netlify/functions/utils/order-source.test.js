'use strict';
// Where each order came from (owner, 18 Dec 2026: "via google or instagram").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const bindings = require('../../../worker/shims/runtime-bindings');
const S = require('./order-source');
const { breakdown } = require('../admin-order-sources')._test;
const { call } = require('./visitor-log');

const NOW = Date.parse('2026-12-18T12:00:00Z');
const IG = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile Instagram 458.0' };

test('names the source from the last real visit', () => {
  assert.equal(S.nameOf({ r: 'l.instagram.com', t: 'fbclid', a: 'Instagram' }), 'Instagram');
  assert.equal(S.nameOf({ r: '', t: 'fbclid', a: 'Instagram' }), 'Instagram', "Instagram's browser carries Facebook's click tag");
  assert.equal(S.nameOf({ r: '', t: 'utm_source=ig utm_medium=paid utm_campaign=x', a: 'Instagram' }), 'Instagram ads');
  assert.equal(S.nameOf({ r: 'm.facebook.com', t: 'fbclid' }), 'Facebook');
  assert.equal(S.nameOf({ r: 'www.google.com', t: '' }), 'Google search');
  assert.equal(S.nameOf({ r: 'www.google.com', t: 'gclid gad_source' }), 'Google ads');
  assert.equal(S.nameOf({ r: '', t: 'utm_source=chatgpt.com' }), 'ChatGPT');
  for (const bad of [null, undefined, 'x', {}, { r: '<script>', t: {}, a: 'Evil' }]) assert.equal(S.nameOf(bad), S.DIRECT);
});

test('the row kept for an order: no click id, no query string, campaign kept', () => {
  const r = S.describeSource('ic-1', IG, { order_src: { l: { r: 'l.instagram.com', t: 'fbclid utm_campaign=peer', a: 'Instagram', p: '/product/peer/?x=1' }, f: { r: 'www.google.com', t: '' } }, ad_click: 'none' }, NOW);
  assert.deepEqual(r, { order_id: 'IC-1', day: '2026-12-18', at: NOW, src: 'Instagram', campaign: 'peer', landing: '/product/peer/', first_src: 'Google search', device: 'Phone' });
  assert.equal(S.describeSource('IC-2', {}, { ad_click: 'gclid:ABCDEFGH1234' }, NOW).src, 'Google ads', 'only a Google click is known');
  assert.equal(S.describeSource('IC-3', IG, {}, NOW).src, 'Instagram', 'an old checkout page: the browser says Instagram');
  assert.equal(S.describeSource('IC-4', {}, { order_src: { l: { r: 'l.instagram.com' } }, ad_click: 'gclid:ABCDEFGH1234' }, NOW).src, 'Instagram', 'the later visit wins');
});

test('orders from before recording never get a guess', () => {
  assert.equal(S.sourceForOrder({ razorpay_order_id: 'IC-1', ad_click: 'none' }), S.NOT_GOOGLE_ADS);
  assert.equal(S.sourceForOrder({ razorpay_order_id: 'IC-1', ad_click: 'gbraid:ABCDEFGH1234' }), 'Google ads');
  assert.equal(S.sourceForOrder({ razorpay_order_id: 'IC-1' }), S.UNKNOWN);
  assert.equal(S.sourceForOrder({ razorpay_order_id: 'IC-W-20261218-ABCDE' }), 'WhatsApp bot');
});

test('totals: placed orders only, cancelled ones shown as lost', () => {
  const o = (id, status, rs, x) => ({ razorpay_order_id: id, status, amount_paise: rs * 100, created_at: '2026-12-18T10:00:00Z', razorpay_payment_id: 'pay', ad_click: 'none', ...x });
  const b = breakdown([o('IC-A', 'paid', 500), o('IC-B', 'cancelled', 300, { razorpay_payment_id: '' }), o('IC-C', 'delivered', 200), o('IC-D', 'pending_phonepe', 900), o('IC-R-X', 'paid', 100), o('IC-E', 'paid', 100, { source: 'replacement' }), o('IC-A-S2', 'shipped', 0)],
    [{ order_id: 'IC-A', src: 'Instagram', campaign: 'x' }, { order_id: 'IC-B', src: 'Instagram' }]);
  assert.equal(b.total, 3);
  assert.deepEqual(b.sources.map((g) => [g.src, g.orders, g.rs, g.standing, g.online]), [['Instagram', 2, 800, 1, 1], [S.NOT_GOOGLE_ADS, 1, 200, 1, 1]]);
});

test('kept in the store once per order, read back by day or by number; a missing store never breaks an order', async () => {
  const { VisitorLog } = await import('../../../worker/visitor-log.js');
  const db = new DatabaseSync(':memory:');
  const sql = { exec: (q, ...a) => { const s = db.prepare(q); const rows = /^\s*SELECT/i.test(q) ? s.all(...a) : (s.run(...a), []); return { toArray: () => rows }; } };
  const log = new VisitorLog({ storage: { sql } });
  bindings.bindEnv({ VISITOR_LOG: { idFromName: (n) => n, get: () => ({ fetch: (u, i) => log.fetch(new Request(u, i)) }) } });
  try {
    const ig = { order_src: { l: { r: 'l.instagram.com', a: 'Instagram' } } };
    await S.recordOrderSource('IC-9', { headers: IG }, ig);
    await S.recordOrderSource('IC-9', { headers: {} }, { order_src: { l: { r: 'www.google.com' } } });   // the second save of the same order
    const got = await call({ op: 'origins', ids: ['IC-9', 'IC-NONE'] });
    assert.deepEqual(got.rows.map((r) => [r.order_id, r.src]), [['IC-9', 'Instagram']]);
    assert.equal((await call({ op: 'origins', from: '2020-01-01', to: '2099-01-01' })).rows.length, 1);
  } finally { bindings.bindEnv(null); }
  await S.recordOrderSource('IC-10', { headers: {} }, {});
});

test('every way of ordering on the site sends and saves the source', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../../..', f), 'utf8');
  assert.equal(read('public/checkout/index.html').split('iacOrderSource()').length - 1, 2);   // COD and PhonePe (Razorpay off since 22 Dec 2026)
  for (const [f, n] of [['cod-order.js', 1], ['phonepe-create-order.js', 1], ['verify-payment.js', 2]]) assert.equal(read(`netlify/functions/${f}`).split('recordOrderSource(').length - 1, n, f);
});

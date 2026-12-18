'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PL = require('./pay-later');
const O = require('./pay-later-offer');
const { _test: job } = require('../pay-later-offer-scheduled');
const { _test: link } = require('../pay-later-offer');

const NOW = Date.parse('2026-12-21T06:00:00Z'); // 11:30 IST
const ago = (h) => new Date(NOW - h * 3600000).toISOString();
const row = (o = {}) => ({ id: 'a1', customer_name: 'Asha Khan', customer_email: 'asha.khan@gmail.com', customer_phone: '9811122233', status: 'open', last_seen_at: ago(50), ...o });

function memStore() {
  const m = new Map();
  return { m, async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; }, async setJSON(k, v) { m.set(k, JSON.stringify(v)); }, async delete(k) { m.delete(k); } };
}
const priced = [{ slug: 'verity', title: 'Verity', qty: 1, price: 299, img: 'https://inkandchai.in/i/verity.webp' }, { slug: 'it-ends-with-us', title: 'It Ends with Us', qty: 2, price: 150 }];
const cfgOn = { enabled: true, everyone: false, items: [], allow: [], abandoned: { on: true, max_rs: 1500 } };
const db = { from: () => ({ select() { return this; }, eq() { return this; }, async maybeSingle() { return { data: { cart_items: [{ slug: 'verity' }] }, error: null }; } }) };
const deps = (o = {}) => ({
  now: NOW, db, store: memStore(), readConfig: async () => cfgOn,
  loadLeads: async () => O.pickLeads([row()], [], { now: NOW }),
  optedOutPhoneSet: async () => new Set(), unsubscribedHashes: async () => new Set(),
  resolveCartPrices: async () => ({ cart: priced, subtotal: 599, dropped: [] }), orderShipping: () => 0,
  codGate: async () => ({ blocked: false }),
  sendTemplate: async () => ({ ok: true }), sendOfferEmail: async () => ({ sent: true }), ...o,
});

test('only people who left 48 hours ago and have not ordered since', () => {
  const pick = (rows, orders = []) => O.pickLeads(rows, orders, { now: NOW }).leads.map((l) => l.id);
  assert.deepEqual(pick([row()]), ['a1']);
  assert.deepEqual(pick([row({ last_seen_at: ago(47) })]), []);
  assert.deepEqual(pick([row({ last_seen_at: ago(90) })]), []);
  assert.deepEqual(pick([row({ status: 'converted' })]), []);
  // ordered since, matched by phone or by email, whatever the number looks like
  assert.deepEqual(pick([row()], [{ customer_phone: '+91 98111 22233', customer_email: '', created_at: ago(10) }]), []);
  assert.deepEqual(pick([row()], [{ customer_phone: '9000000001', customer_email: 'Asha.Khan@gmail.com', created_at: ago(49) }]), []);
  // an old order does not count
  assert.deepEqual(pick([row()], [{ customer_phone: '9811122233', created_at: ago(99) }]), ['a1']);
});

test('someone back at checkout since then is left alone; one offer per phone', () => {
  const r = O.pickLeads([row(), row({ id: 'a2', last_seen_at: ago(2) })], [], { now: NOW });
  assert.deepEqual(r.leads, []);
  const two = O.pickLeads([row({ last_seen_at: ago(60) }), row({ id: 'a2', last_seen_at: ago(50) })], [], { now: NOW });
  assert.deepEqual(two.leads.map((l) => l.id), ['a2']);
});

test('foreign numbers and junk get nothing', () => {
  assert.equal(O.pickLeads([row({ customer_phone: '+14155550123' }), row({ customer_phone: '6502530000' })], [], { now: NOW }).leads.length, 0);
});

test('an offer covers exactly the books left, no more copies', () => {
  const offer = O.buildOffer(priced, 599, { now: NOW });
  assert.equal(O.matchCart(offer, priced), 'all');
  assert.equal(O.matchCart(offer, [{ slug: 'verity', qty: 1 }]), 'all');
  assert.equal(O.matchCart(offer, [{ slug: '/product/verity/', qty: 1 }]), 'all');
  assert.equal(O.matchCart(offer, [{ slug: 'verity', qty: 2 }]), 'some');
  assert.equal(O.matchCart(offer, [{ slug: 'verity', qty: 1 }, { slug: 'verity', qty: 1 }]), 'some');
  assert.equal(O.matchCart(offer, [{ slug: 'verity' }, { slug: 'ulysses' }]), 'some');
  assert.equal(O.matchCart(offer, [{ slug: 'ulysses' }]), 'none');
  assert.equal(O.matchCart(null, priced), 'none');
});

test('an offer ends after 7 days, and after one order', async () => {
  const store = memStore();
  const offer = O.buildOffer(priced, 599, { now: NOW });
  await O.saveOffer('9811122233', offer, { store });
  assert.ok(await O.activeOffer('+91 98111-22233', { store, now: NOW }));
  assert.equal(await O.activeOffer('9811122234', { store, now: NOW }), null);
  assert.equal(await O.activeOffer('9811122233', { store, now: NOW + 8 * 86400000 }), null);
  await O.markUsed('9811122233', 'IC-1', { store, now: NOW });
  assert.equal(await O.activeOffer('9811122233', { store, now: NOW }), null);
  assert.equal((await O.offerByToken(offer.token, { store })).used.order_id, 'IC-1');
  assert.equal(await O.offerByToken('not-a-token', { store }), null);
});

test('a run sends WhatsApp and email once, and never again', async () => {
  const d = deps();
  const sent = [];
  d.sendTemplate = async (to, params, token) => { sent.push({ to, params, token }); return { ok: true }; };
  const first = await job.run({ dryRun: false }, d);
  assert.equal(first.offered.length, 1);
  assert.deepEqual(sent[0].params, ['Asha', 'Verity and 1 more book', '₹599', '28 December']);
  assert.ok(await O.offerByToken(sent[0].token, { store: d.store }));
  assert.equal((await O.readLog({ store: d.store })).length, 1);
  const again = await job.run({ dryRun: false }, d);
  assert.equal(again.offered.length, 0);
  assert.equal(again.skipped['already offered'], 1);
  assert.equal(sent.length, 1);
});

test('switched off, or at night: nothing is sent', async () => {
  for (const o of [
    { readConfig: async () => ({ ...cfgOn, abandoned: { on: false, max_rs: 1500 } }) },
    { readConfig: async () => ({ ...cfgOn, enabled: false }) },
    { now: Date.parse('2026-12-21T17:00:00Z') },
  ]) {
    const d = deps({ ...o, sendTemplate: async () => assert.fail('sent'), sendOfferEmail: async () => assert.fail('sent') });
    const r = await job.run({ dryRun: false }, d);
    assert.ok(r.idle); assert.equal(d.store.m.size, 0);
  }
});

test('a preview saves and sends nothing, even while switched off', async () => {
  const d = deps({ readConfig: async () => ({ ...cfgOn, abandoned: { on: false, max_rs: 1500 } }), sendTemplate: async () => assert.fail('sent'), sendOfferEmail: async () => assert.fail('sent') });
  const r = await job.run({ dryRun: true }, d);
  assert.equal(r.offered.length, 1); assert.equal(d.store.m.size, 0);
});

test('template not approved yet: email still goes; nothing delivered: no offer is kept', async () => {
  const bad = async () => ({ ok: false, data: { error: { code: 132001 } } });
  const d = deps({ sendTemplate: bad });
  const r = await job.run({ dryRun: false }, d);
  assert.match(r.whatsapp, /not approved/);
  assert.deepEqual([r.offered[0].whatsapp, r.offered[0].email], [false, true]);
  const d2 = deps({ sendTemplate: bad, sendOfferEmail: async () => ({ sent: false }) });
  const r2 = await job.run({ dryRun: false }, d2);
  assert.equal(r2.failed.length, 1); assert.equal(d2.store.m.size, 0);
});

test('STOP and unsubscribe are respected; an unreadable list stops the run', async () => {
  const U = require('./email-unsub');
  const d = deps({ optedOutPhoneSet: async () => new Set(['9811122233']), unsubscribedHashes: async () => new Set([U.hashEmail('asha.khan@gmail.com')]), sendTemplate: async () => assert.fail('sent') });
  const r = await job.run({ dryRun: false }, d);
  assert.equal(r.skipped['asked us to stop messages'], 1);
  await assert.rejects(job.run({ dryRun: false }, deps({ optedOutPhoneSet: async () => { throw new Error('down'); } })));
});

test('sold out, over the limit, or COD-blocked customers get no offer', async () => {
  const none = async (o) => { const r = await job.run({ dryRun: false }, deps(o)); assert.equal(r.offered.length, 0); return Object.keys(r.skipped)[0]; };
  assert.match(await none({ resolveCartPrices: async () => ({ cart: [{ ...priced[0], _sold_out: true }], subtotal: 299, dropped: [] }) }), /sold out/);
  assert.match(await none({ resolveCartPrices: async () => ({ cart: priced, subtotal: 2000, dropped: [] }) }), /limit/);
  assert.match(await none({ codGate: async () => ({ blocked: true }) }), /blocked/);
});

test('typed names and pictures cannot carry a link or markup into a message', () => {
  assert.equal(O.firstName('www.evil.com Asha'), 'there');
  assert.equal(O.firstName('<b>Asha</b>'), 'there');
  assert.equal(O.firstName('आशा खान'), 'आशा');
  assert.equal(O.safeImg('"><script>'), '');
  assert.equal(O.safeImg('javascript:alert(1)'), '');
  assert.equal(O.safeImg('https://cdn.shopify.com/a/b.jpg?v=1'), 'https://cdn.shopify.com/a/b.jpg?v=1');
  assert.equal(O.safeImg('/images/a.webp'), '/images/a.webp');
});

test('the link returns the books but nothing about the person', async () => {
  const offer = { ...O.buildOffer(priced, 599, {}), phone_end: '2233', name: 'Asha' };
  const r = await link.handle({ httpMethod: 'GET', queryStringParameters: { t: offer.token } }, { offerByToken: async () => offer, config: async () => cfgOn, supabase: {}, resolveCartPrices: async (c) => ({ cart: c.map((i) => ({ ...i, price: 100 })), dropped: [] }) });
  const b = JSON.parse(r.body);
  assert.equal(b.items.length, 2); assert.equal(b.active, true); assert.equal(b.phone_end, '2233');
  assert.doesNotMatch(r.body, /Asha|98111/);
});

test('settings: the other Pay Later switches keep the offer setting, and the limit is checked', async () => {
  const src = fs.readFileSync(path.join(__dirname, 'pay-later.js'), 'utf8');
  assert.match(src, /abandoned: abandonedOf\(next\)/);
  await assert.rejects(PL.setAbandoned({ max_rs: 5 }));
});

test('the WhatsApp text has four variables and never asks for details in chat', () => {
  assert.deepEqual([...new Set(O.TEMPLATE_TEXT.match(/\{\{\d\}\}/g))], ['{{1}}', '{{2}}', '{{3}}', '{{4}}']);
  assert.ok(O.TEMPLATE_TEXT.length < 1024);
  assert.equal(O.templateParams('Asha', O.buildOffer(priced, 599, {})).length, 4);
});

test('the job is registered in all three places', () => {
  const root = path.join(__dirname, '../../..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const cron = /\[functions\."pay-later-offer-scheduled"\]\s+schedule = "([^"]+)"/.exec(read('jobs.toml'))[1];
  assert.ok(read('wrangler.toml').includes(`"${cron}"`));
  assert.ok(read('worker/scheduled-jobs.mjs').includes("'pay-later-offer-scheduled'"));
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('./cod-fake-address');
const risk = require('./cod-risk');
const R = require('./address-risk');
const checkout = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../public/checkout/index.html'), 'utf8');

const BOOK = { slug: 'atomic-habits', title: 'Atomic Habits', qty: 1 };
const PLACES = ['Station Road', 'Gandhi Nagar', 'Civil Lines', 'Kharadi Bypass', 'Ram Vihar Colony', 'Shivaji Chowk', 'Lake View Apartment', 'Model Town', 'Sadar Bazar', 'Near Masjid Gali'];
const model = R.buildModel(Array.from({ length: 400 }, (_, i) => `House ${i} ${PLACES[i % 10]}, Pune, Maharashtra, 4110${10 + (i % 40)}`));
const none = async () => ({ blocked: false });
const base = () => {
  const log = [];
  return { log, store: { get: async () => null }, codBlockedForCustomer: none, findDuplicate: async () => ({ duplicate: false }), model, pins: model.pins,
    deliveredBefore: async () => false, googleVerdict: async () => null, remember: async (e) => { log.push(e); } };
};
const gate = (address, deps, extra = {}) => risk.codGate({}, { cart: [BOOK], phone: '9000000001', address, mode: 'cod', ...extra }, deps);

test('no real address, a bare house number or made-up words: no full COD, 10% now stays open', async () => {
  for (const [address, kind] of [
    ['House, Kolkata, West Bengal, 700001', 'missing'], ['Kolkata, Kolkata, West Bengal, 700001', 'missing'],
    ['113, Kanpur, Uttar Pradesh, 208001', 'tiny'], ['Jdhfhdjdidjjdhdud, Pune, Maharashtra, 411014', 'made_up'],
  ]) {
    const d = base();
    const g = await gate(address, d);
    assert.equal(g.blocked, true, address);
    assert.equal(g.fake, kind, address);
    assert.equal(g.code, 'cod_weak_address', 'the code the checkout already knows');
    assert.equal(g.partial_ok, true);
    assert.ok(!/address/i.test(g.message), 'never tells the customer it is the address');
    assert.equal(d.log.length, 1);
    assert.equal((await gate(address, base(), { mode: 'partial' })).blocked, false, 'partial COD is open');
  }
  assert.ok(checkout.includes("g.code === 'cod_weak_address'"));
});

test('real addresses pass, also a place name without a house number (owner switched that rule off)', async () => {
  for (const a of ['Flat 4B Sunrise Towers, Kharadi, Pune, Maharashtra, 411014', 'Kharadi, Pune, Maharashtra, 411014', 'Near Masjid Gali, Aligarh, Uttar Pradesh, 202001',
    'B-12 Lane 3, Kanpur, Uttar Pradesh, 208001', 'Danjasdhar near Gandhi school, Jammu, Jammu and Kashmir, 180001', '']) {
    assert.equal((await gate(a, base())).blocked, false, a);
  }
});

test('a customer with a delivered order is never stopped; the switch turns it off', async () => {
  const a = 'House, Kolkata, West Bengal, 700001';
  assert.equal((await gate(a, { ...base(), deliveredBefore: async () => true })).blocked, false);
  assert.equal((await gate(a, { ...base(), store: { get: async (k) => (k === F.RULE_KEY ? { on: false } : null) } })).blocked, false);
  assert.equal(F.cleanRule(null).on, true, 'on unless switched off');
});

test('fails open: storage down, or no model', async () => {
  const a = 'House, Kolkata, West Bengal, 700001';
  assert.equal((await gate(a, { ...base(), store: { get: async () => { throw new Error('kv down'); } } })).blocked, false);
  assert.equal((await gate('Jdhfhdjdidjjdhdud, Pune, Maharashtra, 411014', { ...base(), model: null })).blocked, false);
});

test('Google stops nobody until switched on; then only a short address where short is unusual', async () => {
  const bad = { googleVerdict: async () => 'bad', fakeRule: F.cleanRule({ google: true }) };
  assert.equal((await gate('Kharadi, Pune, Maharashtra, 411014', { ...base(), googleVerdict: async () => 'bad' })).blocked, false, 'off by default');
  const short = 'Kharadi, Pune, Maharashtra, 411014';
  assert.equal((await gate(short, { ...base(), ...bad })).fake, 'google');
  assert.equal((await gate(short, { ...base(), ...bad, googleVerdict: async () => 'review' })).blocked, false);
  assert.equal((await gate(short, { ...base(), ...bad, model: { ...model, pins: { 411014: [10, 6] } } })).blocked, false, 'short is normal there');
  assert.equal((await gate('House 9 Kharadi, Pune, Maharashtra, 411014', { ...base(), ...bad })).blocked, false);
  delete process.env.GOOGLE_MAPS_API_KEY;
  assert.equal(await F.googleVerdict(short), null, 'no key: Google is not asked');
});

test('the log: one record per customer, address and day, kept 45 days, only for calls with a cart', async () => {
  const puts = [];
  const store = { setJSON: async (k, v, o) => { puts.push([k, v, o]); } };
  const now = Date.parse('2026-12-29T20:00:00Z');
  const e = { phone: '+91 90000 00001', address: 'House, Kolkata, West Bengal, 700001', kind: 'missing', why: 'x' };
  await F.remember(e, { store, now });
  await F.remember(e, { store, now: now + 60e3 });
  assert.equal(puts[0][0], puts[1][0]);
  assert.ok(puts[0][0].startsWith('2026-12-30/'), 'India date');
  assert.equal(puts[0][1].phone, '9000000001');
  assert.equal(puts[0][2].ttl, 45 * 86400);
  const d = base();
  assert.equal((await gate(e.address, d, { cart: [] })).blocked, true);
  assert.equal(d.log.length, 0);
});

test('what a stopped customer did next', () => {
  const at = '2026-12-29T10:00:00Z';
  const e = { at, phone: '9000000001' };
  const o = (x) => ({ customer_phone: '9000000001', created_at: '2026-12-29T10:05:00Z', status: 'paid', razorpay_order_id: 'IC-1', ...x });
  assert.equal(F.outcome(e, [o({ razorpay_payment_id: 'p', pay_mode: 'partial_cod' })]).did, 'paid_part');
  assert.equal(F.outcome(e, [o({ razorpay_payment_id: 'p' })]).did, 'paid_online');
  assert.equal(F.outcome(e, [o({ status: 'cod_pending' })]).did, 'cod');
  assert.equal(F.outcome(e, [o({ status: 'cancelled', cancellation_reason: 'payment_failed' })]).did, 'payment_not_finished');
  assert.equal(F.outcome(e, [o({ created_at: '2026-12-28T10:00:00Z' })]).did, 'none', 'an older order does not count');
  assert.equal(F.outcome(e, [o({ customer_phone: '9000000002' })]).did, 'none');
});

test('the owner list joins later orders and shows the newest first', async () => {
  const rows = { '2026-12-28/a': { at: '2026-12-28T10:00:00Z', phone: '9000000001', address: 'House', kind: 'missing' }, '2026-12-29/b': { at: '2026-12-29T10:00:00Z', phone: '9000000002', address: '113', kind: 'tiny' } };
  const store = { list: async () => ({ blobs: Object.keys(rows).map((key) => ({ key })) }), get: async (k) => rows[k] };
  const q = {};
  for (const m of ['select', 'in', 'gte', 'order']) q[m] = () => q;
  q.limit = async () => ({ data: [{ customer_phone: '9000000002', created_at: '2026-12-29T10:03:00Z', status: 'paid', razorpay_payment_id: 'p', razorpay_order_id: 'IC-2', pay_mode: 'partial_cod' }], error: null });
  const r = await F.recent({ from: () => q }, { store });
  assert.equal(r.total, 2);
  assert.deepEqual(r.rows.map((x) => [x.phone, x.did, x.order]), [['9000000002', 'paid_part', 'IC-2'], ['9000000001', 'none', null]]);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('./returned-address');
const risk = require('./cod-risk');

const ev = (t, code, message) => ({ event_time: t, status_code: code, message });
const OUT = ev('2026-12-10 10:00', 'OFD', 'Out for Delivery');
// XpressBees lists newest first, every failure twice, and the way back at the end.
const back = [ev('2026-12-15 10:00', 'RT-DL', 'RTO Delivered'), ev('2026-12-14 10:00', 'RT-IT', 'Out for Delivery'), ev('2026-12-12 10:00', 'RT-IT', 'Return To Origin')];
const hist = (...e) => [...back, ...e.reverse(), ev('2026-12-08 00:05', 'RT', 'Out for Pickup'), ev('2026-12-08 18:00', 'IT', 'Pick up done')];

test('scan history: attempts counted once, the pickup and the way back left out', () => {
  const f = L.scanFacts(hist(OUT, ev('2026-12-10 13:00', 'EX', 'Customer Refused To Accept'), ev('2026-12-10 13:00', 'EX', 'Customer Refused To Accept')));
  assert.deepEqual(f, { n: 1, o: 1, r: '2026-12-10 13:00', c: 0, a: 0, q: 0 });
  assert.equal(L.scanFacts([]), 0);
  assert.equal(L.scanFacts(null), 0);
});

test('whose fault: the courier only when nobody really tried', () => {
  const v = (h, order = {}) => L.verdict(order, L.scanFacts(h));
  assert.equal(v(hist(OUT, ev('2026-12-10 13:00', 'EX', 'Customer Refused To Accept'))), 'customer');
  assert.equal(v(hist(OUT, ev('2026-12-10 13:00', 'EX', 'Customer not available'))), 'customer');
  assert.equal(v(hist(OUT, ev('2026-12-10 13:00', 'EX', 'Wrong Pincode'))), 'customer');
  assert.equal(v(hist(OUT, ev('2026-12-10 20:00', 'EX', 'Door step delivery not attempted'))), 'courier');
  assert.equal(v(hist(OUT, ev('2026-12-10 20:00', 'EX', 'Long Pincode'))), 'courier');
  assert.equal(v(hist(OUT, ev('2026-12-10 20:00', 'EX', 'Door step delivery not attempted'), ev('2026-12-11 13:00', 'EX', 'Customer Refused To Accept'))), 'customer');
  assert.equal(v(hist(), { tracking_id: '143449611111111' }), 'courier', 'turned back without going out once');
  assert.equal(v(hist(), { tracking_id: '7D100000001' }), 'unknown', 'another courier: maybe a wording we do not know');
  assert.equal(v(hist(OUT, ev('2026-12-10 10:04', 'EX', 'Customer not available'))), 'courier', 'marked failed four minutes after leaving');
  assert.equal(v([]), 'unknown');
});

test('the customer said nobody came: believed, unless they refused a later attempt', () => {
  const nobody = { delivery_failed_choice: 'want', delivery_failed_reason: 'nobody_came', delivery_failed_answered_at: '2026-12-10T12:00:00Z' };   // 17:30 IST
  const refused = (t) => L.scanFacts(hist(OUT, ev(t, 'EX', 'Customer Refused To Accept')));
  assert.equal(L.verdict(nobody, refused('2026-12-10 13:00')), 'courier', 'the courier wrote "refused", the customer says nobody came');
  assert.equal(L.verdict(nobody, refused('2026-12-11 13:00')), 'customer');
  assert.equal(L.verdict(nobody, 0), 'courier');
  assert.equal(L.verdict({ ...nobody, delivery_failed_choice: 'cancel' }, 0), 'customer');
});

test('same address: the same door or the same person, never just the same area', () => {
  const k = (a, n) => L.addressKey(a, n);
  const home = k('H.No 42, Bluebird Enclave, Marigold Road, Pune, Maharashtra, 411099', 'Test Buyer');
  assert.equal(L.sameAddress(home, k('42 bluebird enclave marigold, Pune, Maharashtra, 411099', 'Someone Else')), true);
  assert.equal(L.sameAddress(home, k('43 Bluebird Enclave, Marigold Road, Pune, Maharashtra, 411099', 'Someone Else')), false, 'next door');
  assert.equal(L.sameAddress(home, k('Bluebird Enclave, Pune, Maharashtra, 411099', 'Someone Else')), false, 'no number: could be anyone there');
  assert.equal(L.sameAddress(home, k('Near clock tower, Pune, Maharashtra, 411099', 'test  BUYER')), true, 'same full name, same pincode');
  assert.equal(L.sameAddress(home, k('42 Bluebird Enclave, Marigold Road, Pune, Maharashtra, 411098', 'Test Buyer')), false, 'another pincode');
  assert.equal(L.sameAddress(k('Rampur, Nashik, Maharashtra, 422099', 'A'), k('Rampur, Nashik, Maharashtra, 422099', 'B')), false, 'a village');
  assert.ok(!JSON.stringify(home).includes('bluebird'), 'no readable address is stored');
});

const row = (id, o = {}) => ({ razorpay_order_id: id, created_at: '2026-12-01T00:00:00Z', customer_name: 'Test Buyer', customer_address: '42 Bluebird Enclave Marigold Road, Pune, Maharashtra, 411099', tracking_id: null, razorpay_payment_id: null, ...o });
const memory = (init = {}) => { const m = { ...init }; return { m, get: async (k) => m[k] ?? null, setJSON: async (k, v) => { m[k] = v; } }; };
const listDb = (rows) => ({ from: () => { const b = { select: () => b, eq: () => b, order: () => b, ilike: () => b, limit: async () => ({ data: rows, error: null }), range: async (a) => ({ data: a ? [] : rows, error: null }) }; return b; } });
const deps = (rows, extra = {}) => { const calls = []; return { calls, db: listDb(rows), store: memory(), courierFor: (a) => (/^1434/.test(a) ? 'xpressbees' : 'nimbuspost'), sleep: async (ms) => { calls.push(ms); },
  xbTrack: async (awb) => { calls.push(awb); return { history: hist(OUT, ev('2026-12-10 13:00', 'EX', 'Customer Refused To Accept')) }; }, ...extra }; };

test('the nightly read: new parcels looked up once, prepaid returns left out, courier returns forgotten', async () => {
  const d = deps([row('A', { tracking_id: '14341' }), row('B', { tracking_id: '99' }), row('C', { razorpay_payment_id: 'pay_1' }), row('D', { razorpay_payment_id: 'pay_2', pay_mode: 'partial_cod' })]);
  await L.noteNdrs([{ awb: '99', event_date: '2026-12-10', remark: 'Door step delivery not attempted', attempts: 1 }], { store: d.store });
  const out = await L.run(d);
  assert.ok(!d.calls.includes('99'), 'NimbusPost keeps no history: never asked');
  assert.deepEqual([out.returned, out.customer, out.courier, out.unknown, out.addresses], [3, 1, 1, 1, 2]);
  assert.ok(d.calls.some((c) => c >= 1000), 'waits between XpressBees lookups');
  assert.deepEqual(d.store.m.index.courier, ['B']);
  assert.deepEqual(d.store.m.index.pins['411099'].map((e) => e[0]), ['A', 'D']);
  d.calls.length = 0;
  await L.run(d);
  assert.equal(d.calls.length, 0, 'nothing looked up twice');
});

test('XpressBees blocks us: stop at once, keep the rest for tomorrow; a dry run looks nothing up and saves nothing', async () => {
  let n = 0;
  const rows = [1, 2, 3].map((i) => row(`A${i}`, { tracking_id: `1434${i}` }));
  const d = deps(rows, { xbTrack: async () => { n += 1; throw new Error('XpressBees returned a web page (HTTP 403) instead of an API response'); } });
  const out = await L.run(d);
  assert.equal(n, 1);
  assert.equal(out.left, 3);
  assert.deepEqual(d.store.m.scans, {}, 'not written down as "no history"');
  const dry = deps(rows);
  await L.run(dry, { dryRun: true });
  assert.deepEqual([dry.calls.length, Object.keys(dry.store.m).length], [0, 0]);
});

const ADDRESS = '42 Bluebird Enclave Marigold Road, Pune, Maharashtra, 411099';
const index = L.buildIndex([row('IC-1')], {});
const gate = (delivered, extra = {}, args = {}) => risk.codGate(listDb(delivered), { cart: [{ slug: 'x', title: 'X', qty: 1 }], phone: '9000000002', name: 'New Name', address: ADDRESS, ...args },
  { store: { get: async () => null }, codBlockedForCustomer: async () => ({ blocked: false }), findDuplicate: async () => ({ duplicate: false }), model: null, pins: null, deliveredBefore: async () => false, googleVerdict: async () => null, remember: async () => {}, index, ...extra });

test('checkout: a returned address gets no full COD, 10% now stays open', async () => {
  const g = await gate([]);
  assert.deepEqual([g.blocked, g.code, g.partial_ok, g.fake], [true, 'cod_weak_address', true, 'returned']);
  assert.ok(!/address|return/i.test(g.message));
  assert.equal((await gate([], {}, { mode: 'partial' })).blocked, false);
  assert.equal((await gate([{ customer_name: 'X', customer_address: ADDRESS }])).blocked, false, 'something was delivered there');
  assert.equal((await gate([], { index: null })).blocked, false, 'index unreadable: open');
  assert.equal((await gate([], { fakeRule: { on: false } })).blocked, false, 'switched off');
  assert.equal((await gate([], { deliveredBefore: async () => true })).blocked, false, 'a customer with a delivered order');
});

test('phone rule: a return the courier caused is not held against the customer, any other still is', async () => {
  const db = (rows) => { const b = { select: () => b, eq: () => b, or: () => b, order: () => b, limit: async () => ({ data: rows, error: null }) }; return { from: () => b }; };
  const check = (rows, ids) => risk.codBlockedForCustomer(db(rows), { phone: '9000000003' }, { courierFaultIds: async () => new Set(ids) });
  assert.equal((await check([row('A')], ['A'])).blocked, false);
  assert.equal((await check([row('A'), row('B')], ['A'])).rtoCount, 1);
  assert.equal((await check([row('A')], [])).blocked, true);
});

test('NDR remarks are noted while the parcel is out, and decide once it is back', () => {
  const now = Date.parse('2026-12-29T06:00:00Z');
  const ndr = (o) => ({ awb: 'NP1', event_date: '2026-12-28', remark: 'Consignee unavailable', attempts: 1, ai: null, ...o });
  const v = (...rows) => L.verdict({ tracking_id: 'NP1' }, 0, rows.reduce((m, r) => L.addNotes(m, [r], now), {}).NP1);
  assert.equal(v(ndr()), 'customer');
  assert.equal(v(ndr({ remark: 'Delivery not attempted, vehicle breakdown' })), 'courier');
  assert.equal(v(ndr({ remark: 'Delivery not attempted' }), ndr({ event_date: '2026-12-29', remark: 'Consignee refused to accept' })), 'customer');
  assert.equal(v(ndr({ ai: { reason: 'customer_unavailable', wants: 'deliver', summary: 'Customer reported that nobody came for delivery.' } })), 'courier', 'the customer wrote that nobody came');
  assert.equal(v(ndr({ remark: 'Consignee refused to accept', ai: { reason: 'refused', wants: 'deliver', summary: 'Customer wants the order but no one came.' } })), 'courier', 'the customer denies refusing');
  assert.equal(v(ndr({ ai: { reason: 'customer_unavailable', wants: 'deliver', summary: 'Customer was unavailable for delivery.' } })), 'customer');
  assert.equal(v(ndr({ remark: 'Exception', ai: { reason: 'courier_issue', wants: 'unclear', summary: 'Vehicle breakdown.' } })), 'courier');
  assert.equal(v(ndr({ remark: 'Delivery not attempted', ai: { reason: 'courier_issue', wants: 'cancel' } })), 'customer', 'wrote to cancel');
  assert.equal(L.verdict({ delivery_failed_reason: 'nobody_came', delivery_failed_answered_at: '2026-12-28T12:00:00Z' }, 0, L.addNotes({}, [ndr({ event_date: '2026-12-29', remark: 'Consignee refused to accept' })], now).NP1), 'customer', 'refused the next day');
  assert.deepEqual(Object.keys(L.addNotes({ old: { t: '2026-08-01' }, NP2: { t: '2026-12-01' } }, [], now)), ['NP2'], 'dropped after 120 days');
});

test('a failure to note never stops the NDR job', async () => {
  assert.equal(await L.noteNdrs([{ awb: 'NP1' }], { store: { get: async () => { throw new Error('kv down'); } } }), null);
});

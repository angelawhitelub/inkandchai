'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const N = require('./ndr-manager');
const fn = require('../ndr-manager');

const NOW = Date.parse('2026-12-03T06:30:00Z');          // 12:00 IST, 3 Dec
const ndr = (o = {}) => ({ awb_number: '143449611670124', event_date: '2026-12-02', courier_remarks: 'Customer not available', total_attempts: '1', ...o });
const order = (o = {}) => ({ id: 'u1', razorpay_order_id: 'IC-1', status: 'out_for_delivery', customer_name: 'Asha Rao', customer_phone: '+91 98111 22233', tracking_id: '143449611670124', ...o });

test('courier remarks are read into reasons without the AI', () => {
  assert.equal(N.ruleReason('Customer Refused To Accept'), 'refused');
  assert.equal(N.ruleReason('Customer denied OTP based delivery'), 'otp_issue');
  assert.equal(N.ruleReason('Shipment Misroute'), 'courier_issue');
  assert.equal(N.ruleReason('Consignee address incomplete'), 'address_issue');
  assert.equal(N.ruleReason('Door locked'), 'customer_unavailable');
  assert.equal(N.ruleReason('Customer asked for future delivery'), 'future_delivery');
  assert.equal(N.ruleReason('zzz'), 'other');
});

test('no action: cancelled, said cancel, refused, too many attempts, no order', () => {
  assert.equal(N.decide({ ndr: ndr(), order: null, now: NOW }).action, null);
  assert.equal(N.decide({ ndr: ndr(), order: order({ status: 'cancelled' }), now: NOW }).action, null);
  assert.equal(N.decide({ ndr: ndr(), order: order({ delivery_failed_choice: 'cancel' }), now: NOW }).action, null);
  assert.equal(N.decide({ ndr: ndr({ courier_remarks: 'Customer Refused To Accept' }), order: order(), now: NOW }).action, null);
  assert.equal(N.decide({ ndr: ndr({ total_attempts: '3' }), order: order(), now: NOW }).action, null);
  assert.equal(N.decide({ ndr: ndr(), order: order({ cancellation_requested_at: '2026-12-02T00:00:00Z' }), now: NOW }).action, null);
});

test('alternate number from the WhatsApp answer → change_phone; own number is ignored', () => {
  const d = N.decide({ ndr: ndr(), order: order({ delivery_failed_choice: 'want', delivery_failed_reason: 'nobody_came', delivery_failed_alt_phone: '9876543210' }), now: NOW });
  assert.deepEqual([d.action, d.data, d.auto], ['change_phone', { phone: '9876543210' }, true]);
  const same = N.decide({ ndr: ndr(), order: order({ delivery_failed_choice: 'want', delivery_failed_alt_phone: '9811122233' }), now: NOW });
  assert.equal(same.action, 're-attempt');
});

test('customer date: within 7 days → that day; past → tomorrow; far → owner', () => {
  const on = (date) => N.decide({ ndr: ndr(), order: order({ delivery_failed_choice: 'want', delivery_failed_reason: 'future_delivery', delivery_failed_future_date: date }), now: NOW });
  assert.deepEqual(on('2026-12-06').data, { re_attempt_date: '2026-12-06' });
  assert.deepEqual(on('2026-12-01').data, { re_attempt_date: '2026-12-04' });
  const far = on('2026-12-20');
  assert.equal(far.action, null); assert.equal(far.needs_owner, true);
  // Their own words ("next week") are not a date: falls back to re-attempt tomorrow as they want it.
  assert.deepEqual(on('next week').data, { re_attempt_date: '2026-12-04' });
});

test('AI date and phone are used only when the structured answers are empty', () => {
  const d = N.decide({ ndr: ndr(), order: order(), ai: { reason: 'future_delivery', customer_wants: 'deliver', date: '2026-12-05' }, now: NOW });
  assert.deepEqual(d.data, { re_attempt_date: '2026-12-05' });
  const p = N.decide({ ndr: ndr(), order: order(), ai: { reason: 'phone_unreachable', customer_wants: 'deliver', phone: '7011223344' }, now: NOW });
  assert.equal(p.action, 'change_phone');
});

test('a new address is never automatic', () => {
  const d = N.decide({ ndr: ndr(), order: order(), ai: { reason: 'address_issue', customer_wants: 'deliver', address: 'Flat 4B, Green Park Apartments, Sector 12, Dwarka, Delhi 110075' }, now: NOW });
  assert.equal(d.action, 'change_address'); assert.equal(d.auto, false);
});

test('courier-side failure → re-attempt tomorrow; customer-side with no answer waits a day', () => {
  assert.deepEqual(N.decide({ ndr: ndr({ courier_remarks: 'Shipment Misroute' }), order: order(), now: NOW }).data, { re_attempt_date: '2026-12-04' });
  const w = N.decide({ ndr: ndr({ event_date: '2026-12-03' }), order: order(), now: NOW });
  assert.equal(w.action, null); assert.equal(w.wait, true);
  const later = N.decide({ ndr: ndr({ event_date: '2026-12-01' }), order: order(), now: NOW });
  assert.equal(later.action, 're-attempt'); assert.equal(later.auto, true);
  const addr = N.decide({ ndr: ndr({ courier_remarks: 'Address incomplete', event_date: '2026-12-01' }), order: order(), now: NOW });
  assert.equal(addr.action, null); assert.equal(addr.needs_owner, true);
});

// ── endpoint ────────────────────────────────────────────────────────────────

function fakeDeps({ ndrs, orders, auto = false, msgs = [] }) {
  const kv = new Map(auto ? [['settings', { auto: true }]] : []);
  const created = [];
  const table = (rows) => {
    const q = { _rows: rows, select() { return q; }, in(col, vals) { q._rows = q._rows.filter((r) => vals.includes(r[col])); return q; }, eq(c, v) { q._rows = q._rows.filter((r) => r[c] === v); return q; }, gte() { return q; }, not() { return q; }, order() { return q; }, limit() { return Promise.resolve({ data: q._rows, error: null }); }, then(res) { return Promise.resolve({ data: q._rows, error: null }).then(res); } };
    return q;
  };
  return {
    created, kv,
    db: { from: (t) => table(t === 'orders' ? orders : msgs) },
    store: { get: async (k) => (kv.has(k) ? kv.get(k) : null), setJSON: async (k, v) => { kv.set(k, v); } },
    ndrList: async ({ page, awbNumbers }) => (awbNumbers ? ndrs.filter((n) => awbNumbers.includes(n.awb_number)) : (page === 1 ? ndrs : [])),
    ndrCreate: async (a) => { created.push(...a); return a.map((x) => ({ status: true, awb: x.awb, message: 'NDR Submitted Successfully' })); },
    aiRead: async () => null,
    normalizePhone: (p) => '91' + String(p).replace(/\D/g, '').slice(-10),
    now: () => NOW,
  };
}

test('cron with the switch OFF sends nothing', async () => {
  const deps = fakeDeps({ ndrs: [ndr({ courier_remarks: 'Shipment Misroute' })], orders: [order()] });
  const out = await fn._lib.cronRun(deps);
  assert.equal(out.auto, false); assert.equal(out.ready, 1); assert.equal(deps.created.length, 0);
});

test('cron with the switch ON sends each automatic action once per attempt', async () => {
  const deps = fakeDeps({ auto: true, ndrs: [ndr({ courier_remarks: 'Shipment Misroute' }), ndr({ awb_number: '999', courier_remarks: 'Refused' })], orders: [order(), order({ id: 'u2', tracking_id: '999' })] });
  const a = await fn._lib.cronRun(deps);
  assert.equal(a.sent, 1);
  assert.deepEqual(deps.created, [{ awb: '143449611670124', action: 're-attempt', action_data: { re_attempt_date: '2026-12-04' } }]);
  const b = await fn._lib.cronRun(deps);
  assert.equal(b.sent, 0); assert.equal(deps.created.length, 1);
});

test('submit checks the live list and the data before anything goes out', async () => {
  const deps = fakeDeps({ ndrs: [ndr()], orders: [order()] });
  const r = await fn._lib.submit(deps, [
    { awb: '143449611670124', action: 're-attempt', data: { re_attempt_date: '2026-12-03' } },     // today: refused
    { awb: '555555555555', action: 're-attempt', data: { re_attempt_date: '2026-12-04' } },        // not an NDR
  ], { by: 'admin' });
  assert.equal(r.every((x) => !x.ok), true); assert.equal(deps.created.length, 0);
  const ok = await fn._lib.submit(deps, [{ awb: '143449611670124', action: 'change_phone', data: { phone: '9876543210' } }], { by: 'admin' });
  assert.equal(ok[0].ok, true);
  assert.deepEqual(deps.created[0], { awb: '143449611670124', action: 'change_phone', action_data: { phone: '9876543210' } });
});

test('an address problem never gets a plain re-attempt, even when the customer wants it', () => {
  const d = N.decide({ ndr: ndr({ courier_remarks: 'Long Pincode' }), order: order({ delivery_failed_choice: 'want' }), now: NOW });
  assert.equal(d.action, null); assert.equal(d.needs_owner, true);
  // A new number from the customer still goes through.
  assert.equal(N.decide({ ndr: ndr({ courier_remarks: 'Wrong Pincode' }), order: order({ delivery_failed_alt_phone: '9876543210' }), now: NOW }).action, 'change_phone');
});

test('a page number that is ignored is flagged, not looped', async () => {
  const same = Array.from({ length: 250 }, (_, i) => ndr({ awb_number: String(1e12 + i) }));
  const deps = fakeDeps({ ndrs: [], orders: [] });
  deps.ndrList = async () => same;
  const meta = {};
  const all = await fn._lib.allNdrs(deps, meta);
  assert.equal(all.length, 250); assert.equal(meta.capped, 250); assert.equal(meta.pages, 2);
});

test('AWB lookup finds our out-for-delivery parcels the capped list left out, and nothing else', async () => {
  const hidden = ndr({ awb_number: '777', courier_remarks: 'Shipment Misroute' });
  const deps = fakeDeps({ ndrs: [ndr()], orders: [
    order(), order({ id: 'u7', tracking_id: '777', courier_name: 'XpressBees', status: 'out_for_delivery' }),
    order({ id: 'u8', tracking_id: '888', courier_name: 'Delhivery', status: 'out_for_delivery' }),
  ] });
  // The plain list never shows 777; only the AWB filter does.
  deps.ndrList = async ({ page, awbNumbers }) => (awbNumbers ? [hidden, ndr({ awb_number: '999' })] : (page === 1 ? [ndr()] : []));
  const meta = {};
  const all = await fn._lib.allNdrs(deps, meta);
  assert.deepEqual(all.map((n) => n.awb_number).sort(), ['143449611670124', '777']);
  assert.deepEqual(meta.by_awb, { asked: 1, found: 1 });
});

test('the AWB lookup disagreeing on attempts never causes a second send (4 Dec 01:00 bug)', async () => {
  const deps = fakeDeps({ auto: true, ndrs: [ndr({ courier_remarks: 'Shipment Misroute' })], orders: [order()] });
  // The AWB-filter reply has no total_attempts, the list says 1.
  deps.ndrList = async ({ page, awbNumbers }) => (awbNumbers
    ? [{ awb_number: '143449611670124', event_date: '2026-12-02', courier_remarks: 'Shipment Misroute' }]
    : (page === 1 ? [ndr({ courier_remarks: 'Shipment Misroute' })] : []));
  assert.equal((await fn._lib.cronRun(deps)).sent, 1);
  assert.equal((await fn._lib.cronRun(deps)).sent, 0);
  assert.equal(deps.created.length, 1);
  const { rows } = await fn._lib.build(deps);
  assert.equal(rows[0].sent.ok, true);
});

test('an action sent under the old per-attempt key still counts; a newer failure needs a new one', async () => {
  const deps = fakeDeps({ auto: true, ndrs: [ndr({ courier_remarks: 'Shipment Misroute', event_date: '2026-12-02' })], orders: [order()] });
  deps.kv.set('a:143449611670124:0', { ok: true, action: 're-attempt', at: '2026-12-03T19:00:30Z' });
  assert.equal((await fn._lib.cronRun(deps)).sent, 0);
  // The courier fails again on the 4th: a new action is due.
  const again = fakeDeps({ auto: true, ndrs: [ndr({ courier_remarks: 'Shipment Misroute', event_date: '2026-12-05', total_attempts: '2' })], orders: [order()] });
  again.kv.set('a:143449611670124:0', { ok: true, action: 're-attempt', at: '2026-12-03T19:00:30Z' });
  again.now = () => Date.parse('2026-12-05T06:30:00Z');
  assert.equal((await fn._lib.cronRun(again)).sent, 1);
});

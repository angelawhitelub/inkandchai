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
  const d = N.decide({ ndr: ndr({ courier_remarks: 'Wrong Pincode' }), order: order({ delivery_failed_choice: 'want' }), now: NOW });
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

// ── NimbusPost (5 Dec 2026) ─────────────────────────────────────────────────

const npRow = (o = {}) => ({ awb: '7D111222333', attempt_count: 1, last_attempt_date: '2026-12-02T08:00:00.000Z', remarks: 'Not Attempted', available_actions: ['reattempt', 'rto'], ...o });
function npDeps(base, rows) {
  const sent = [];
  base.npNdrList = async ({ awbs } = {}) => (awbs ? rows.filter((r) => awbs.includes(r.awb)) : rows);
  base.npNdrAction = async (awb, body) => { sent.push({ awb, body }); return { ok: true, message: 'accepted (action_taken)' }; };
  base.sleep = async () => {};
  base.npSent = sent;
  return base;
}

test('NimbusPost NDRs join the list in the same shape and go through the same rules', async () => {
  const n = fn._lib.npToNdr(npRow({ remarks: '', reason_history: [{ remarks_code: 'UND05' }] }));
  assert.deepEqual([n.awb_number, n.event_date, n.courier_remarks, n.total_attempts, n.courier], ['7D111222333', '2026-12-02', 'Customer Refused Delivery', 1, 'nimbuspost']);
  const deps = npDeps(fakeDeps({ ndrs: [ndr({ courier_remarks: 'Shipment Misroute' })], orders: [order(), order({ id: 'u3', razorpay_order_id: 'IC-3', tracking_id: '7D111222333' })] }), [npRow()]);
  const { rows, np } = await fn._lib.build(deps);
  assert.deepEqual(np, { count: 1 });
  const r = rows.find((x) => x.awb === '7D111222333');
  assert.equal(r.courier, 'nimbuspost'); assert.equal(r.action, 're-attempt'); assert.equal(r.order_id, 'IC-3');
  // An AWB XpressBees already listed is not counted twice.
  const dup = npDeps(fakeDeps({ ndrs: [ndr()], orders: [order()] }), [npRow({ awb: '143449611670124' })]);
  assert.equal((await fn._lib.build(dup)).rows.length, 1);
});

test('NimbusPost gets re-attempt (with phone / address), never rto, once per attempt', async () => {
  const deps = npDeps(fakeDeps({ auto: true, ndrs: [], orders: [order({ tracking_id: '7D111222333' })] }), [npRow()]);
  const out = await fn._lib.cronRun(deps);
  assert.equal(out.sent, 1); assert.equal(deps.created.length, 0);   // nothing went to XpressBees
  assert.deepEqual(deps.npSent[0], { awb: '7D111222333', body: { action: 'reattempt', preferred_date: '2026-12-04' } });
  assert.equal((await fn._lib.cronRun(deps)).sent, 0);
  assert.deepEqual(fn._lib.npBody('change_phone', { phone: '9876543210' }, '2026-12-03'), { action: 'reattempt', preferred_date: '2026-12-04', updated_phone: '9876543210' });
  assert.equal(fn._lib.npBody('change_address', { name: 'A', address_1: '12 MG Road, near park', address_2: '' }, '2026-12-03').updated_address.address, '12 MG Road, near park');
  for (const a of ['re-attempt', 'change_phone', 'change_address']) assert.equal(fn._lib.npBody(a, { re_attempt_date: '2026-12-05', phone: '9', address_1: 'x' }, '2026-12-03').action, 'reattempt');
});

test('NimbusPost row without a re-attempt on offer is left alone; a refusal is shown', async () => {
  const deps = npDeps(fakeDeps({ auto: true, ndrs: [], orders: [order({ tracking_id: '7D111222333' })] }), [npRow({ available_actions: ['rto'] })]);
  const { rows } = await fn._lib.build(deps);
  assert.equal(rows[0].action, null); assert.match(rows[0].why, /offers no re-attempt/);
  const d2 = npDeps(fakeDeps({ ndrs: [], orders: [order({ tracking_id: '7D111222333' })] }), [npRow()]);
  d2.npNdrAction = async () => ({ ok: false, message: 'An action has already been requested' });
  const r = await fn._lib.submit(d2, [{ awb: '7D111222333', action: 're-attempt', data: { re_attempt_date: '2026-12-04' } }], { by: 'admin' });
  assert.equal(r[0].ok, false); assert.match(r[0].message, /already/);
});

test('XpressBees down: NimbusPost NDRs still listed', async () => {
  const deps = npDeps(fakeDeps({ ndrs: [], orders: [order({ tracking_id: '7D111222333' })] }), [npRow()]);
  deps.ndrList = async () => { throw new Error('XB 500'); };
  const { rows, xb_error } = await fn._lib.build(deps);
  assert.equal(rows.length, 1); assert.match(xb_error, /XB 500/);
});

test('NimbusPost client: NDR list follows the cursor, action reads 409 as refused', async () => {
  const np = require('./nimbuspost-v2');
  const asked = [];
  const call = async (path, opts = {}) => {
    asked.push([path, opts.method || 'GET', opts.body]);
    if (path.startsWith('/v2/ndr?')) {
      const page2 = path.includes('cursor=c2');
      return { httpStatus: 200, data: { success: true, data: [npRow({ awb: page2 ? 'B' : 'A' })], meta: { pagination: { next_cursor: page2 ? null : 'c2' } } } };
    }
    return path.includes('/A/') ? { httpStatus: 200, data: { success: true, data: { success: true, new_status: 'action_taken' } } }
      : { httpStatus: 409, data: { success: false, error: { code: 'CONFLICT', detail: 'An action has already been requested for this attempt' } } };
  };
  assert.deepEqual((await np.ndrList(call)).map((r) => r.awb), ['A', 'B']);
  assert.match(asked[0][0], /tab=pending_action/); assert.match(asked[0][0], /limit=500/);
  assert.deepEqual(await np.ndrAction(call, 'A', { action: 'reattempt' }), { ok: true, status: 200, message: 'accepted (action_taken)' });
  const bad = await np.ndrAction(call, 'Z', { action: 'reattempt' });
  assert.equal(bad.ok, false); assert.match(bad.message, /already been requested/);
  assert.deepEqual(asked.at(-1).slice(0, 2), ['/v2/ndr/Z/action', 'POST']);
});

test('NimbusPost courier given as an object shows its name', () => {
  assert.equal(fn._lib.npToNdr(npRow({ courier: { id: 4, name: 'Delhivery' } })).courier_name, 'Delhivery');
});

test('a customer who still wants it gets up to 6 attempts (owner, 8 Dec 2026)', () => {
  const d = (attempts, o) => N.decide({ ndr: ndr({ total_attempts: String(attempts) }), order: order(o), now: NOW });
  assert.equal(d(3, { delivery_failed_choice: 'want' }).action, 're-attempt');
  assert.equal(d(5, { delivery_failed_choice: 'want' }).action, 're-attempt');
  assert.equal(d(4, { delivery_failed_reason: 'nobody_came' }).action, 're-attempt');
  assert.equal(d(4, { delivery_failed_choice: 'want', delivery_failed_reason: 'future_delivery', delivery_failed_future_date: '2026-12-05' }).data.re_attempt_date, '2026-12-05');
  assert.equal(d(6, { delivery_failed_choice: 'want' }).action, null, 'hard ceiling');
  assert.match(d(6, { delivery_failed_choice: 'want' }).why, /most we try/);
  assert.equal(d(3, {}).action, null, 'silent customer: still 3');
  assert.equal(d(3, { delivery_failed_choice: 'cancel' }).action, null);
  assert.equal(d(4, { delivery_failed_choice: 'want', status: 'rto' }).action, null, 'already returning');
  assert.equal(N.decide({ ndr: ndr({ total_attempts: '4' }), order: order(), ai: { customer_wants: 'deliver' }, now: NOW }).action, 're-attempt', 'said so in chat');
});

test('ticket messages feed the NDR read, and the customer is told on the ticket (TKT-T98G25, 8 Dec 2026)', async () => {
  const o = order({ razorpay_order_id: 'IC-CW-20261127-9G0I5', customer_name: 'Pawan kumar', customer_phone: '90168175767' });
  const tickets = [{ id: 't1', ticket_no: 'TKT-T98G25', order_id: 'IC-CW-20261127-9G0I5', status: 'in_progress' }];
  const events = [{ ticket_id: 't1', actor: 'customer', kind: 'message', body: 'My mobile number 9016815767', created_at: '2026-12-02T10:52:00Z' }];
  const deps = fakeDeps({ auto: true, ndrs: [ndr({ courier_remarks: 'Customer not available' })], orders: [o] });
  const base = deps.db.from;
  deps.db = { from: (t) => {
    if (t !== 'support_tickets' && t !== 'support_ticket_events') return base(t);
    const rows = t === 'support_tickets' ? tickets : events;
    const q = { _r: rows, select() { return q; }, in(c, v) { q._r = q._r.filter((r) => v.includes(r[c])); return q; }, eq(c, v) { q._r = q._r.filter((r) => r[c] === v); return q; }, gte() { return q; }, order() { return q; }, limit() { return Promise.resolve({ data: q._r, error: null }); } };
    return q;
  } };
  let seen = null;
  deps.aiRead = async ({ messages }) => { seen = messages.map((m) => m.message); return { reason: 'customer_unavailable', customer_wants: 'deliver', phone: '9016815767', date: '', address: '', summary: '' }; };
  const replies = [];
  deps.ticketReply = async (id, text) => { replies.push([id, text]); return { status: 200 }; };
  const out = await fn._lib.cronRun(deps);
  assert.deepEqual(seen, ['[ticket TKT-T98G25] My mobile number 9016815767']);
  assert.deepEqual(deps.created, [{ awb: '143449611670124', action: 'change_phone', action_data: { phone: '9016815767' } }]);
  assert.equal(out.ticket_replies, 1);
  assert.equal(replies[0][0], 't1');
  assert.match(replies[0][1], /Hi Pawan, thank you\. We have given Xpressbees your number 9016815767/);
  const again = await fn._lib.cronRun(deps);
  assert.equal(again.ticket_replies, 0, 'once per action');
});

test('ticket text for a re-attempt names the day', () => {
  const t = fn._lib.ticketText({ courier: 'xpressbees', customer: 'Asha Rao', order_id: 'IC-1', awb: '123', phone: '9811122233' }, { action: 're-attempt', data: { re_attempt_date: '2026-12-09' } });
  assert.match(t, /again on Wednesday, 9 December/);
  assert.match(t, /\(9811122233\)/);
});

test("courier saying only RTO is allowed stops the hourly retries (Delhivery via NimbusPost, 8 Dec)", async () => {
  const deps = npDeps(fakeDeps({ auto: true, ndrs: [], orders: [order({ tracking_id: '7D111222333' })] }), [npRow()]);
  deps.npNdrAction = async (awb) => { deps.npSent.push(awb); return { ok: false, message: `Shipment ${awb} has completed 3 delivery attempts. Only 'RTO' instruction is allowed at this stage.` }; };
  assert.equal((await fn._lib.cronRun(deps)).refused.length, 1);
  const again = await fn._lib.cronRun(deps);
  assert.equal(again.refused.length, 0); assert.equal(deps.npSent.length, 1);
  const { rows } = await fn._lib.build(deps);
  assert.equal(rows[0].action, null); assert.match(rows[0].why, /only a return/);
  // Any other refusal is still retried.
  const d2 = npDeps(fakeDeps({ auto: true, ndrs: [], orders: [order({ tracking_id: '7D111222333' })] }), [npRow()]);
  d2.npNdrAction = async (awb) => { d2.npSent.push(awb); return { ok: false, message: 'Temporary error' }; };
  await fn._lib.cronRun(d2); await fn._lib.cronRun(d2);
  assert.equal(d2.npSent.length, 2);
});

// ── 22 Dec 2026: failed again the same day; Long Pincode; address question ──

test('failing again later the same day gets a new action (143449612144574, 18 Dec)', async () => {
  const list = [ndr({ event_date: '2026-12-03', courier_remarks: 'Shipment Misroute', total_attempts: '1' })];
  const deps = fakeDeps({ auto: true, ndrs: list, orders: [order()] });
  assert.equal((await fn._lib.cronRun(deps)).sent, 1);
  assert.equal((await fn._lib.cronRun(deps)).sent, 0, 'same failure, still listed: not sent twice');
  list[0] = { ...list[0], total_attempts: '2' };               // 9 PM, same date
  assert.equal((await fn._lib.cronRun(deps)).sent, 1);
  assert.equal((await fn._lib.cronRun(deps)).sent, 0);
  // From the admin page, too.
  list[0] = { ...list[0], total_attempts: '3' };
  const item = { awb: '143449611670124', action: 're-attempt', data: { re_attempt_date: '2026-12-04' }, attempts: 3 };
  assert.equal((await fn._lib.submit(deps, [item], { by: 'admin' }))[0].ok, true);
  assert.match((await fn._lib.submit(deps, [item], { by: 'admin' }))[0].message, /already sent/);
});

test('records from before the fix: listed again with 2+ attempts means it failed again', () => {
  const at = '2026-12-02T14:03:00Z'; const later = Date.parse('2026-12-03T06:30:00Z');
  const again = ndr({ event_date: '2026-12-02', total_attempts: '2' });
  assert.equal(N.covers({ ok: true, at }, again, later), false);
  assert.equal(N.covers({ ok: true, at }, again, Date.parse(at) + 60000), true, 'just sent');
  assert.equal(N.covers({ ok: true, at }, ndr({ total_attempts: '1' }), later), true);
  assert.equal(N.covers({ ok: true, at, courier: 'nimbuspost' }, again, later), true);
  assert.equal(N.covers({ ok: true, at, attempts: 2 }, again, later), true);
  assert.equal(N.covers({ ok: true, at, attempts: 1 }, again, later), false);
});

test('Long Pincode is the courier being far away: re-attempt, whatever the AI calls it', () => {
  const d = (o = {}, ai) => N.decide({ ndr: ndr({ courier_remarks: 'Long Pincode', ...o }), order: order(), ai, now: NOW });
  for (const ai of [undefined, { reason: 'address_issue' }, { reason: 'other' }]) {
    assert.deepEqual([d({}, ai).action, d({}, ai).auto, d({}, ai).reason], ['re-attempt', true, 'courier_issue']);
  }
  assert.equal(d({ total_attempts: '3' }).action, null, 'still three attempts');
  assert.equal(d({}, { reason: 'address_issue', customer_wants: 'cancel' }).action, null);
  const wrong = N.decide({ ndr: ndr({ courier_remarks: 'Wrong Pincode' }), order: order(), now: NOW });
  assert.deepEqual([wrong.action, wrong.needs_owner], [null, true]);
});

test('address question: off by default, asked once, reply becomes a new address for the owner', async () => {
  const A = require('./ndr-address-ask');
  const o = order({ customer_email: 'asha@example.com', customer_address: 'Mubarak avenue, AHMEDABAD, GUJARAT, 380001' });
  const deps = fakeDeps({ auto: true, ndrs: [ndr({ courier_remarks: 'Wrong Pincode' })], orders: [o] });
  const out = { wa: [], mail: [] };
  Object.assign(deps, { isOptedOut: async () => false, sendTemplate: async (m) => { out.wa.push(m); return { ok: true }; }, sendText: async () => ({ ok: true }), sendEmail: async (m) => { out.mail.push(m); return { ok: true }; }, logMessage: async () => {} });
  const keep = { ...process.env };
  try {
    process.env.WHATSAPP_NDR_ADDRESS_TEMPLATE = 'ndr_address';
    delete process.env.NDR_ADDRESS_ASK;
    await fn._lib.cronRun(deps);
    assert.deepEqual([out.wa.length, out.mail.length], [0, 0]);
    process.env.NDR_ADDRESS_ASK = 'on';
    deps.now = () => Date.parse('2026-12-03T17:30:00Z');       // 11 PM IST
    await fn._lib.cronRun(deps); assert.equal(out.wa.length, 0, 'never at night');
    deps.now = () => NOW;
    assert.equal((await fn._lib.cronRun(deps)).address_asked, 1);
    assert.deepEqual(out.wa[0].params, ['Asha', 'IC-1', 'Mubarak avenue, AHMEDABAD, GUJARAT, 380001']);
    assert.match(out.mail[0].html, /wa\.me\/919217175546/);
    await fn._lib.cronRun(deps); assert.equal(out.wa.length, 1);

    const open = await A.findOpen('+91 98111 22233', deps);
    assert.equal(open.order, 'IC-1');
    assert.equal(await A.handleReply('when will it come?', open, deps), null, 'the assistant answers');
    assert.match(await A.handleReply('My address for order IC-1 is: 14 Mubarak Avenue, near Jama Masjid, Paldi', open, deps), /noted this address[\s\S]*14 Mubarak Avenue, near Jama Masjid, Paldi, AHMEDABAD, GUJARAT, 380001/);
    assert.equal(await A.findOpen('9811122233', deps), null);
    const { rows } = await fn._lib.build(deps);
    assert.deepEqual([rows[0].action, rows[0].auto, rows[0].address_ask.state], ['change_address', false, 'answered']);
    assert.match(rows[0].data.address_1, /^14 Mubarak Avenue/);
    assert.equal((await fn._lib.cronRun(deps)).sent, 0, 'a new address waits for the owner');

    await A.handleReply(A.BUTTON_CORRECT, open, deps);
    const again = (await fn._lib.build(deps)).rows[0];
    assert.deepEqual([again.action, again.auto], ['re-attempt', true]);
  } finally { process.env = keep; }
});

test('address question: owner-approved list goes by email only, exactly those parcels, once, with the switch off', async () => {
  const A = require('./ndr-address-ask');
  const mk = (awb, id) => order({ tracking_id: awb, razorpay_order_id: id, customer_email: `${id}@example.com`, customer_address: 'Paldi, AHMEDABAD, GUJARAT, 380001' });
  const deps = fakeDeps({ ndrs: [], orders: [] });
  const rows = ['1', '2'].map((awb) => ({ awb, reason: 'address_issue', action: null, needs_owner: true }));
  const orders = new Map([['1', mk('1', 'IC-A')], ['2', mk('2', 'IC-B')]]);
  const mail = [];
  const bad = async () => { throw new Error('no WhatsApp here'); };
  Object.assign(deps, { isOptedOut: async () => false, sendTemplate: bad, sendText: bad, sendEmail: async (m) => { mail.push(m.to); return { ok: true }; } });
  const keep = { ...process.env };
  try {
    delete process.env.NDR_ADDRESS_ASK; process.env.WHATSAPP_NDR_ADDRESS_TEMPLATE = 'ndr_address';
    const send = () => A.sendAsks(deps, rows, orders, { only: new Set(['2', '9']), emailOnly: true });
    const out = await send();
    assert.deepEqual([out.asked, out.failed, mail], [1, 0, ['IC-B@example.com']]);
    assert.equal((await send()).asked, 0); assert.equal(mail.length, 1);
    assert.equal((await A.findOpen('9811122233', deps)).order, 'IC-B', 'their WhatsApp reply is recognised');
  } finally { process.env = keep; }
});

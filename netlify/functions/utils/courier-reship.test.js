'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('./courier-reship');
const job = require('../courier-cancel-reship-scheduled')._test;
const { computeProfit } = require('./profit-model');
const D = require('./daily-profit');

const AWB = '143449611842128';
const base = (over = {}) => ({
  id: 'u1', razorpay_order_id: 'IC-20261120-YNNCH', razorpay_payment_id: 'pay_1', amount_paise: 103400,
  status: 'shipped', courier_name: 'Xpressbees', tracking_id: AWB, last_courier_status: 'cancelled',
  created_at: '2026-11-20T11:32:06Z', cart_items: [{ title: 'A', qty: 1, price: 1034 }], ...over,
});

function fakeDb(row) {
  const db = { row: { ...row }, updates: [] };
  db.from = () => {
    const q = { _patch: null, _eq: {} };
    q.update = (p) => { q._patch = p; return q; };
    q.eq = (k, v) => { q._eq[k] = v; return q; };
    q.is = (k, v) => { q._eq[k] = v === null ? 'null' : v; return q; };
    q.in = (k, vs) => { q._in = [k, vs]; return q; };
    q.select = async () => {
      const match = Object.entries(q._eq).every(([k, v]) => String(db.row[k]) === String(v))
        && (!q._in || q._in[1].includes(db.row[q._in[0]]));
      if (!match) return { data: [], error: null };
      Object.assign(db.row, q._patch); db.updates.push(q._patch);
      return { data: [{ id: db.row.id }], error: null };
    };
    return q;
  };
  return db;
}

test('awaitingReship: no AWB, a dead one on file, still unshipped', () => {
  assert.equal(R.awaitingReship(base({ tracking_id: null, status: 'paid', previous_tracking_ids: [AWB] })), true);
  assert.equal(R.awaitingReship(base({ tracking_id: null, status: 'cod_pending', previous_tracking_ids: [AWB] })), true);
  assert.equal(R.awaitingReship(base({ tracking_id: 'NEW1', status: 'shipped', previous_tracking_ids: [AWB] })), false);   // re-booked: a sale again
  assert.equal(R.awaitingReship(base({ tracking_id: null, status: 'paid', previous_tracking_ids: [] })), false);            // never booked
  assert.equal(R.awaitingReship(base({ tracking_id: null, status: 'cancelled', previous_tracking_ids: [AWB] })), false);
});

test('rowSaysCancelled reads the stamp and both courier fields, not RTO', () => {
  assert.equal(R.rowSaysCancelled(base()), true);
  assert.equal(R.rowSaysCancelled(base({ last_courier_status: null, last_nimbuspost_status: 'Cancelled' })), true);
  assert.equal(R.rowSaysCancelled(base({ last_courier_status: null, courier_cancelled_at: '2026-12-05T11:00:00Z', courier_cancelled_awb: AWB })), true);
  assert.equal(R.rowSaysCancelled(base({ last_courier_status: null, courier_cancelled_at: '2026-12-05T11:00:00Z', courier_cancelled_awb: 'OLD' })), false);
  assert.equal(R.rowSaysCancelled(base({ last_courier_status: 'rto cancelled' })), false);
  assert.equal(R.rowSaysCancelled(base({ last_courier_status: 'in transit' })), false);
});

test('reshipOrder clears the AWB, files it and goes back to unshipped in one write', async () => {
  const db = fakeDb(base({ previous_tracking_ids: ['OLDER'] }));
  const r = await R.reshipOrder(db, db.row, { awb: AWB });
  assert.equal(r.outcome, 'reshipping');
  assert.equal(db.updates.length, 1);
  assert.equal(db.row.tracking_id, null);
  assert.equal(db.row.status, 'paid');
  assert.equal(db.row.previous_tracking_ids, `OLDER,${AWB}`);
  assert.equal(R.awaitingReship(db.row), true);
});

test('reshipOrder loses cleanly to a re-book landing at the same moment', async () => {
  const db = fakeDb(base({ tracking_id: 'NEWAWB' }));
  const r = await R.reshipOrder(db, db.row, { awb: AWB });
  assert.equal(r.outcome, 'raced');
  assert.equal(db.row.tracking_id, 'NEWAWB');
});

test('screen holds moved parcels, replacements, late cancels, skip list and second bookings', () => {
  const rows = [
    base({ razorpay_order_id: 'IC-A' }),
    base({ razorpay_order_id: 'IC-B', shipment_moved_at: '2026-11-21T00:00:00Z' }),
    base({ razorpay_order_id: 'IC-R-20261121-C' }),
    base({ razorpay_order_id: 'IC-D', late_cancel_at: '2026-11-22T00:00:00Z' }),
    base({ razorpay_order_id: 'IC-20261114-XTYZS' }),
    base({ razorpay_order_id: 'IC-F' }),
    base({ razorpay_order_id: 'IC-G', status: 'delivered' }),
  ];
  const { go, held } = job.screen(rows, { skip: new Set(job.SEED_SKIP), otherAwb: new Set(['IC-F']) });
  assert.deepEqual(go.map((o) => o.razorpay_order_id), ['IC-A']);
  assert.equal(held.length, 6);
});

test('run: only a live "cancelled" moves; a failed courier check moves nothing', async () => {
  const a = base({ id: 'a', razorpay_order_id: 'IC-A' });
  const b = base({ id: 'b', razorpay_order_id: 'IC-B' });
  const sb = { from: () => { const q = {}; for (const m of ['select', 'in', 'not', 'gte', 'or', 'eq', 'is']) q[m] = () => q; q.limit = async () => ({ data: [a, b], error: null }); return q; } };
  const moved = [];
  const deps = {
    store: { get: async () => [] },
    report: async () => ({ rows: [] }),
    checkPickups: async () => new Map([['a', { state: 'cancelled', status: 'cancelled' }], ['b', { state: 'waiting', status: 'pending pickup' }]]),
    reshipOrder: async (_sb, o) => { moved.push(o.razorpay_order_id); return { outcome: 'reshipping' }; },
  };
  const out = await job.run(sb, { dryRun: false }, deps);
  assert.deepEqual(moved, ['IC-A']);
  assert.equal(out.results.find((r) => r.order_id === 'IC-B').outcome, 'skipped');
  const failed = await job.run(sb, { dryRun: false }, { ...deps, report: async () => { throw new Error('panel down'); } });
  assert.match(failed.error, /nothing moved/);
});

test('owner 6 Dec 2026: an order waiting to be shipped again is not revenue or profit', () => {
  const waiting = base({ id: 'w', tracking_id: null, status: 'paid', previous_tracking_ids: [AWB] });
  const sold = base({ id: 's', razorpay_order_id: 'IC-S', tracking_id: 'LIVE1', status: 'delivered', last_courier_status: 'delivered' });
  const p = computeProfit([waiting, sold]);
  assert.equal(p.totals.orders, 1);
  assert.equal(p.awaiting_reship_excluded, 1);
  assert.equal(p.totals.revenue, 1034);
  const day = '2026-11-20';
  const avgs = { all: { p_delivered: 0.8, p_rto: 0.1 }, prepaid: { p_delivered: 0.8, p_rto: 0.1 } };
  const [row] = D.dailyProfit({ orders: [waiting], days: [day], spend: null, avgs });
  assert.equal(row.orders, 0);
  assert.equal(row.revenue, 0);
});

// ── 7 Dec 2026: auto-ship waiting orders, never twice ──────────────────────

const waitingRow = (over = {}) => base({ status: 'cod_pending', tracking_id: null, courier_name: null, last_courier_status: null,
  previous_tracking_ids: ['236454102635480'], razorpay_order_id: 'IC-20261114-XTYZS', shipped_at: '2026-11-15T13:22:36Z', ...over });

test('npLiveShipments: live re-booking found under plain and -C numbers; dead and cancelled ones ignored', async () => {
  let asked = null;
  const listOrders = async (_call, params) => {
    asked = params;
    return [
      { order_number: 'IC-20261114-XTYZS', status_tab: 'pickup_pending', shipment: { awb: '236454103131500', courier_name: 'Delhivery Surface' } },
      { order_number: 'IC-20261114-XTYZS', status_tab: 'cancelled', shipment: { awb: '999' } },
      { order_number: 'IC-20261114-XTYZS', status_tab: 'rto', shipment: { awb: '236454102635480' } },     // its own dead AWB
      { order_number: 'IC-20261114-IOIA5-C', status_tab: 'in_transit', shipment: { awb: '236454103131511' } },
      { order_number: 'IC-20261114-OTHER', status_tab: 'in_transit', shipment: { awb: '1' } },
    ];
  };
  const out = await R.npLiveShipments([waitingRow(), waitingRow({ razorpay_order_id: 'IC-20261114-IOIA5', previous_tracking_ids: ['236454102635513'] })], { call: () => {}, listOrders });
  assert.match(asked.order_number, /IC-20261114-XTYZS,IC-20261114-XTYZS-C,/);
  assert.deepEqual(out.get('IC-20261114-XTYZS').map((h) => h.awb), ['236454103131500']);
  assert.deepEqual(out.get('IC-20261114-IOIA5').map((h) => h.awb), ['236454103131511']);
  assert.equal(out.has('IC-20261114-OTHER'), false);
});

test('restore: one live NimbusPost shipment is attached, two are held, lookup failure attaches nothing', async () => {
  const a = waitingRow();
  const b = waitingRow({ id: 'u2', razorpay_order_id: 'IC-20261114-IOIA5' });
  const c = waitingRow({ id: 'u3', razorpay_order_id: 'IC-20261115-7W88H' });
  const attached = [];
  const live = new Map([
    ['IC-20261114-XTYZS', [{ awb: '236454103131500', status: 'pickup_pending', courier: 'Delhivery' }]],
    ['IC-20261114-IOIA5', [{ awb: '1', status: 'x' }, { awb: '2', status: 'y' }]],
  ]);
  const deps = { waitingOrders: async () => [a, b, c], npLive: async () => live,
    attachLive: async (_sb, o, hit) => { attached.push([o.razorpay_order_id, hit.awb]); return { outcome: 'attached' }; } };
  const out = await job.restore({}, { dryRun: false }, deps);
  assert.deepEqual(attached, [['IC-20261114-XTYZS', '236454103131500']]);
  assert.equal(out.results.find((r) => r.order_id === 'IC-20261114-IOIA5').outcome, 'held');
  assert.equal(out.results.some((r) => r.order_id === 'IC-20261115-7W88H'), false);

  const dry = await job.restore({}, { dryRun: true }, deps);
  assert.equal(dry.results[0].outcome, 'would_attach');

  attached.length = 0;
  const failed = await job.restore({}, { dryRun: false }, { ...deps, npLive: async () => { throw new Error('down'); } });
  assert.match(failed.error, /nothing attached/);
  assert.equal(attached.length, 0);
});

test('attachLive: AWB + shipped, keeps shipped_at, only while the order still has no AWB', async () => {
  const db = fakeDb(waitingRow());
  const r = await R.attachLive(db, db.row, { awb: '236454103131500', status: 'pickup_pending', courier: 'Delhivery' });
  assert.equal(r.outcome, 'attached');
  const p = db.updates[0];
  assert.equal(p.status, 'shipped');
  assert.equal(p.tracking_id, '236454103131500');
  assert.equal('shipped_at' in p, false);
});

test('xpressbees re-book number: -R<n> for a courier-cancelled order, plain otherwise', () => {
  const { reshipSuffix } = require('../xpressbees-ship');
  assert.equal(reshipSuffix(waitingRow()), '-R1');
  assert.equal(reshipSuffix(waitingRow({ previous_tracking_ids: ['a', 'b'] })), '-R2');
  assert.equal(reshipSuffix(waitingRow({ previous_tracking_ids: null })), '');
  const { baseOrderNumber } = require('./booking-guard');
  assert.equal(baseOrderNumber('IC-20261114-XTYZS-R1'), 'IC-20261114-XTYZS');
});

test('auto-ship NimbusPost push: re-ships NimbusPost has seen go in with -c, then -c2 for the taken ones', async () => {
  const { pushNp } = require('../xpressbees-auto-ship').lib;
  const calls = [];
  const npHandler = async (ev) => {
    const b = JSON.parse(ev.body);
    calls.push(b);
    if (!b.suffix) return { statusCode: 200, body: JSON.stringify({ summary: { pushed: b.order_ids.length, skipped: 0 } }) };
    if (b.suffix === '-c') return { statusCode: 200, body: JSON.stringify({ pushed: 1, results: [{ order: 'IC-A', ok: true }], skipped: { suffix_taken: ['IC-B-c'], live_in_panel: ['IC-C'] } }) };
    return { statusCode: 200, body: JSON.stringify({ pushed: 1, results: [{ order: 'IC-B', ok: true }], skipped: {} }) };
  };
  const out = await pushNp(['IC-N', 'IC-A', 'IC-B', 'IC-C'], { dryRun: false }, { npHandler, repushIds: async () => ['IC-A', 'IC-B', 'IC-C'] });
  assert.deepEqual(calls.map((c) => [c.suffix || '', c.order_ids]), [['', ['IC-N']], ['-c', ['IC-A', 'IC-B', 'IC-C']], ['-c2', ['IC-B']]]);
  assert.equal(out.pushed, 3);
  assert.ok(out.not_pushed.some((x) => /IC-C \(re-ship: live in panel\)/.test(x)));
});

test('previous_tracking_ids is TEXT: "a,b", \'["a"]\' and arrays all read; written back as "a,b"', () => {
  assert.deepEqual(R.prevAwbs('["236454102635480"]'), ['236454102635480']);
  assert.deepEqual(R.prevAwbs('a, b'), ['a', 'b']);
  assert.deepEqual(R.prevAwbs(['a']), ['a']);
  assert.deepEqual(R.prevAwbs(null), []);
  assert.equal(R.awaitingReship({ status: 'cod_pending', tracking_id: null, previous_tracking_ids: '["236454102635480"]' }), true);
  assert.equal(R.prevAwbsText(['a', 'b', 'a']), 'a,b');
});

// Owner, 21 Dec 2026: IC-CW-20261210-YA8Y2 (₹2,953 prepaid) was never picked
// up by DTDC, NimbusPost cancelled the booking, and the carrier feed's
// "RTO - In Transit" left the order at rto with the customer still waiting.
const rtoRow = (over = {}) => base({
  status: 'rto', courier_name: 'DTDC Surface', tracking_id: '7D130616127',
  last_courier_status: 'pending pickup', last_nimbuspost_status: 'rto in transit', ...over,
});

test('rtoNeverMoved: rto with no movement, no RTO-back, no refund, no offer', () => {
  assert.equal(R.rtoNeverMoved(rtoRow()), true);
  assert.equal(R.rtoNeverMoved(rtoRow({ shipment_moved_at: '2026-12-12T00:00:00Z' })), false);
  assert.equal(R.rtoNeverMoved(rtoRow({ rto_back_at: '2026-12-20T00:00:00Z' })), false);
  assert.equal(R.rtoNeverMoved(rtoRow({ refund_amount_paise: 295300 })), false);
  assert.equal(R.rtoNeverMoved(rtoRow({ rto_offer_state: 'sent' })), false);
  assert.equal(R.rtoNeverMoved(rtoRow({ tracking_id: null })), false);
  assert.equal(R.rtoNeverMoved(rtoRow({ status: 'shipped' })), false);
});

test('unshippedStatus: a never-picked rto goes back to its unpaid/paid state', () => {
  assert.equal(R.unshippedStatus(rtoRow()), 'paid');
  assert.equal(R.unshippedStatus(rtoRow({ razorpay_payment_id: null, payment_method: 'cod', shipment_payment_type: 'cod' })), 'cod_pending');
  assert.equal(R.unshippedStatus(base({ status: 'cancelled' })), 'cancelled');
  // Old COD rows: no payment id, no marker. As 'rto' they must still read COD.
  assert.equal(R.unshippedStatus(rtoRow({ razorpay_payment_id: null, shipment_payment_type: null })), 'cod_pending');
  assert.equal(R.unshippedStatus(rtoRow({ shipment_payment_type: null })), 'paid');
});

test('reshipOrder takes a never-picked rto back to paid with the AWB filed', async () => {
  const db = fakeDb(rtoRow());
  const r = await R.reshipOrder(db, db.row, { awb: '7D130616127' });
  assert.equal(r.outcome, 'reshipping');
  assert.equal(db.row.status, 'paid');
  assert.equal(db.row.tracking_id, null);
  assert.equal(db.row.previous_tracking_ids, '7D130616127');
  assert.equal(R.awaitingReship(db.row), true);
});

test('screen lets a never-picked rto through, holds refunded or moved ones and replacements', () => {
  const rows = [
    rtoRow({ razorpay_order_id: 'IC-RA' }),
    rtoRow({ razorpay_order_id: 'IC-RB', refund_amount_paise: 100 }),
    rtoRow({ razorpay_order_id: 'IC-RC', shipment_moved_at: '2026-12-12T00:00:00Z' }),
    rtoRow({ razorpay_order_id: 'IC-R-CW-20261206-ITXJE' }),
  ];
  const { go, held } = job.screen(rows, { skip: new Set(), otherAwb: new Set() });
  assert.deepEqual(go.map((o) => o.razorpay_order_id), ['IC-RA']);
  assert.equal(held.length, 3);
});

test('run: a never-picked rto moves only when the courier says cancelled live; a real RTO stays', async () => {
  const never = rtoRow({ id: 'n', razorpay_order_id: 'IC-N' });
  const real = rtoRow({ id: 'r', razorpay_order_id: 'IC-R2', tracking_id: '7D999' });
  const calls = [];
  const sb = { from: () => {
    const q = { _f: {} };
    for (const m of ['select', 'in', 'not', 'gte', 'or', 'is']) q[m] = () => q;
    q.eq = (k, v) => { q._f[k] = v; return q; };
    q.limit = async () => { calls.push(q._f.status || 'open'); return { data: q._f.status === 'rto' ? [never, real] : [], error: null }; };
    return q;
  } };
  const moved = [];
  const deps = {
    store: { get: async () => [] },
    report: async () => ({ rows: [] }),
    checkPickups: async () => new Map([['n', { state: 'cancelled', status: 'Cancelled' }], ['r', { state: 'moved', status: 'RTO In Transit' }]]),
    reshipOrder: async (_sb, o) => { moved.push(o.razorpay_order_id); return { outcome: 'reshipping', status_to: 'paid' }; },
  };
  const out = await job.run(sb, { dryRun: false }, deps);
  assert.deepEqual(calls, ['open', 'rto']);
  assert.deepEqual(moved, ['IC-N']);
  assert.equal(out.results.find((r) => r.order_id === 'IC-N').via, 'rto_never_picked');
  assert.equal(out.results.find((r) => r.order_id === 'IC-R2').outcome, 'skipped');
  const dry = await job.run(sb, { dryRun: true }, deps);
  assert.equal(dry.results.find((r) => r.order_id === 'IC-N').outcome, 'would_reship');
  assert.equal(dry.results.find((r) => r.order_id === 'IC-N').status_to, 'paid');
});


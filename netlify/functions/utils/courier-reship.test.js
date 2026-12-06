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
    q.select = async () => {
      const match = Object.entries(q._eq).every(([k, v]) => String(db.row[k]) === String(v));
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
  assert.deepEqual(db.row.previous_tracking_ids, ['OLDER', AWB]);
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
  const sb = { from: () => { const q = {}; for (const m of ['select', 'in', 'not', 'gte', 'or']) q[m] = () => q; q.limit = async () => ({ data: [a, b], error: null }); return q; } };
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

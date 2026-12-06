'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fn = require('../admin-reship-voided');
const { checkPickups } = require('./pickup-live');

function fakeDb(rows) {
  const updates = [];
  return {
    updates,
    from() {
      const f = []; let patch = null;
      const q = {
        select() { return q; },
        in(c, v) { f.push((r) => v.includes(r[c])); return q; },
        eq(c, v) { f.push((r) => r[c] === v); return q; },
        update(p) { patch = p; return q; },
        then(res, rej) {
          const hit = rows.filter((r) => f.every((t) => t(r)));
          if (patch) { hit.forEach((r) => { updates.push([r.razorpay_order_id, patch]); Object.assign(r, patch); }); }
          return Promise.resolve({ data: hit, error: null }).then(res, rej);
        },
      };
      return q;
    },
  };
}
const ev = (body) => ({ httpMethod: 'POST', body: JSON.stringify(body) });
const order = (over) => ({ id: 'u1', razorpay_order_id: 'IC-1', status: 'paid', tracking_id: '217', courier_name: 'Delhivery', razorpay_payment_id: 'pay_1', ...over });

test('only a live-cancelled AWB is cleared; dry run by default', async () => {
  const db = fakeDb([order(), order({ id: 'u2', razorpay_order_id: 'IC-2', tracking_id: '218' })]);
  const live = async () => new Map([['u1', { state: 'cancelled', status: 'Cancelled', channel: 'nimbuspost' }], ['u2', { state: 'waiting', status: 'Not Picked', channel: 'delhivery' }]]);
  const dry = JSON.parse((await fn._handle(ev({ order_ids: ['IC-1', 'IC-2'] }), { db, checkPickups: live, requireAdmin: () => null })).body);
  assert.equal(dry.results[0].outcome, 'would_reship');
  assert.equal(dry.results[1].outcome, 'skipped');
  assert.equal(db.updates.length, 0);
  const run = JSON.parse((await fn._handle(ev({ order_ids: ['IC-1', 'IC-2'], dry_run: false }), { db, checkPickups: live, requireAdmin: () => null })).body);
  assert.equal(run.results[0].outcome, 'reshipping');
  assert.equal(db.updates[0][1].tracking_id, null);
  // One write: the dead AWB is filed with the clear (utils/courier-reship, 6 Dec 2026).
  assert.deepEqual(db.updates[0][1].previous_tracking_ids, ['217']);
  assert.equal(db.updates.length, 1);
  assert.ok(!db.updates.some(([id]) => id === 'IC-2'));
});

test('a pre-pickup AWB with no scan for 14+ days counts as dead', async () => {
  const db = fakeDb([order(), order({ id: 'u2', razorpay_order_id: 'IC-2', tracking_id: '218' })]);
  const old = new Date(Date.now() - 20 * 86400e3).toISOString();
  const recent = new Date(Date.now() - 3 * 86400e3).toISOString();
  const live = async () => new Map([['u1', { state: 'waiting', status: 'Not Picked', channel: 'delhivery', at: old }], ['u2', { state: 'waiting', status: 'Not Picked', channel: 'delhivery', at: recent }]]);
  const out = JSON.parse((await fn._handle(ev({ order_ids: ['IC-1', 'IC-2'] }), { db, checkPickups: live, requireAdmin: () => null })).body);
  assert.equal(out.results[0].outcome, 'would_reship');
  assert.match(out.results[0].live, /no scan for 20 days/);
  assert.equal(out.results[1].outcome, 'skipped');
});

test('a shipped status goes back to its unshipped one', () => {
  assert.equal(fn._unshippedStatus(order({ status: 'shipped' })), 'paid');
  assert.equal(fn._unshippedStatus(order({ status: 'shipped', advance_paid_paise: 5500 })), 'partial_cod_pending');
  assert.equal(fn._unshippedStatus(order({ status: 'partial_cod_pending' })), 'partial_cod_pending');
});

test('NimbusPost "cancelled" beats Delhivery "Not Picked" for the same AWB', async () => {
  const o = { id: 'u1', tracking_id: '217', courier_name: 'Delhivery' };
  process.env.DELHIVERY_API_TOKEN = 't';
  const fetch = async (url) => ({ text: async () => JSON.stringify(/delhivery/.test(url) ? { ShipmentData: [{ Shipment: { AWB: '217', Status: { Status: 'Not Picked', Instructions: 'Shipment not received from client' } } }] } : {}) });
  const nimbus = { trackNimbusShipments: async () => [{ awb_number: '217', status: 'Cancelled' }], shipmentStatusFromRow: (r) => r.status };
  const m = await checkPickups([o], { fetch, nimbus, xb: { track: async () => ({}) } });
  assert.equal(m.get('u1').state, 'cancelled');
  assert.equal(m.get('u1').channel, 'nimbuspost');
  const nimbusWaiting = { ...nimbus, trackNimbusShipments: async () => [{ awb_number: '217', status: 'Pickup Scheduled' }] };
  const m2 = await checkPickups([o], { fetch, nimbus: nimbusWaiting, xb: { track: async () => ({}) } });
  assert.equal(m2.get('u1').state, 'waiting');
  assert.equal(m2.get('u1').channel, 'delhivery');
  // v1 silent, v2 says the order was cancelled.
  const nimbusSilent = { ...nimbus, trackNimbusShipments: async () => [] };
  const nimbusV2 = { configured: () => true, listOrders: async (call, q) => (q.order_status === 'all' ? [{ order_status: 'cancelled', cancelled_at: '2026-11-20T10:00:00Z', shipment: { awb: '217' } }] : []) };
  const m3 = await checkPickups([o], { fetch, nimbus: nimbusSilent, nimbusV2, nimbusV2Call: async () => ({}), xb: { track: async () => ({}) } });
  assert.equal(m3.get('u1').state, 'cancelled');
  delete process.env.DELHIVERY_API_TOKEN;
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fn = require('../admin-reassign-awb');
const { refusal, clearedRow, sameCourier } = require('./reassign-awb');
const npAuto = require('./np-auto-ship');

// Made-up orders only.
function fakeDb(rows) {
  return {
    rows,
    from() {
      const f = []; let patch = null;
      const q = {
        select() { return q; }, limit() { return q; },
        in(c, v) { f.push((r) => v.includes(r[c])); return q; },
        eq(c, v) { f.push((r) => r[c] === v); return q; },
        is(c, v) { f.push((r) => (r[c] == null ? null : r[c]) === v); return q; },
        update(p) { patch = p; return q; },
        then(res, rej) {
          const hit = rows.filter((r) => f.every((t) => t(r)));
          const data = hit.map((r) => ({ ...r }));
          if (patch) hit.forEach((r) => Object.assign(r, patch));
          return Promise.resolve({ data, error: null }).then(res, rej);
        },
      };
      return q;
    },
  };
}
const ID = 'IC-20990101-TEST1';
const paid = (over) => ({
  id: 'u1', razorpay_order_id: ID, status: 'shipped', tracking_id: 'OLD1', courier_name: 'Surface Xpressbees 0.5 K.G',
  razorpay_payment_id: 'pay_test', amount_paise: 30000, shipped_notified_at: '2099-01-01T00:00:00Z',
  customer_name: 'Test Person', customer_phone: '9000000000', customer_address: '1 Test Road, Test Nagar, Delhi 110001',
  cart_items: [{ title: 'Test Book', qty: 1, price: 300 }], ...over,
});
const ev = (body) => ({ httpMethod: 'POST', body: JSON.stringify(body) });

function setup(order, over = {}) {
  const db = fakeDb([order]);
  const log = [];
  const deps = {
    db, requireAdmin: () => null, sleep: async () => {},
    checkPickups: async () => new Map([['u1', { state: 'waiting', status: 'Pending Pickup', channel: 'xpressbees' }]]),
    preorderChecker: async () => () => null,
    bookingGuard: async (o) => { log.push(`guard:${o.courier}`); return () => null; },
    ...over,
  };
  const call = async (body, ctx) => JSON.parse((await fn._handle(ev({ order_id: ID, ...body }), ctx, deps)).body);
  return { db, log, deps, call };
}

function xpressbees(log, { cancel = 'cancelled', booked = true, wallet = 500 } = {}) {
  return {
    xb: { pickupFromEnv: () => ({ pincode: '110006' }), serviceability: async () => [{ id: 1, name: 'Surface', total_charges: 38 }] },
    xbShip: {
      reshipSuffix: (o) => `-R${String(o.previous_tracking_ids).split(',').length}`,
      buildOrder: async (o, sfx) => { log.push(`build:${o.status}${sfx}`); return { _meta: { pincode: '110001', collectable: 0 }, payload: { payment_type: 'prepaid' } }; },
      xbCouriers: (q) => q,
      processOrders: async ([id], o) => {
        log.push(`book:${id}`);
        const row = o.supabase.rows[0];
        assert.equal(row.tracking_id, null, 'the old AWB is off the order before the new booking');
        if (!booked) return { booked: [], skipped: [], failed: [{ error: 'pincode is full today' }] };
        Object.assign(row, { status: 'shipped', tracking_id: 'NEW1', courier_name: 'Surface' });
        return { booked: [{ awb: 'NEW1', courier_name: 'Surface', courier_charges: 38, db_updated: true, notified: { whatsapp: true } }], skipped: [], failed: [] };
      },
    },
    xbWallet: async () => wallet,
    cancelCourier: async (o) => { log.push(`cancel:${o.tracking_id}`); return { action: cancel, message: `said ${cancel}` }; },
  };
}

test('XpressBees: dry run changes nothing, real run cancels, files the old AWB and books again', async () => {
  const t = setup(paid());
  Object.assign(t.deps, xpressbees(t.log));
  const dry = await t.call({});
  assert.equal(dry.ok, true);
  assert.equal(dry.price, 38);
  assert.equal(dry.next, undefined, 'no customer data in the preview');
  assert.deepEqual(t.log, ['guard:xpressbees', 'build:paid-R1']);
  assert.equal(t.db.rows[0].tracking_id, 'OLD1');

  let kept = 0;
  const r = await t.call({ dry_run: false, awb: 'OLD1' }, { waitUntil: () => { kept += 1; } });
  assert.equal(r.ok, true);
  assert.deepEqual([r.old_awb, r.awb, r.saved, r.notified], ['OLD1', 'NEW1', true, true]);
  assert.deepEqual(t.log.slice(-2), ['cancel:OLD1', `book:${ID}`]);
  assert.equal(t.db.rows[0].previous_tracking_ids, 'OLD1');
  assert.equal(t.db.rows[0].shipped_notified_at, null, 'cleared, so the booking tells the customer the new number');
  assert.equal(kept, 1, 'survives a closed tab');

  // Pressed twice: the screen still shows the old AWB.
  const again = await t.call({ dry_run: false, awb: 'OLD1' });
  assert.equal(again.ok, false);
  assert.equal(again.changed, false);
  assert.equal(t.log.filter((x) => x.startsWith('cancel')).length, 1);
});

test('the real run needs the AWB being replaced', async () => {
  const t = setup(paid());
  const res = await fn._handle(ev({ order_id: ID, dry_run: false }), {}, t.deps);
  assert.equal(res.statusCode, 400);
});

test('nothing is cancelled when the courier says anything but waiting', async () => {
  for (const [state, status] of [['moved', 'In Transit'], ['cancelled', 'Cancelled'], ['unknown', '']]) {
    const t = setup(paid());
    Object.assign(t.deps, xpressbees(t.log), { checkPickups: async () => new Map([['u1', { state, status, channel: 'xpressbees' }]]) });
    const r = await t.call({ dry_run: false, awb: 'OLD1' });
    assert.equal(r.ok, false);
    assert.equal(r.changed, false);
    assert.equal(t.log.some((x) => x.startsWith('cancel')), false);
    assert.equal(t.db.rows[0].tracking_id, 'OLD1');
  }
});

test('a short wallet, a hold or a second booking stops it before the cancel', async () => {
  const cases = [
    [{}, { wallet: 10 }, /Recharge/],
    [{ preorderChecker: async () => () => ({ reason: 'not released yet' }) }, {}, /not released/],
    [{ bookingGuard: async () => () => ({ reason: 'booked elsewhere' }) }, {}, /booked elsewhere/],
  ];
  for (const [over, xbo, want] of cases) {
    const t = setup(paid());
    Object.assign(t.deps, xpressbees(t.log, xbo), over);
    const r = await t.call({ dry_run: false, awb: 'OLD1' });
    assert.match(r.reason, want);
    assert.equal(r.changed, false);
    assert.equal(t.log.some((x) => x.startsWith('cancel')), false);
  }
});

test('the courier refuses the cancel: the order keeps its AWB and is not booked again', async () => {
  const t = setup(paid());
  Object.assign(t.deps, xpressbees(t.log, { cancel: 'moving' }));
  const r = await t.call({ dry_run: false, awb: 'OLD1' });
  assert.deepEqual([r.ok, r.changed], [false, false]);
  assert.equal(t.db.rows[0].tracking_id, 'OLD1');
  assert.equal(t.log.some((x) => x.startsWith('book')), false);
});

test('booking refused after the cancel: the order is back in Unshipped, never lost', async () => {
  const t = setup(paid({ razorpay_payment_id: null, shipment_payment_type: 'cod' }));
  Object.assign(t.deps, xpressbees(t.log, { booked: false }));
  const r = await t.call({ dry_run: false, awb: 'OLD1' });
  assert.deepEqual([r.ok, r.changed, r.unshipped, r.status], [false, true, true, 'cod_pending']);
  assert.match(r.reason, /pincode is full today/);
  const row = t.db.rows[0];
  assert.deepEqual([row.status, row.tracking_id, row.previous_tracking_ids], ['cod_pending', null, 'OLD1']);
});

// ── NimbusPost ──────────────────────────────────────────────────────────────
const DT = npAuto.PREFERRED[0], EKART = npAuto.PREFERRED[2];
function nimbus(log, { offers = [EKART, DT], numbers = [], refuse = false } = {}) {
  const old = { order_id: 'np-old', order_number: ID, status_tab: 'pickups', payment_mode: 'prepaid', shipping_address: { pincode: '999999' }, shipment: { awb: 'OLD1', courier_id: DT.id, courier_name: DT.name } };
  let pushed = null;
  return {
    checkPickups: async () => new Map([['u1', { state: 'waiting', status: 'Not Picked', channel: 'delhivery' }]]),
    listOrders: async (_c, q) => {
      if (q.awb) return [old];
      if (q.order_number.includes(',')) return [old, ...numbers.map((n) => ({ order_number: n }))];
      return pushed && pushed.razorpay_order_id === q.order_number
        ? [{ order_id: 'np-new', order_number: pushed.razorpay_order_id, status_tab: 'new', payment_mode: 'prepaid', shipping_address: { pincode: '110001' } }] : [];
    },
    cancelNimbus: async (w) => {
      log.push(w.dryRun ? 'cancel-check' : `cancel:${w.awb}`);
      const mine = [{ awb: 'OLD1', order_number: ID, status: 'booked' }];
      return w.dryRun ? { handled: true, ok: true, moving: [], would_cancel: mine } : { handled: true, ok: true, cancelled: mine, already: [], moving: [], failed: [] };
    },
    buildPayload: async () => ({ pincode: 110001, amount: 300, payment_method: 'prepaid' }),
    pushOrder: async (o) => { log.push(`push:${o.razorpay_order_id}`); pushed = o; },
    pickupPincode: async () => '110006',
    call: async (url, o) => {
      if (url === '/v2/serviceability') {
        assert.equal(o.body.deliveryPincode, '110001', 'priced for the address on the order, not the old one');
        return { httpStatus: 200, data: { data: { available: offers.map((c) => ({ courierId: c.id, courierName: c.name, result: { totalPaise: 4000 } })) } } };
      }
      if (url === '/v2/wallet/balance') return { httpStatus: 200, data: { data: { usable_balance: 900 } } };
      if (url === '/v2/shipments/book') {
        log.push(`book:${o.body.order_id}:${o.body.courier_id === DT.id ? 'dt' : 'other'}`);
        return refuse ? { httpStatus: 400, data: { error: { detail: 'courier error' } } } : { httpStatus: 200, data: { data: { awb: 'NEW2', courier_name: DT.name, price: { total: 47.2 } } } };
      }
      throw new Error(`unexpected ${url}`);
    },
    sendShippedNotification: async (_o, m) => { log.push(`tell:${m.awb}`); return { whatsapp: { ok: true } }; },
  };
}

test('NimbusPost: same service again under a free number, customer told the new AWB', async () => {
  const t = setup(paid({ courier_name: DT.name }));
  Object.assign(t.deps, nimbus(t.log, { numbers: [`${ID}-c`] }));
  const dry = await t.call({});
  assert.equal(dry.courier, DT.name, 'not the cheaper or first-listed courier');
  assert.equal(dry.price, 47.2);
  assert.equal(t.db.rows[0].tracking_id, 'OLD1');
  const r = await t.call({ dry_run: false, awb: 'OLD1' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual([r.awb, r.saved, r.notified], ['NEW2', true, true]);
  assert.deepEqual(t.log.slice(-4), ['cancel:OLD1', `push:${ID}-C2`, 'book:np-new:dt', 'tell:NEW2']);
  const row = t.db.rows[0];
  assert.deepEqual([row.status, row.tracking_id, row.previous_tracking_ids], ['shipped', 'NEW2', 'OLD1']);
});

test('NimbusPost: the same courier is gone, so nothing is cancelled and no other courier is used', async () => {
  const t = setup(paid({ courier_name: DT.name }));
  Object.assign(t.deps, nimbus(t.log, { offers: [EKART] }));
  const r = await t.call({ dry_run: false, awb: 'OLD1' });
  assert.equal(r.changed, false);
  assert.match(r.reason, /does not serve pincode 110001/);
  assert.equal(t.log.includes('cancel:OLD1'), false);
});

test('NimbusPost: refused after the cancel, back in Unshipped', async () => {
  const t = setup(paid({ courier_name: DT.name }));
  Object.assign(t.deps, nimbus(t.log, { refuse: true }));
  const r = await t.call({ dry_run: false, awb: 'OLD1' });
  assert.deepEqual([r.ok, r.unshipped, r.status], [false, true, 'paid']);
  assert.equal(t.db.rows[0].tracking_id, null);
  assert.equal(t.log.some((x) => x.startsWith('tell')), false);
});

test('pure rules', () => {
  assert.equal(refusal(paid()), '');
  assert.match(refusal(paid({ tracking_id: null })), /no AWB/);
  assert.match(refusal(paid({ status: 'delivered' })), /delivered/);
  assert.match(refusal(paid({ shipment_moved_at: '2099-01-01' })), /picked/);
  assert.match(refusal(paid({ cancellation_requested_at: '2099-01-01' })), /asked to cancel/);
  assert.match(refusal(paid({ courier_name: 'India Post International Tracked Packet' })), /by hand/);
  assert.equal(clearedRow(paid({ source: 'replacement', amount_paise: 0, razorpay_payment_id: null })).status, 'replacement_pending');
  assert.equal(clearedRow(paid({ previous_tracking_ids: '["A"]' })).previous_tracking_ids, 'A,OLD1');
  assert.equal(sameCourier([{ courierId: 'x', courierName: 'Delhivery Surface DT Stressed' }], null, 'Delhivery Surface DT_Stressed')[0].id, 'x');
  assert.deepEqual(sameCourier([{ courierId: 'x', courierName: 'Delhivery Surface DT_Stressed' }], null, 'Delhivery Surface DT'), []);
});

test('the button is in the order row and the side window, for the owner', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../../../public/admin', f), 'utf8');
  assert.match(read('index.html'), /adminRole === 'owner' && !reassignBlock\(o\)/);
  assert.match(read('order-panel.js'), /Reassign AWB/);
  assert.equal(require('./admin-auth').STAFF_ENDPOINT_PERMISSIONS['admin-reassign-awb'], undefined);
});

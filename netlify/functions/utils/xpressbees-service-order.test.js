'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ship = require('../xpressbees-ship');
const { classifyXbError } = require('./xpressbees-errors');

const Q = [
  { id: '2', name: 'Xpressbees 2 K.G', total_charges: 20 }, { id: '3', name: 'Xpressbees 5 K.G', total_charges: 142 },
  { id: '6', name: 'Air Xpressbees 0.5 K.G', total_charges: 10 }, { id: '12298', name: 'Xpressbees 1 K.G', total_charges: 87 },
  { id: '1', name: 'Surface Xpressbees 0.5 K.G', total_charges: 38 },
];

test('Surface 0.5 kg first, Air 0.5 kg second, even when another service is cheaper', () => {
  assert.deepEqual(ship.xbCouriers(Q).map((c) => c.id), ['1', '6']);
  assert.deepEqual(ship.xbCouriers(Q.slice(0, 4)).map((c) => c.id), ['6']);
  assert.deepEqual(ship.xbCouriers([]), []);
});

test('neither offered: refused as no_service, which auto-ship sends to NimbusPost', () => {
  const heavy = Q.filter((c) => !['1', '6'].includes(c.id));
  assert.throws(() => ship.xbCouriers(heavy), (e) => classifyXbError(e.message).kind === 'no_service');
});

// Reassign AWB (26 Dec 2026): the owner picks the service himself.
test('first_courier starts there: Surface may go on to Air, Air never goes back to Surface', async (t) => {
  const xb = require('./xpressbees');
  t.mock.method(xb, 'serviceability', async () => Q);
  t.mock.method(global, 'fetch', async () => { throw new Error('no network in tests'); });
  const tried = [];
  t.mock.method(xb, 'book', async (p) => { tried.push(p.courier_id); throw new Error('Courier 1/6 is not serviceable for this pincode. Available: 2=Xpressbees 2 K.G'); });
  const row = {
    id: 'u1', razorpay_order_id: 'order_T1', status: 'paid', created_at: '2026-01-01T00:00:00Z', tracking_id: null, razorpay_payment_id: 'pay_1', amount_paise: 29900,
    customer_name: 'Test Person', customer_phone: '9000000000', customer_address: 'House 1, MG Road, Pune, Maharashtra 411001', cart_items: [{ title: 'Test Book', qty: 1, price: 299 }],
  };
  const db = { from: () => ({ select: () => ({ in: async () => ({ data: [row], error: null }) }) }) };
  const run = async (first) => { tried.length = 0; const out = await ship.processOrders(['order_T1'], { supabase: db, force: true, quoteStore: null, bookingGuard: () => null, first_courier: first }); return [out.booked.length, ...tried]; };
  assert.deepEqual(await run(undefined), [0, '1', '6']);
  assert.deepEqual(await run('1'), [0, '1', '6']);
  assert.deepEqual(await run('6'), [0, '6']);
  assert.deepEqual(await run('12298'), [0], 'a heavier service is not accepted either');
});

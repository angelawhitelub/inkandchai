'use strict';
// A parcel that came back is never booked with the same courier again
// (owner, 29 Dec 2026). NimbusPost's own list: np-auto-ship.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const a = require('./avoid-courier');
const g = require('./booking-guard');

const resend = (...avoid) => ({ id: 'r', razorpay_order_id: 'IC-R-20261229-AAAAA', status: 'confirmed',
  cart_items: [{ title: 'X', qty: 1, price: 0, _replacement: { original_order_id: 'IC-1', avoid_couriers: avoid } }] });

test('courier names as they stand on our orders', () => {
  for (const [name, key] of [['Xpressbees', 'xpressbees'], ['Surface Xpressbees 0.5 K.G', 'xpressbees'], ['Delhivery Surface DT', 'delhivery'],
    ['Delhivery Surface Stressed DT', 'delhivery'], ['DTDC Surface', 'dtdc'], ['Ekart', 'ekart'], ['Shadowfax', 'shadowfax'], ['Bluedart Brand', 'bluedart'],
    ['Amazon Brand', 'amazon'], ['India Post', 'indiapost'], ['', '']]) assert.equal(a.familyOf(name), key, name);
  assert.equal(a.familyOf('', '143449610549540'), 'xpressbees', 'no name: our own AWB series');
  assert.equal(a.familyOf('', '236454104365342'), '');
});

test('the new order avoids the courier that returned it, and any before it', () => {
  assert.deepEqual(a.avoidAfterReturn({ courier_name: 'Surface Xpressbees 0.5 K.G', cart_items: [{}] }), ['xpressbees']);
  assert.deepEqual(a.avoidAfterReturn({ ...resend('xpressbees'), courier_name: 'DTDC Surface' }), ['xpressbees', 'dtdc']);
  assert.deepEqual(a.avoidedBy({ cart_items: JSON.stringify(resend('ekart').cart_items) }), ['ekart'], 'a cart stored as text');
  assert.deepEqual(a.avoidedBy({ cart_items: 'not json' }), []);
  assert.deepEqual(a.avoidedBy({ cart_items: [{ title: 'ordinary order' }] }), []);
});

test('booking guard: refused for that courier and for couriers that choose by themselves', async () => {
  const ask = async (courier, order) => (await g.bookingGuard({ courier, deps: { panelOrders: async () => ({ rows: [] }) } }))(order);
  assert.equal((await ask('xpressbees', resend('xpressbees'))).kind, 'returned_courier');
  assert.match((await ask('xpressbees', resend('xpressbees'))).reason, /XpressBees already returned/);
  assert.equal((await ask('ithink', resend('xpressbees'))).kind, 'returned_courier');
  assert.equal((await ask('shiprocket', resend('dtdc'))).kind, 'returned_courier');
  assert.equal(await ask('ekart', resend('xpressbees')), null);
  assert.equal(await ask('nimbuspost', resend('xpressbees')), null, 'NimbusPost leaves the courier out itself');
  assert.equal(await ask('xpressbees', resend('dtdc')), null);
  assert.equal(await ask('xpressbees', { ...resend(), cart_items: [{ title: 'X' }] }), null);
});

test('9 PM run: refused by XpressBees for this reason, it goes on to NimbusPost', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'xpressbees-ship.js'), 'utf8');
  assert.match(src, /block\.kind === 'returned_courier'\) \{[\s\S]{0,300}failed\.push/);
  const auto = require('../xpressbees-auto-ship').lib;
  assert.equal(auto.failReasons([{ kind: 'returned_courier' }]), '1 XpressBees returned it before (→ NimbusPost, another courier)');
});

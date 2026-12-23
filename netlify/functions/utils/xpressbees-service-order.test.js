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

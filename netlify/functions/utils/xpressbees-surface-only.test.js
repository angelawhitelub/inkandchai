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

test('Surface 0.5 kg always, even when another service is cheaper', () => {
  assert.equal(ship.surfaceCourier(Q).id, '1');
  assert.equal(ship.surfaceCourier([]), null);
});

test('not offered: refused as no_service, which auto-ship sends to NimbusPost', () => {
  assert.throws(() => ship.surfaceCourier(Q.slice(0, 4)), (e) => classifyXbError(e.message).kind === 'no_service');
});

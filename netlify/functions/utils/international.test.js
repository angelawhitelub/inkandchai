'use strict';
const test = require('node:test');
const assert = require('node:assert');
const intl = require('./international');

test('country from the end of an address, India and unknown are null', () => {
  assert.strictEqual(intl.countryFromAddress('Flat 4, Al Nahda, Dubai, Dubai, United Arab Emirates').code, 'AE');
  assert.strictEqual(intl.countryFromAddress('12 Baker St, London, NW1 6XE, united kingdom.').code, 'GB');
  assert.strictEqual(intl.countryFromAddress('12B MG Road, Delhi, Delhi, 110024'), null);
  assert.strictEqual(intl.countryFromAddress('Nepal Road, Bihar, 845401'), null);   // not the last part
  assert.strictEqual(intl.countryFromAddress(''), null);
});

test('shipCountry prefers the cart tag, falls back to the address', () => {
  assert.strictEqual(intl.shipCountry({ cart_items: [{ _ship_country: 'sg' }], customer_address: 'x' }).code, 'SG');
  assert.strictEqual(intl.shipCountry({ cart_items: [{ _ship_country: 'IN' }], customer_address: 'Delhi, 110024' }), null);
  assert.strictEqual(intl.shipCountry({ cart_items: [], customer_address: 'Kathmandu, Bagmati, 44600, Nepal' }).code, 'NP');
  assert.ok(intl.isInternational({ customer_address: 'Doha, Qatar' }));
  assert.ok(!intl.isInternational({ customer_address: 'Mumbai, Maharashtra, 400001' }));
});

test('international phone keeps a leading + and strips repeats of the code', () => {
  assert.strictEqual(intl.intlPhone('971', '050 123 4567'), '+971501234567');
  assert.strictEqual(intl.intlPhone('971', '+971 50 123 4567'), '+971501234567');
  assert.strictEqual(intl.intlPhone('65', '8123 4567'), '+6581234567');
  assert.strictEqual(intl.intlPhone('1', '(650) 561-5622'), '+16505615622');
  assert.strictEqual(intl.intlPhone('44', '0044 7700 900123'), '+447700900123');
  assert.strictEqual(intl.intlPhone('977', '12'), '');
});

test('₹1,500 per started 500 g', () => {
  assert.strictEqual(intl.internationalShipping(), 1500);
  assert.strictEqual(intl.feeForWeight(450), 1500);
  assert.strictEqual(intl.feeForWeight(500), 1500);
  assert.strictEqual(intl.feeForWeight(501), 3000);
  assert.strictEqual(intl.feeForWeight(1200), 4500);
});

test('WhatsApp keeps a +-prefixed Singapore number as it is', () => {
  const { normalizePhone } = require('./whatsapp');
  assert.strictEqual(normalizePhone('+6581234567'), '6581234567');
  assert.strictEqual(normalizePhone('9876543210'), '919876543210');
});

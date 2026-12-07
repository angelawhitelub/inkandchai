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

test('shipping = India Post ITPS rate + ₹500 (UK 500 g: 425 + 500)', () => {
  assert.strictEqual(intl.itpsCost('GB', 500), 425);
  assert.strictEqual(intl.internationalShipping('GB'), 925);
  assert.strictEqual(intl.internationalShipping('us'), 400 + 35 * 9 + 500);
  assert.strictEqual(intl.feeForWeight(501, 'GB'), 200 + 25 * 10 + 500);
  assert.strictEqual(intl.feeForWeight(1, 'AE'), 185 + 500);
  assert.throws(() => intl.internationalShipping('FR'));
  for (const c of intl.COUNTRIES) assert.ok(intl.ITPS[c.code], `rate for ${c.code}`);
});

test('checkout page shows exactly the server totals, and never the India Post rates', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '../../../public/checkout/index.html'), 'utf8');
  const m = /const INTL_SHIPPING = (\{[^}]*\});/.exec(html);
  assert.ok(m, 'INTL_SHIPPING table in checkout');
  assert.deepStrictEqual(JSON.parse(m[1]), intl.checkoutShippingTable());
  // The international part of the page (domestic COD fee / PIN lookup wording is elsewhere).
  const intlPart = html.slice(html.indexOf('these countries only'), html.indexOf('function itemQty'));
  assert.ok(intlPart.length > 500);
  assert.doesNotMatch(intlPart, /India Post|ITPS|handling|surcharge|\+ ?₹?500\b/i);
});

test('WhatsApp keeps a +-prefixed Singapore number as it is', () => {
  const { normalizePhone } = require('./whatsapp');
  assert.strictEqual(normalizePhone('+6581234567'), '6581234567');
  assert.strictEqual(normalizePhone('9876543210'), '919876543210');
});

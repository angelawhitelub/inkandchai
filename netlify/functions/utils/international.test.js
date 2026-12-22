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

test('shipping = India Post ITPS rate for the weight + ₹500 once', () => {
  assert.strictEqual(intl.itpsCost('GB', 500), 425);
  assert.strictEqual(intl.internationalShipping('GB'), 1025);              // one book, the bots' "about"
  assert.strictEqual(intl.feeForWeight(501, 'GB'), 200 + 25 * 10 + 500);
  assert.strictEqual(intl.feeForWeight(1, 'AE'), 185 + 500);
  // Nepal's limit 2 kg: 4.5 kg = 2 full packets + 500 g, ₹500 once. The US limit is 5 kg since 1 Jan 2026.
  assert.strictEqual(intl.feeForWeight(4500, 'NP'), 2 * (220 + 15 * 39) + (220 + 15 * 9) + 500);
  assert.strictEqual(intl.feeForWeight(4500, 'US'), 400 + 35 * 89 + 500);
  assert.strictEqual(intl.internationalShipping('AU'), 395 + 45 * 13 + 500);   // rate raised 1 Jan 2026
  // No tracked packet to France: Speed Post, 250 g steps.
  assert.strictEqual(intl.feeForWeight(660, 'FR'), 1275 + 105 * 2 + 500);
  assert.throws(() => intl.feeForWeight(500, 'PK'));
  for (const c of intl.COUNTRIES) assert.ok(intl.ITPS[c.code], `rate for ${c.code}`);
});

test('cart weight: admin weight, else 600 g a copy, sets count their books, + 60 g packing', () => {
  assert.strictEqual(intl.copiesInTitle('Atomic Habits + Ikigai | Set of 4 Bestselling Books'), 4);
  assert.strictEqual(intl.copiesInTitle('Harry Potter (7 Books) Box Set'), 7);
  assert.strictEqual(intl.copiesInTitle('3 Books Combo by Umera Ahmed'), 3);
  assert.strictEqual(intl.copiesInTitle('The 5 AM Club'), 1);
  assert.strictEqual(intl.copiesInTitle('1984'), 1);
  const cart = [
    { slug: 'known', title: 'Known', qty: 2 },
    { slug: 'plain', title: 'Plain', qty: 1 },
    { slug: 'set', title: 'Combo of 3 novels', qty: 1 },
    { _payment: true, title: 'meta' },
  ];
  assert.strictEqual(intl.cartGrams(cart, { known: 300 }), 600 + 600 + 1800 + 60);
  assert.strictEqual(intl.cartGrams([]), 0);
});

test('quoteShipping reads weights from admin listings', async () => {
  const rows = { custom_products: [{ slug: 'Heavy-Book-AB12', weight_grams: 900 }], catalog_content: [] };
  const q = (t) => { const b = { select: () => b, or: async () => ({ data: rows[t] }), in: async () => ({ data: rows[t] }) }; return b; };
  const supabase = { from: q };
  const out = await intl.quoteShipping(supabase, [{ slug: 'heavy-book-ab12', title: 'Heavy', qty: 1 }], 'GB');
  assert.deepStrictEqual(out, { shipping: intl.feeForWeight(960, 'GB'), grams: 960 });
});

test('checkout asks the server for shipping and shows no rate, weight or surcharge', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '../../../public/checkout/index.html'), 'utf8');
  assert.match(html, /intl-shipping-quote/);
  const intlPart = html.slice(html.indexOf('these countries only'), html.indexOf('function itemQty'));
  assert.ok(intlPart.length > 500);
  assert.doesNotMatch(intlPart, /India Post|ITPS|handling|surcharge|\+ ?₹?500\b|\bgrams?\b/i);
});

test('intl-shipping-quote returns only the total', async (t) => {
  process.env.INTERNATIONAL_ORDERS = 'on';   // closed since 22 Dec 2026
  t.after(() => { delete process.env.INTERNATIONAL_ORDERS; });
  const { _test } = require('../intl-shipping-quote');
  const res = await _test.handle({ httpMethod: 'POST', body: JSON.stringify({ country: 'GB', cart: [{ slug: 'x', qty: 1 }] }) }, {
    supabase: { from: () => { const b = { select: () => b, or: async () => ({ data: [] }), in: async () => ({ data: [] }) }; return b; } },
    resolveCartPrices: async () => ({ cart: [{ slug: 'x', title: 'X', qty: 1, price: 300 }] }),
  });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(JSON.parse(res.body), { shipping: 1025, country: 'GB' });
  const bad = await _test.handle({ httpMethod: 'POST', body: JSON.stringify({ country: 'PK', cart: [{ slug: 'x' }] }) });
  assert.strictEqual(bad.statusCode, 400);
});

test('WhatsApp keeps a +-prefixed Singapore number as it is', () => {
  const { normalizePhone } = require('./whatsapp');
  assert.strictEqual(normalizePhone('+6581234567'), '6581234567');
  assert.strictEqual(normalizePhone('9876543210'), '919876543210');
});

test('verify-payment keeps the country code on a foreign phone', () => {
  // +44 7561228009 without its +44 is a valid-looking Indian mobile, so the tidy must be skipped abroad.
  const { indianMobile } = require('./indian-mobile');
  const { countryFromAddress } = require('./international');
  assert.equal(indianMobile('+447561228009'), '7561228009');
  assert.equal(countryFromAddress('1 Road, Oldham, OL1 2JS, United Kingdom').code, 'GB');
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'verify-payment.js'), 'utf8');
  assert.match(src, /customer\.phone && !require\('\.\/utils\/international'\)\.countryFromAddress\(customer\.address\)\) \{\s+const tidy/);
});

test('a book with no weight is judged by its pages (owner: over 400 pages is over 500 g)', () => {
  assert.strictEqual(intl.estimateGrams('A novel', 400), 500);
  assert.strictEqual(intl.estimateGrams('Jannat Ke Pattay', 700), 800);
  assert.strictEqual(intl.estimateGrams('A novel'), 600);
  assert.strictEqual(intl.estimateGrams('A novel', 0), 600);
  assert.strictEqual(intl.estimateGrams('Books Combo Set of 3', 799), 1099);
  assert.strictEqual(intl.estimateGrams('Set of 4 novels', 200), 2400);   // one book's pages, not the set's
  assert.strictEqual(intl.cartGrams([{ slug: 'a', title: 'A' }, { slug: 'b', title: 'B' }], { a: { weight: 480, pages: 900 }, b: { pages: 700 } }), 480 + 800 + 60);
});

test('weight wins over pages, and the custom listing over the catalogue', async () => {
  const rows = { custom_products: [{ slug: 'A', weight_grams: null, pages: 500 }], catalog_content: [{ slug: 'a', weight_grams: 650, pages: 10 }, { slug: 'b', weight_grams: null, pages: 300 }] };
  const supabase = { from: (t) => { const b = { select: () => b, or: async () => ({ data: rows[t] }), in: async () => ({ data: rows[t] }) }; return b; } };
  assert.deepStrictEqual(await intl.loadWeights(supabase, ['a', 'b']), { a: { pages: 500, weight: 650 }, b: { pages: 300 } });
});

// ── Worldwide (owner, 18 Dec 2026: "offer worldwide delivery") ──────────────
test('150 countries, each with a name, a code, a dialling code and a price; Italy and Pakistan left out', () => {
  const codes = intl.COUNTRIES.map((c) => c.code);
  assert.strictEqual(codes.length, 150);
  assert.strictEqual(new Set(codes).size, 150);
  assert.strictEqual(new Set(intl.COUNTRIES.map((c) => c.name)).size, 150);
  assert.deepStrictEqual(codes.slice(0, 12), intl.FIRST_12);
  for (const c of intl.COUNTRIES) {
    assert.match(c.code, /^[A-Z]{2}$/); assert.match(c.dial, /^\d{1,3}$/);
    const fee = intl.internationalShipping(c.code);
    assert.ok(fee >= 800 && fee <= 3000, `${c.name} ${fee}`);
    assert.strictEqual(intl.countryFromAddress(`1 High Street, Somewhere, 1234, ${c.name}`).code, c.code, c.name);
  }
  for (const c of ['IT', 'PK', 'IN']) assert.strictEqual(intl.countryByCode(c), null, c);
});

test('the promise: the first 12 keep 10–20 days and 30; the rest get longer', () => {
  assert.deepStrictEqual(intl.promise('GB'), { days: '10\u201320 days', refund: 30 });
  assert.deepStrictEqual(intl.promise('BR'), { days: '15\u201330 days', refund: 45 });
});

test('phones: typed with the code but no +, trunk 8 in Russia, kept zero in Ivory Coast', () => {
  assert.strictEqual(intl.intlPhone('971', '971501234567'), '+971501234567');
  assert.strictEqual(intl.intlPhone('33', '06 12 34 56 78'), '+33612345678');
  assert.strictEqual(intl.intlPhone('7', '8 912 123-45-67'), '+79121234567');
  assert.strictEqual(intl.intlPhone('7', '7011234567'), '+77011234567');
  assert.strictEqual(intl.intlPhone('225', '07 12 34 56 78'), '+2250712345678');
  assert.strictEqual(intl.intlPhone('55', '55991234567'), '+5555991234567');
  assert.strictEqual(intl.intlPhone('65', '81234567'), '+6581234567');
});

test('pages read the built list, and it is up to date', () => {
  const fs = require('fs'), path = require('path');
  const read = (f) => fs.readFileSync(path.join(__dirname, '../../..', f), 'utf8');
  assert.strictEqual(read('public/js/intl-countries.js'), require('../../../scripts/build-intl-countries').build(), 'run: node scripts/build-intl-countries.js');
  assert.doesNotMatch(read('public/js/intl-countries.js'), /India Post|\b(first|step|maxKg)\b/);
  assert.match(read('public/admin/index.html'), /\/js\/intl-countries\.js\?v=/);   // orders already placed
  for (const f of ['netlify/functions/whatsapp-bot.js', 'netlify/functions/ink-ai.js']) assert.ok(read(f).includes('botWhere()'), f);
  assert.doesNotMatch(intl.botWhere() + intl.botFigures(), /India Post|ITPS|Speed Post|surcharge|gram/i);
});

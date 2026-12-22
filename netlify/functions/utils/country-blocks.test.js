'use strict';

// Books blocked by country (owner, 19 Dec 2026): the link does not open there,
// and no order path sells it there.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');

const FN = path.resolve(__dirname, '..');
const ROOT = path.resolve(FN, '../..');
process.env.PHONEPE_CLIENT_ID = process.env.PHONEPE_CLIENT_ID || 'test';        // never used: the block comes first
process.env.PHONEPE_CLIENT_SECRET = process.env.PHONEPE_CLIENT_SECRET || 'test';
const blobs = new Map();
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@netlify/blobs') return {
    getStore: (name) => ({
      get: async (key) => blobs.get(`${name}:${key}`) ?? null,
      setJSON: async (key, v) => { blobs.set(`${name}:${key}`, JSON.parse(JSON.stringify(v))); },
    }),
  };
  if (id === './utils/admin-auth') return { requireAdmin: () => null };
  if (id === '@supabase/supabase-js') return { createClient: () => ({}) };
  if (id === './utils/pricing') return {
    ...realLoad.call(this, id, ...rest),
    resolveCartPrices: async (cart) => ({ cart: cart.map((i) => ({ title: 'Blocked Book', price: 500, qty: 1, ...i })), subtotal: 500 * cart.length, dropped: [] }),
  };
  return realLoad.call(this, id, ...rest);
};
const CB = require('./country-blocks');
const admin = require('../admin-country-blocks').handler;

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const GOOGLE = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const post = async (body) => { const r = await admin({ httpMethod: 'POST', body: JSON.stringify(body) }); return { status: r.statusCode, body: JSON.parse(r.body) }; };
const LINE = { slug: 'blocked-book' };

test('the admin saves countries for one book, lists them, and clears them', async () => {
  let r = await post({ slug: '/product/Blocked-Book/', countries: ['gb', 'AE', 'AE'], title: 'Blocked Book' });
  assert.deepEqual(r.body, { slug: 'blocked-book', outside_india: false, countries: ['AE', 'GB'] });
  await post({ slug: 'india-only', countries: [], outside_india: true, title: 'India Only' });
  const all = JSON.parse((await admin({ httpMethod: 'GET', queryStringParameters: {} })).body).items;
  assert.deepEqual(all.map((i) => i.slug), ['india-only', 'blocked-book']);
  const one = JSON.parse((await admin({ httpMethod: 'GET', queryStringParameters: { slug: 'blocked-book' } })).body);
  assert.deepEqual(one.countries, ['AE', 'GB']);
  assert.ok(one.codes.includes('PK') && one.codes.includes('IT') && !one.codes.includes('IN'));

  // A typo or India is refused, and what was saved stays.
  for (const bad of ['IN', 'UK', 'UAE']) {
    r = await post({ slug: 'blocked-book', countries: ['AE', bad] });
    assert.equal(r.status, 400);
  }
  assert.equal((await post({ slug: 'blocked-book', outside_india: false })).status, 400);
  assert.deepEqual((await CB.readList()).find((i) => i.slug === 'blocked-book').countries, ['AE', 'GB']);

  await post({ slug: 'india-only', countries: [] });
  assert.equal((await CB.readList()).length, 1);
});

test('every country we deliver to can be blocked', () => {
  for (const c of require('./international').COUNTRIES) assert.ok(CB.CODES.includes(c.code), c.code);
  assert.equal(new Set(CB.CODES).size, CB.CODES.length);
});

test('who is blocked: the country, not India, not an unknown place, not Google', async () => {
  await post({ slug: 'india-only', countries: [], outside_india: true });
  const see = async (country, ua = CHROME, asn) => [...await CB.blockedSlugsFor({ country, ua, asn })].sort();
  assert.deepEqual(await see('AE'), ['blocked-book', 'india-only']);
  assert.deepEqual(await see('US'), ['india-only']);
  assert.deepEqual(await see('IN'), []);
  assert.deepEqual(await see(undefined), []);
  assert.deepEqual(await see('T1'), []);
  assert.deepEqual(await see('AE', GOOGLE), []);
  assert.deepEqual(await see('US', CHROME, 15169), []);
  assert.deepEqual(await see('AE', ''), ['blocked-book', 'india-only'], 'no user agent is not a crawler');
});

test('checkout refuses by where the buyer is and by where it would go', async () => {
  const at = (cc, deliverTo) => CB.findCountryBlock([{ ...LINE, title: 'Blocked Book' }, { slug: 'fine', title: 'Fine' }], { headers: { 'cf-ipcountry': cc }, deliverTo });
  let r = await at('AE');
  assert.equal(r.code, 'product_country_blocked');
  assert.equal(r.error, 'Blocked Book is not available. Please remove it from your cart to continue.');
  r = await at('IN', 'AE');
  assert.equal(r.error, 'Blocked Book cannot be delivered to United Arab Emirates. Please remove it from your cart to continue.');
  assert.equal((await at('IN')).blocked, false);
  assert.equal((await at('US', 'US')).blocked, false);
  assert.equal((await CB.findCountryBlock([LINE], {})).blocked, false);
  r = await CB.findCountryBlock([{ ...LINE, title: 'A' }, { slug: 'india-only', title: 'B' }], { headers: { 'cf-ipcountry': 'GB' } });
  assert.equal(r.error, 'A, B are not available. Please remove them from your cart to continue.');
});

test('the order functions and the checkout checks refuse it', async (t) => {
  // Both are off since 22 Dec 2026; switched on here to reach the country check.
  process.env.INTERNATIONAL_ORDERS = 'on'; process.env.RAZORPAY_CHECKOUT = 'on';
  t.after(() => { delete process.env.INTERNATIONAL_ORDERS; delete process.env.RAZORPAY_CHECKOUT; });
  const call = async (name, body, country) => {
    const r = await require(`../${name}`).handler({ httpMethod: 'POST', headers: { 'cf-ipcountry': country }, body: JSON.stringify(body) });
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  const home = { name: 'Test Person', phone: '9876543210', email: 't@example.com', address: '12 Test Street, New Delhi, Delhi' };
  for (const [name, body, country] of [
    ['create-order', { cart: [LINE], payment_mode: 'full', customer: home }, 'AE'],
    ['create-order', { cart: [LINE], payment_mode: 'full', customer: { ...home, country: 'AE', phone: '+971501234567' } }, 'IN'],
    ['cod-order', { cart: [LINE], customer: home }, 'GB'],
    ['phonepe-create-order', { cart: [LINE], customer: home }, 'GB'],
  ]) {
    const r = await call(name, body, country);
    assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'product_country_blocked', name);
  }
  const page = await call('check-product-shipping', { cart: [LINE], pincode: '' }, 'AE');
  assert.equal(page.body.allowed, false);
  assert.equal(page.body.code, 'product_country_blocked');
  const quote = await call('intl-shipping-quote', { cart: [LINE], country: 'GB' }, 'IN');
  assert.equal(quote.status, 409);
  assert.equal(quote.body.code, 'product_country_blocked');
  // In India nothing changes.
  assert.equal((await call('check-product-shipping', { cart: [LINE], pincode: '' }, 'IN')).body.allowed, true);
});

test('every order path that checks delivery limits also checks the country', () => {
  const files = fs.readdirSync(FN).filter((f) => f.endsWith('.js'))
    .filter((f) => /findShippingRestriction\(/.test(fs.readFileSync(path.join(FN, f), 'utf8')));
  assert.ok(files.length >= 5);
  for (const f of files) assert.match(fs.readFileSync(path.join(FN, f), 'utf8'), /await findCountryBlock\(/, f);
});

test('the Worker checks the country before it can serve the page, and cart.js hides the cards', () => {
  const src = fs.readFileSync(path.join(ROOT, 'worker/index.js'), 'utf8');
  const main = src.slice(src.indexOf('async fetch(request, env, ctx)'));
  const gate = main.indexOf('countryBlockedPage(request, url)');
  assert.ok(gate > 0 && gate < main.indexOf('runHandler(name') && gate < main.indexOf('env.ASSETS.fetch('));
  // The page says the product does not exist and gives no hint of a country block.
  const page = src.slice(src.indexOf('function blockedPage()'), src.indexOf('function gonePage('));
  assert.match(page, /status: 404,/);
  assert.match(page, /title: 'This product does not exist'/);
  assert.doesNotMatch(page, /country|region|where you are/i);
  assert.match(fs.readFileSync(path.join(ROOT, 'public/js/cart.js'), 'utf8'), /d\.blocked/);
});

test('India Only in one click: several books in a row all stay, and undo brings the saved countries back', async () => {
  const bindings = require('../../../worker/shims/runtime-bindings');
  // DOC_STORE stand-in. KV lags up to 60 s, so the mirror is checked for the
  // final write only: the saves themselves must never be built from it.
  let value = null; let rev = 0; let interrupt = null;
  const stub = { async fetch(_u, init) {
    const b = JSON.parse(init.body);
    if (b.op === 'get') return new Response(JSON.stringify({ value, rev }));
    if (interrupt) { const run = interrupt; interrupt = null; run(); }
    if (b.ifRev !== rev) return new Response(JSON.stringify({ rev }), { status: 409 });
    value = b.value; rev += 1;
    return new Response(JSON.stringify({ rev }));
  } };
  bindings.bindEnv({ DOC_STORE: { idFromName: (n) => n, get: () => stub } });
  const before = blobs.get('catalog:country-blocks');
  try {
    await post({ slug: 'book-a', countries: ['AE'], title: 'A' });
    blobs.set('catalog:country-blocks', { items: [] });             // the stale copy KV would hand back
    const r = await post({ slug: 'book-b', countries: [], outside_india: true, title: 'B' });
    assert.deepEqual(r.body, { slug: 'book-b', outside_india: true, countries: [] });
    assert.deepEqual((await CB.readList()).map((i) => i.slug), ['book-b', 'book-a']);

    // Another tab saves between this save's read and its write.
    interrupt = () => { value = { items: [...value.items, { slug: 'book-c', outside_india: true, countries: [] }] }; rev += 1; };
    await post({ slug: 'book-a', countries: ['AE'], outside_india: true });
    assert.deepEqual((await CB.readList()).map((i) => i.slug).sort(), ['book-a', 'book-b', 'book-c']);
    assert.deepEqual(blobs.get('catalog:country-blocks').items.length, 3, 'pages and checkout read the KV copy');

    const map = await CB.blockMap();
    for (const c of ['AE', 'GB', 'US', 'IT']) assert.equal(CB.isBlockedIn(map['book-b'], c), true, c);
    assert.equal(CB.isBlockedIn(map['book-b'], 'IN'), false);

    const undone = await post({ slug: 'book-a', countries: ['AE'], outside_india: false });
    assert.deepEqual(undone.body, { slug: 'book-a', outside_india: false, countries: ['AE'] });
  } finally {
    bindings.bindEnv(null);
    if (before) blobs.set('catalog:country-blocks', before); else blobs.delete('catalog:country-blocks');
    CB._reset();
  }
});

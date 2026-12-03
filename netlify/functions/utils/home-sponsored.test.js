'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildSponsored, SPONSORED } = require('./home-sponsored');

const CONFIG = { eyebrow: 'Sponsored', title: 'T', sub: 'S', slugs: ['a', 'b', 'c'], names: { a: 'Book A' } };
const rows = [
  { slug: 'a', title: 'A long marketplace title', author: 'X', image_url: 'ia', original_price_inr: 799, is_active: true },
  { slug: 'b', title: 'B', author: '', image_url: 'ib', original_price_inr: 100, is_active: true },
  { slug: 'c', title: 'C', author: 'Z', image_url: 'ic', original_price_inr: null, is_active: true },
];
const deps = (over = {}) => ({
  products: async () => rows,
  price: async () => [{ slug: 'a', price: 559 }, { slug: 'b', price: 549, _no_cod: true }, { slug: 'c', price: 1099 }],
  hidden: async () => new Set(),
  ...over,
});

test('keeps the configured order, short names, till prices and a credible MRP only', async () => {
  const out = await buildSponsored(deps(), CONFIG);
  assert.deepStrictEqual(out.books.map((b) => b.slug), ['a', 'b', 'c']);
  assert.strictEqual(out.books[0].t, 'Book A');
  assert.strictEqual(out.books[0].p, '₹ 559');
  assert.strictEqual(out.books[0].op, '₹ 799');
  assert.strictEqual(out.books[1].op, '');            // MRP below price is not shown
  assert.strictEqual(out.books[1].no_cod, true);
  assert.strictEqual(out.books[0].url, '/product/a/');
});

test('drops sold-out, removed, hidden, inactive and unpriced books', async () => {
  const out = await buildSponsored(deps({
    products: async () => rows.map((r) => (r.slug === 'c' ? { ...r, is_active: false } : r)),
    price: async () => [{ slug: 'a', price: 559, _sold_out: true }, { slug: 'b', price: 549 }, { slug: 'c', price: 1099 }],
    hidden: async () => new Set(['b']),
  }), CONFIG);
  assert.strictEqual(out, null);
});

test('no books configured means no strip', async () => {
  assert.strictEqual(await buildSponsored(deps(), { ...CONFIG, slugs: [] }), null);
});

test('the live config sponsors the three Roman English Umera Ahmed listings', () => {
  assert.strictEqual(SPONSORED.slugs.length, 3);
  assert.ok(SPONSORED.slugs.every((s) => /kamil|hayat/.test(s)));
});

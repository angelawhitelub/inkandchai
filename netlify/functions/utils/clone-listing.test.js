'use strict';

// Admin "Copy Listing" (owner, 19 Dec 2026): a clone with its own product ID.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const blobs = new Map();
const tables = {};
const broken = new Set();
let beforeInsert = null;

const like = (v, pattern) => new RegExp('^' + pattern.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$').test(String(v).toLowerCase());
function from(name) {
  const rows = (tables[name] = tables[name] || []);
  let hit = (r) => true; let write = null; let max = Infinity;
  const run = async () => {
    if (broken.has(name)) return { data: null, error: { message: `${name} is down` } };
    if (write?.op === 'update') { rows.filter(hit).forEach((r) => Object.assign(r, write.row)); return { data: null, error: null }; }
    if (write) {
      if (write.op === 'insert' && beforeInsert) { const f = beforeInsert; beforeInsert = null; f(); }
      const at = rows.findIndex((r) => r.slug === write.row.slug);
      if (at >= 0 && write.op === 'insert') return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
      if (at >= 0) rows[at] = { ...rows[at], ...write.row }; else rows.push({ ...write.row });
      return { data: [{ ...write.row }], error: null };
    }
    return { data: rows.filter(hit).slice(0, max).map((r) => ({ ...r })), error: null };
  };
  const q = {
    select: () => q, limit: (n) => { max = n; return q; },
    like: (c, p) => { hit = (r) => like(r[c], p); return q; },
    ilike: (c, p) => { hit = (r) => like(r[c], p); return q; },
    eq: (c, v) => { hit = (r) => r[c] === v; return q; },
    insert: (row) => { write = { op: 'insert', row }; return q; },
    upsert: (row) => { write = { op: 'upsert', row }; return q; },
    update: (row) => { write = { op: 'update', row }; return q; }, not: () => q, neq: () => q,
    single: async () => { const r = await run(); return { data: r.data && r.data[0], error: r.error }; },
    maybeSingle: async () => { const r = await run(); return { data: (r.data && r.data[0]) || null, error: r.error }; },
    then: (ok, no) => run().then(ok, no),
  };
  return q;
}
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@netlify/blobs') return {
    getStore: (name) => ({
      get: async (key) => blobs.get(`${name}:${key}`) ?? null,
      setJSON: async (key, v) => { blobs.set(`${name}:${key}`, JSON.parse(JSON.stringify(v))); },
    }),
  };
  if (id === '@supabase/supabase-js') return { createClient: () => ({ from }) };
  if (id === './utils/admin-auth') return { requireAdmin: () => null };
  if (id === './utils/purge-cache') return { purgeCacheTags: async () => ({ purged: true }), purgeProducts: async () => ({}) };
  return realLoad.call(this, id, ...rest);
};
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://db.test';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test';
const create = require('../create-product-listing').handler;
const { productId } = require('./product-id');
const { getCatalogIndex } = require('./pricing');
const CB = require('./country-blocks');

const post = async (body) => {
  const r = await create({ httpMethod: 'POST', headers: {}, body: JSON.stringify({ price_inr: 275, image_url: 'https://inkandchai.in/x.jpg', ...body }) });
  return { status: r.statusCode, body: JSON.parse(r.body) };
};
const slugs = () => tables.custom_products.map((r) => r.slug);

test('a copy gets its own product ID and page, and the original is untouched', async () => {
  tables.custom_products = [{ slug: 'tales-of-the-ten-princes', title: 'Tales of the Ten Princes', price_inr: 275, isbn: '9780143104224' }];
  const original = { ...tables.custom_products[0] };
  const r = await post({ mode: 'create', title: 'Tales of the Ten Princes', sales_from_slug: 'tales-of-the-ten-princes', copy_settings_from: 'tales-of-the-ten-princes' });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal(r.body.product.slug, 'tales-of-the-ten-princes-2');
  assert.equal(r.body.product_id, productId('tales-of-the-ten-princes-2'));
  assert.notEqual(r.body.product_id, productId('tales-of-the-ten-princes'));
  assert.equal(r.body.url, '/product/tales-of-the-ten-princes-2/');
  assert.deepEqual(r.body.settings, { copied: [], failed: [] });
  assert.deepEqual(tables.custom_products[0], original);
});

test('copies of a long title never overwrite each other', async () => {
  const title = 'The Extraordinary and Very Long Title of a Book That Goes On and On Past Eighty Characters Easily';
  tables.custom_products = [];
  for (let i = 0; i < 4; i += 1) assert.ok((await post({ mode: 'create', title })).status < 300);
  assert.equal(new Set(slugs()).size, 4);
  assert.equal(slugs().length, 4);
  assert.ok(slugs().every((s) => s.length <= 80));
});

test('a copy never takes the address of a catalogue page or a deleted page', async () => {
  const taken = Object.keys(getCatalogIndex()).find((s) => /^[a-z]+(-[a-z]+)+$/.test(s) && s.length < 60);
  tables.custom_products = [];
  tables.deleted_products = [{ slug: `${taken}-2` }];
  const r = await post({ mode: 'create', title: taken.replace(/-/g, ' ') });
  assert.equal(r.body.product.slug, `${taken}-3`);
  // The table cannot be read: the published list answers instead.
  const D = require('./deleted-products');
  blobs.set(`${D.STORE}:${D.KEY}`, { slugs: [`${taken}-2`, `${taken}-4`] });
  broken.add('deleted_products');
  assert.equal((await post({ mode: 'create', title: taken.replace(/-/g, ' ') })).body.product.slug, `${taken}-5`);
  broken.clear();
});

test('two creates at the same moment: the second is refused, nothing is replaced', async () => {
  tables.custom_products = [];
  beforeInsert = () => tables.custom_products.push({ slug: 'same-moment', title: 'First', price_inr: 999 });
  const r = await post({ mode: 'create', title: 'Same Moment' });
  assert.ok(r.status >= 400);
  assert.match(r.body.error, /try again/);
  assert.equal(tables.custom_products[0].price_inr, 999);
  // An ordinary save of an existing listing still updates it.
  assert.ok((await post({ slug: 'same-moment', title: 'First', price_inr: 500 })).status < 300);
  assert.equal(tables.custom_products.length, 1);
  assert.equal(Number(tables.custom_products[0].price_inr), 500);
});

test('the selling rules come along; price settings do not; what failed is named', async () => {
  tables.custom_products = [{ slug: 'rule-book', title: 'Rule Book', price_inr: 275 }];
  // Older rows keep upper-case letters in the slug.
  tables.product_cod_rules = [{ slug: 'Rule-Book', note: 'Prepaid only' }];
  tables.product_aplus_content = [{ slug: 'rule-book', heading: 'About', blocks: [{ heading: 'x' }], is_active: true }];
  tables.product_settings = [{ slug: 'rule-book', price_inr: 111, original_price_inr: 222, handling_days: 4 }];
  tables.product_free_delivery = [{ slug: 'another-book' }];
  tables.product_shipping_rules = [{ slug: 'rule-book', excluded_states: ['kerala'], excluded_pincodes: [] }];
  blobs.set('catalog:qty-limits', { items: [{ slug: 'rule-book', max: 3 }] });
  await CB.setBlocks('rule-book', { countries: ['AE'], outsideIndia: true, title: 'Rule Book' });
  broken.add('product_shipping_rules');
  const r = await post({ mode: 'create', title: 'Rule Book', copy_settings_from: '/product/rule-book/' });
  broken.clear();
  assert.deepEqual(r.body.settings.copied.sort(), ['A+ content', 'COD off', 'blocked countries', 'handling time', 'most copies per order'].sort());
  assert.deepEqual(r.body.settings.failed, ['delivery exclusions']);
  const of = (t) => tables[t].find((x) => x.slug === 'rule-book-2');
  assert.equal(of('product_cod_rules').note, 'Prepaid only');
  assert.equal(of('product_aplus_content').heading, 'About');
  assert.equal(of('product_settings').handling_days, 4);
  assert.equal(of('product_settings').price_inr, undefined);
  assert.equal(of('product_free_delivery'), undefined);
  const b = (await CB.readList()).find((i) => i.slug === 'rule-book-2');
  assert.deepEqual([b.outside_india, b.countries], [true, ['AE']]);
  // An ordinary new listing copies nothing.
  assert.equal((await post({ mode: 'create', title: 'Plain Book' })).body.settings, undefined);
});

test('a copy never takes an address that _redirects forwards elsewhere', async () => {
  const text = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../public/_redirects'), 'utf8');
  const inFile = [...text.matchAll(/^\/product\/([^/\s*:]+)\/?\s/gm)].map((m) => m[1].toLowerCase());
  const listed = require('./redirected-slugs');
  assert.ok(inFile.length > 0);
  assert.deepEqual([...listed].sort(), [...new Set(inFile)].sort(), 'utils/redirected-slugs.js must match public/_redirects');
  tables.custom_products = [];
  const r = await post({ mode: 'create', title: 'Stop Letting Everything Affect You Hindi Edition' });
  assert.equal(r.body.product.slug, 'stop-letting-everything-affect-you-hindi-edition-2');
});

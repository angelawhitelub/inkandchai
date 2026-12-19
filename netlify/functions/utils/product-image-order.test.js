'use strict';

// The picture strip in the product editor (owner, 20 Dec 2026: "as soon as i
// try to change the main cover it changes to the old cover ... it became three
// same images"). Runs the admin page's own functions against the real
// create-product-listing handler and a small in-memory database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

let tables;
let failUpdate = false;
function from(name) {
  const rows = (tables[name] = tables[name] || []);
  const where = []; let write = null;
  const run = async () => {
    if (write?.op === 'update') {
      if (failUpdate) return { data: null, error: { message: 'timeout' } };
      rows.filter((r) => where.every((f) => f(r))).forEach((r) => Object.assign(r, write.row));
      return { data: null, error: null };
    }
    if (write) {
      const at = rows.findIndex((r) => r.slug === write.row.slug);
      if (at >= 0) Object.assign(rows[at], write.row); else rows.push({ ...write.row });
      return { data: [{ ...rows[at >= 0 ? at : rows.length - 1] }], error: null };
    }
    return { data: rows.filter((r) => where.every((f) => f(r))).map((r) => ({ ...r })), error: null };
  };
  const q = {
    select: () => q,
    eq: (c, v) => { where.push((r) => r[c] === v); return q; },
    neq: (c, v) => { where.push((r) => r[c] != null && r[c] !== v); return q; },
    not: (c, op, v) => { assert.deepEqual([op, v], ['is', null]); where.push((r) => r[c] != null); return q; },
    update: (row) => { write = { op: 'update', row }; return q; },
    upsert: (row) => { write = { op: 'upsert', row }; return q; },
    single: async () => { const r = await run(); return { data: r.data && r.data[0], error: r.error }; },
    then: (ok, no) => run().then(ok, no),
  };
  return q;
}
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@supabase/supabase-js') return { createClient: () => ({ from }) };
  if (id === './utils/admin-auth') return { requireAdmin: () => null };
  if (id === './utils/purge-cache') return { purgeCacheTags: async () => ({ purged: true }) };
  return realLoad.call(this, id, ...rest);
};
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://db.test';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test';
const save = require('../create-product-listing').handler;

const html = fs.readFileSync(path.join(__dirname, '../../../public/admin/index.html'), 'utf8');
const grab = (name) => (html.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}$`, 'm')) || [''])[0];
const CODE = ['isCustomListing', 'mergedProduct', 'customProductGallery', 'productImageStrip', 'renderCurrentProductImages',
  'saveProductGallery', 'moveProductImage', 'removeProductGalleryEntry'].map(grab).join('\n');

const SLUG = 'art-of-persuasion-tamil';
const pic = (n) => `https://pics.test/${n}.webp`;
function open(row) {
  const els = { prodCurrentImages: {}, prodImgOrderMsg: { style: {} }, prodVideoHint: { style: {} }, prodImageUrl: { value: '' }, prodImagePreview: { style: {} } };
  const calls = [];
  const ctx = {
    selectedProduct: row, prodImgMoving: false, console, Set, String, Number, Array, JSON, Error,
    document: { getElementById: (id) => els[id] || null },
    window: { iacIsVideoUrl: (u) => /\.mp4$/.test(u) },
    esc: (s) => String(s), scarcityOf: () => false, renderProductList() {}, confirm: () => true,
    alert: (m) => { calls.push('ALERT ' + m); },
    adminFetch: async (url, init) => {
      calls.push(url);
      if (url.endsWith('/update-product-override')) {
        const b = JSON.parse(init.body);
        return { ok: true, status: 200, json: async () => ({ override: { image_url: b.image_url, gallery_images: b.gallery_images } }) };
      }
      const r = await save({ httpMethod: 'POST', headers: {}, body: init.body });
      return { ok: r.statusCode < 300, status: r.statusCode, json: async () => JSON.parse(r.body) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(CODE, ctx);
  const shown = () => { ctx.renderCurrentProductImages(row); return [...els.prodCurrentImages.innerHTML.matchAll(/pics\.test\/([\w-]+)\.\w+"/g)].map((m) => m[1]); };
  return { ctx, els, calls, shown };
}
const listing = (cover, gallery, overrideCover) => {
  tables = {
    custom_products: [{ slug: SLUG, title: 'The Art of Persuasion Tamil', price_inr: 299, image_url: pic(cover), gallery_images: gallery.map(pic) }],
    product_overrides: overrideCover === undefined ? [] : [{ slug: SLUG, price_inr: 299, stock_qty: 7, image_url: overrideCover && pic(overrideCover), gallery_images: [] }],
  };
  return { ...tables.custom_products[0], shopify_id: 'CUSTOM:' + SLUG, override: tables.product_overrides[0] ? { ...tables.product_overrides[0] } : null };
};

test('★ on a listing whose price was saved: the new cover stays, no picture is lost or doubled', async () => {
  const row = listing('front', ['inside', 'back', 'standing', 'badge'], 'front');
  const p = open(row);
  assert.deepEqual(p.shown(), ['front', 'inside', 'back', 'standing', 'badge']);
  await p.ctx.moveProductImage(4, 0);
  assert.deepEqual(p.shown(), ['badge', 'front', 'inside', 'back', 'standing']);
  await p.ctx.moveProductImage(4, 0);
  await p.ctx.moveProductImage(1, 2);
  assert.deepEqual(p.shown(), ['standing', 'front', 'badge', 'inside', 'back']);
  const [c] = tables.custom_products; const [o] = tables.product_overrides;
  assert.equal(c.image_url, pic('standing'));
  assert.deepEqual(c.gallery_images, ['front', 'badge', 'inside', 'back'].map(pic));
  assert.equal(o.image_url, pic('standing'), 'the shop cards read this copy');
  assert.equal(o.stock_qty, 7, 'nothing else in the override changes');
  assert.equal(p.els.prodImageUrl.value, pic('standing'), 'the next main Save must not send the old cover back');
  assert.deepEqual(p.calls.filter((x) => x.startsWith('ALERT')), []);
});

test('a listing already damaged shows its real cover and heals on the next change', async () => {
  const row = listing('back', ['front', 'front', 'standing', 'badge'], 'front');
  const p = open(row);
  assert.deepEqual(p.shown(), ['back', 'front', 'standing', 'badge']);
  await p.ctx.moveProductImage(3, 0);
  assert.deepEqual(p.shown(), ['badge', 'back', 'front', 'standing']);
  assert.deepEqual(tables.custom_products[0].gallery_images, ['back', 'front', 'standing'].map(pic));
});

test('removing takes away the picture that was pressed, also after a doubled one', async () => {
  const row = listing('back', ['front', 'front', 'standing', 'badge'], 'front');
  const p = open(row);
  await p.ctx.removeProductGalleryEntry(2);
  assert.deepEqual(p.shown(), ['back', 'front', 'badge']);
  assert.equal(tables.custom_products[0].image_url, pic('back'));
});

test('listings without an override cover keep none', async () => {
  for (const cover of [undefined, null]) {
    const row = listing('front', ['inside'], cover);
    await open(row).ctx.moveProductImage(1, 0);
    assert.equal(tables.custom_products[0].image_url, pic('inside'));
    assert.equal(tables.product_overrides[0]?.image_url ?? null, null);
  }
});

test('if the second copy cannot be saved the admin is told, and pressing again works', async () => {
  const row = listing('front', ['inside'], 'front');
  const p = open(row);
  failUpdate = true;
  await p.ctx.moveProductImage(1, 0);
  failUpdate = false;
  assert.match(p.calls.at(-1), /^ALERT .*shop cards still show the old cover/);
  await p.ctx.moveProductImage(1, 0);
  assert.deepEqual(p.shown(), ['inside', 'front']);
  assert.equal(tables.product_overrides[0].image_url, pic('inside'));
});

test('catalogue books still keep their pictures in the override', async () => {
  tables = { custom_products: [], product_overrides: [] };
  const row = { slug: 'ikigai', title: 'Ikigai', price_inr: 299, shopify_id: '123', image_url: pic('base'), override: { image_url: pic('front'), gallery_images: [pic('inside')] } };
  const p = open(row);
  assert.deepEqual(p.shown(), ['front', 'inside']);
  await p.ctx.moveProductImage(1, 0);
  assert.deepEqual(p.shown(), ['inside', 'front']);
  assert.deepEqual(p.calls, ['/.netlify/functions/update-product-override']);
});

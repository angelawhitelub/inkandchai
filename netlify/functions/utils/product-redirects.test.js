'use strict';

// Product addresses that lead to another page (owner, 20 Dec 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');

const blobs = new Map();
const tables = {
  custom_products: [{ slug: 'old-book', title: 'Old Book' }, { slug: 'new-book', title: 'New Book' }, { slug: 'third-book', title: 'Third Book' }, { slug: 'dead-book', title: 'Dead Book' }],
  deleted_products: [{ slug: 'dead-book' }, { slug: 'Gone-Book' }],
};
const from = (name) => {
  let hit = () => true;
  const q = { select: () => q, limit: () => q, ilike: (c, v) => { hit = (r) => r[c].toLowerCase() === v.toLowerCase(); return q; },
    then: (ok, no) => Promise.resolve({ data: (tables[name] || []).filter(hit), error: null }).then(ok, no) };
  return q;
};
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@netlify/blobs') return { getStore: (n) => ({
    get: async (k) => blobs.get(`${n}:${k}`) ?? null,
    setJSON: async (k, v) => { blobs.set(`${n}:${k}`, JSON.parse(JSON.stringify(v))); },
  }) };
  if (id === '@supabase/supabase-js') return { createClient: () => ({ from }) };
  if (id === './utils/admin-auth') return { requireAdmin: () => null };
  return realLoad.call(this, id, ...rest);
};
const R = require('./product-redirects');
const admin = require('../admin-product-redirects').handler;

const post = async (body) => { const r = await admin({ httpMethod: 'POST', body: JSON.stringify(body) }); return { status: r.statusCode, body: JSON.parse(r.body) }; };
const get = async (slug) => JSON.parse((await admin({ httpMethod: 'GET', queryStringParameters: slug ? { slug } : {} })).body);
const go = (p) => R.locationFor(new URL(p, 'https://inkandchai.in'));
const clear = () => { blobs.clear(); R._reset(); };

test('what can be pasted, and what is refused', () => {
  for (const v of ['new-book', '/product/new-book', 'product/new-book/', 'inkandchai.in/product/new-book/', 'https://www.inkandchai.in/product/new-book/?utm_source=x&srsltid=1#top']) {
    assert.deepEqual(R.cleanTo(v), { to: '/product/new-book/' }, v);
  }
  assert.deepEqual(R.cleanTo('https://inkandchai.in/bestsellers/?shelf=hindi'), { to: '/bestsellers/?shelf=hindi' });
  assert.deepEqual(R.cleanTo('/'), { to: '/' });
  assert.deepEqual(R.cleanTo('/product/5-hindi-bestsellers-combo-set-of-5-books-MBO-5/'), { to: '/product/5-hindi-bestsellers-combo-set-of-5-books-MBO-5/' });
  for (const v of ['https://amazon.in/dp/1', '//evil.com/x', '/\\evil.com', 'javascript:alert(1)', 'https://inkandchai.in.evil.com/', 'https://inkandchai.in@evil.com/', 'http://inkandchai.in:8080/', '/admin/', '/.netlify/functions/x', 'new book', '']) {
    assert.ok(R.cleanTo(v).error, v);
  }
  assert.deepEqual(R.cleanFrom('https://inkandchai.in/product/Old-Book/?a=1'), { slug: 'old-book' });
  for (const v of ['https://inkandchai.in/books/', 'https://amazon.in/product/x/', '/']) assert.ok(R.cleanFrom(v).error, v);
});

test('a book on sale asks first, then its page leads to the other book and keeps the ad codes', async () => {
  clear();
  let r = await post({ from: 'old-book', to: '/product/new-book/' });
  assert.equal(r.status, 409);
  assert.deepEqual([r.body.needs_confirm, r.body.title], [true, 'Old Book']);
  r = await post({ from: 'old-book', to: '/product/new-book/', confirm_live: true, check_only: true });
  assert.deepEqual(r.body, { to: '/product/new-book/' });
  assert.equal(await go('/product/old-book/'), null, 'asking and checking save nothing');

  r = await post({ from: 'old-book', to: 'https://inkandchai.in/product/new-book/', confirm_live: true });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.to, r.body.target_title], ['/product/new-book/', 'New Book']);
  for (const p of ['/product/old-book/', '/product/old-book', '/product/Old-Book/', '/product/old%2Dbook/', '/product/old-book/index.html']) {
    assert.equal(await go(p), 'https://inkandchai.in/product/new-book/', p);
  }
  assert.equal(await go('/product/old-book/?gclid=abc&utm_source=google'), 'https://inkandchai.in/product/new-book/?gclid=abc&utm_source=google');
  for (const p of ['/product/new-book/', '/product/old-book-2/', '/books/', '/old-book/']) assert.equal(await go(p), null, p);
  assert.deepEqual(await R.hiddenSlugs(), ['old-book']);
  assert.deepEqual((await get('new-book')).aliases, ['old-book']);

  await post({ from: 'old-book', to: '' });
  assert.equal(await go('/product/old-book/'), null);
  assert.deepEqual((await get()).items, []);
});

test('a deleted or mistyped address needs no question and hides no card', async () => {
  clear();
  for (const f of ['gone-book', 'never-existed']) assert.equal((await post({ from: f, to: '/product/new-book/' })).status, 200, f);
  assert.equal(await go('/product/gone-book/'), 'https://inkandchai.in/product/new-book/');
  assert.deepEqual(await R.hiddenSlugs(), []);
  assert.deepEqual((await get('new-book')).aliases.sort(), ['gone-book', 'never-existed']);
});

test('never a dead end: missing, deleted and already-forwarded targets are refused', async () => {
  clear();
  const refused = async (to) => { const r = await post({ from: 'old-book', to, confirm_live: true }); assert.equal(r.status, 400, to); return r.body.error; };
  assert.match(await refused('/product/no-such-book/'), /no book at that address/);
  assert.match(await refused('/product/dead-book/'), /deleted/);
  assert.match(await refused('/product/old-book/'), /same page/);
  tables.custom_products.push({ slug: 'cant-hurt-me-hindi-goggins', title: 'x' });
  assert.match(await refused('/product/cant-hurt-me-hindi-goggins/'), /already leads/);
  assert.deepEqual((await get()).items, []);
});

test('chains make one jump, and circles are refused', async () => {
  clear();
  await post({ from: 'old-book', to: 'new-book', confirm_live: true });
  await post({ from: 'new-book', to: 'third-book', confirm_live: true });
  assert.equal(await go('/product/old-book/'), 'https://inkandchai.in/product/third-book/');
  assert.equal((await get('old-book')).final, '/product/third-book/');
  const r = await post({ from: 'third-book', to: 'old-book', confirm_live: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /circle/);
  assert.equal((await get()).items.length, 2);
  // A circle that got into the list some other way serves the page instead of looping.
  blobs.set('catalog:product-redirects', { items: [{ from: 'a', to: '/product/b/' }, { from: 'b', to: '/product/a/' }, { from: 'c', to: '//evil.com/' }] });
  R._reset();
  assert.equal(await go('/product/a/'), null);
  assert.equal(await go('/product/c/'), null);
});

test('redirected books leave the feeds and the sitemap, the rest stays', () => {
  const item = (s, tag) => `    <item>\n      <g:id>${s}</g:id>\n      <${tag}>https://inkandchai.in/product/${s}/</${tag}>\n    </item>\n`;
  const feed = `<channel>\n<link>https://inkandchai.in</link>\n${item('old-book', 'g:link')}${item('old-book-2', 'g:link')}${item('keep', 'link')}</channel>`;
  const f = R.dropFromFeed(feed, new Set(['old-book']));
  assert.equal(f.removed, 1);
  assert.equal(f.xml, feed.replace(item('old-book', 'g:link'), ''));
  assert.equal(R.dropFromFeed(feed, new Set()).xml, feed);
  const map = '<urlset>\n  <url><loc>https://inkandchai.in/</loc></url>\n  <url><loc>https://inkandchai.in/product/old-book/</loc></url>\n</urlset>';
  assert.equal(R.dropFromSitemap(map, new Set(['old-book'])).xml, '<urlset>\n  <url><loc>https://inkandchai.in/</loc></url>\n</urlset>');
});

test('the Worker redirects after the country block and before the deleted check, uncached', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../../worker/index.js'), 'utf8');
  const at = (s) => { const i = src.indexOf(s); assert.ok(i > 0, s); return i; };
  const redirect = at('await productRedirects.locationFor(url)');
  assert.ok(at('if (await countryBlockedPage(request, url)) return blockedPage();') < redirect);
  assert.ok(redirect < at('if (gone.has(deletedSlug)) return gonePage(deletedSlug);'));
  assert.match(src.slice(redirect, redirect + 400), /status: 301, headers: \{ Location: location, 'Cache-Control': 'no-store' \}/);
});

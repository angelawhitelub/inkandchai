'use strict';

// The eBooks page is hidden (owner, 20 Dec 2026). The files stay so it can come
// back, but no page, sitemap or assistant may send a customer there meanwhile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('every eBooks address goes to the Books page, for now', () => {
  const rules = read('public/_redirects').split('\n').map((l) => l.trim().split(/\s+/).join(' '));
  assert.ok(rules.includes('/ebooks /books/ 302'));
  assert.ok(rules.includes('/ebooks/* /books/ 302'));
  assert.ok(fs.existsSync(path.join(ROOT, 'public/books/index.html')));
});

test('no page, template or sitemap links to it', () => {
  const files = ['public/checkout/index.html', 'generate_site.py', 'netlify/functions/product-page.js'];
  for (const slug of fs.readdirSync(path.join(ROOT, 'public/product'))) {
    const p = `public/product/${slug}/index.html`;
    if (fs.existsSync(path.join(ROOT, p))) files.push(p);
  }
  for (const p of files) assert.ok(!read(p).includes('href="/ebooks/'), p);
  assert.ok(!read('public/sitemap.xml').includes('/ebooks/'));
  assert.ok(!read('generate_site.py').includes('"/ebooks/"'));
});

test('Ink AI no longer offers eBooks', () => {
  const ai = read('netlify/functions/ink-ai.js');
  assert.ok(!ai.includes('/ebooks/'));
  assert.match(ai, /The shop sells printed books only\./);
});

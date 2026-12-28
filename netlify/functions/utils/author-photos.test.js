'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const A = require('./author-photos');
const IMAGES = path.join(__dirname, '../../../public/images/authors');

test('every photo exists, is small, and carries a photographer, source and licence', () => {
  const keys = Object.keys(A.AUTHORS);
  assert.ok(keys.length >= 25);
  for (const k of keys) {
    const a = A.AUTHORS[k];
    const size = fs.statSync(path.join(IMAGES, `${k}.webp`)).size;
    assert.ok(size > 1500 && size < 40000, `${k}: ${size} bytes`);
    assert.ok(a.name && a.by && a.bio.length > 30, k);
    assert.match(a.source, /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/, k);
    assert.ok(A.LICENCE_URL[a.licence], `${k}: licence ${a.licence} must allow use in a shop`);
  }
  assert.equal(fs.readdirSync(IMAGES).length, keys.length, 'no file without a credit');
});

test('a book has one author photo; other books have none', () => {
  const all = Object.values(A.AUTHORS).flatMap((a) => a.books);
  assert.equal(new Set(all).size, all.length);
  assert.equal(A.photoHtml('some-other-book') + A.creditHtml('some-other-book') + A.blockHtml(''), '');
});

test('photo and credit, and a whole block for a page without an author text', () => {
  const slug = A.AUTHORS['elif-shafak'].books[0];
  assert.match(A.photoHtml(slug), /src="\/images\/authors\/elif-shafak\.webp" alt="Elif Shafak"/);
  const html = A.blockHtml(slug);
  assert.match(html, /About the author/);
  assert.match(html, /creativecommons\.org\/licenses\/by-sa\/4\.0\//);
  assert.match(html, /cropped/);
});

test('a new book is matched by the author name on its page', () => {
  const key = (name, title) => { const a = A.authorFor('a-new-book', name, title); return a ? a.key : null; };
  assert.equal(key('by Elif Shafak', 'A New Novel'), 'elif-shafak');
  assert.equal(key(' by Dr. Andrew Huberman ', 'Protocols'), 'andrew-huberman');
  assert.equal(key('by Umera Ahmad'), 'umera-ahmed');
  assert.equal(key('by Herve Commere'), 'herve-commere');
  assert.match(A.blockHtml('a-new-book', 'by Elif Shafak'), /elif-shafak\.webp/);
});

test('two authors, a combo, or a name that is only similar gets no photo', () => {
  for (const [n, t] of [['by Elif Shafak, Divya Prakash Dubey'], ['by Elif Shafak &amp; Someone'], ['by Elif Shafak and Someone'],
    ['by Dr Andrew Huberman', 'Protocols + Outlive Combo of 2'], ['by Elif'], ['by Elif Shafak Junior'], ['by Various'], ['by '], ['']]) {
    assert.equal(A.authorFor('a-new-book', n, t), null, `${n} | ${t}`);
  }
});

test('no two authors share a name', () => {
  const names = Object.values(A.AUTHORS).flatMap((a) => [a.name, ...(a.also || [])]).map((n) => n.toLowerCase());
  assert.equal(new Set(names).size, names.length);
});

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

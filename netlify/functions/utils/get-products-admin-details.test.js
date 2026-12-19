'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const fn = require('../get-products-admin');

test('custom product rows carry every "Other details" field the editor re-saves (Published wiped, 8 Dec)', () => {
  const row = { format: 'Paperback', language: 'Roman English', pages: 320, dimensions: '14 x 21 cm', weight_grams: 300, edition: '1st', published_on: '14 December 2026', reading_age: null };
  assert.deepEqual(fn._test.bookDetails(row), row);
  // Every field the editor sends back for a custom product must come from the list.
  const admin = fs.readFileSync(path.join(__dirname, '../../../public/admin/index.html'), 'utf8');
  const from = admin.indexOf('const customPayload = {');
  const block = admin.slice(from, admin.indexOf("adminFetch('/.netlify/functions/create-product-listing'", from));
  for (const k of fn._test.DETAIL_KEYS) assert.ok(block.includes(`${k}:`), `${k} is saved by the editor`);
  const src = fs.readFileSync(path.join(__dirname, '../get-products-admin.js'), 'utf8');
  assert.equal((src.match(/\.\.\.bookDetails\(p\)/g) || []).length, 2, 'both the full list and ?q= search include the details');
});

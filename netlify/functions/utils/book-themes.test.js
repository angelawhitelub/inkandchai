'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const T = require('./book-themes');

test('night theme on the three Umera Ahmed Roman English pages only', () => {
  assert.deepStrictEqual(T.themeFor('peer-e-kamil-in-roman-english-by-umera-ahmad'), { theme: 'night', accent: 'peer' });
  assert.strictEqual(T.themeFor('aab-e-hayat-novel-in-roman-urdu-roman-english-by-umera-ahmad').accent, 'aab');
  assert.strictEqual(T.themeFor('PEER-E-KAMIL-AAB-E-HAYAT-BY-UMERA-AHMED-ROMAN-URDU-ROMAN-ENGLISH-EDITION-COMBO-O').accent, 'combo');
  assert.strictEqual(T.themeFor('atomic-habits'), null);
  assert.strictEqual(T.headHtml(null), '');
});

test('head html clears the light default without saving it, and the files exist', () => {
  const h = T.headHtml(T.themeFor('peer-e-kamil-in-roman-english-by-umera-ahmad'));
  assert.match(h, /removeAttribute\("data-theme"\)/);
  assert.ok(!/localStorage/.test(h));
  assert.match(h, new RegExp(`/css/book-theme-night\\.css\\?v=${T.VERSION}`));
  assert.match(h, new RegExp(`/js/book-theme-night\\.js\\?v=${T.VERSION}`));
  const pub = path.resolve(__dirname, '../../../public');
  assert.ok(fs.existsSync(path.join(pub, 'css/book-theme-night.css')));
  assert.ok(fs.existsSync(path.join(pub, 'js/book-theme-night.js')));
});

test('the Worker applies it on every product page path', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../../worker/index.js'), 'utf8');
  assert.strictEqual((src.match(/return withBookTheme\(await withReadingLists\(/g) || []).length, 3);
});

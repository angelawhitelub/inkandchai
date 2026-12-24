'use strict';

// Admin text / page size follows the display (owner, 22 Dec 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../../../public/admin/index.html'), 'utf8');
const at = html.indexOf("var KEY = 'iac_admin_size_adj'");
const src = html.slice(html.lastIndexOf('<script>', at) + 8, html.indexOf('</script>', at));

function open({ inner, outer = inner, dpr = 2, touch = false, store = {} }) {
  const val = { textContent: '', title: '' };
  const style = {};
  const handlers = {};
  const window = {
    innerWidth: inner, outerWidth: outer, devicePixelRatio: dpr,
    matchMedia: () => ({ matches: touch }),
    addEventListener: (type, fn) => { handlers[type] = fn; },
  };
  const box = {
    window, matchMedia: window.matchMedia, isFinite, parseFloat, Math, String,
    requestAnimationFrame: (fn) => { fn(); return 0; },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    document: { documentElement: { style }, getElementById: (id) => (id === 'fzVal' ? val : null), addEventListener: () => {} },
  };
  vm.runInNewContext(src, box);
  return {
    window, store, style,
    get label() { return val.textContent; },
    resize(to) { Object.assign(window, to); handlers.resize(); },
  };
}

test('Auto follows the display: laptop, Full HD, big monitor, phone', () => {
  assert.equal(open({ inner: 1366, dpr: 1 }).label, 'Auto 94%');
  assert.equal(open({ inner: 1470 }).label, 'Auto 94%');
  assert.equal(open({ inner: 1710 }).label, 'Auto 100%');
  assert.equal(open({ inner: 1920, dpr: 1 }).label, 'Auto 100%');
  assert.equal(open({ inner: 2560, dpr: 1 }).label, 'Auto 100%');
  assert.equal(open({ inner: 390, dpr: 3, touch: true }).label, 'Auto 100%');
  assert.equal(open({ inner: 1180, touch: true }).label, 'Auto 100%');
});

test('moving the window to another display changes the size at once', () => {
  const page = open({ inner: 1470 });
  assert.equal(page.style.zoom, '0.94');
  page.resize({ innerWidth: 1920, outerWidth: 1920, devicePixelRatio: 1 });
  assert.equal(page.style.zoom, '');
  page.resize({ innerWidth: 2560, outerWidth: 2560 });
  assert.equal(page.style.zoom, '');
});

test('browser zoom still works: it is not cancelled out', () => {
  // Chrome at 80% on a 1540px Mac: 1925 CSS px inside, pixel ratio 1.6.
  assert.equal(open({ inner: 1925, outer: 1540, dpr: 1.6 }).label, 'Auto 96%');
  // A side panel narrows the page without zoom: use the room that is left.
  assert.equal(open({ inner: 1350, outer: 1710, dpr: 2 }).label, 'Auto 94%');
});

test('a size picked before stays as it looked, and scales on another display', () => {
  const page = open({ inner: 1925, outer: 1540, dpr: 1.6, store: { iac_admin_font_scale: '0.7' } });
  assert.equal(page.label, '70%');
  page.resize({ innerWidth: 2400, outerWidth: 1920, devicePixelRatio: 0.8 });
  assert.equal(page.label, '73%');
  page.window.resetFontScale();
  assert.equal(page.label, 'Auto 100%');
});

test('A+ and A- change the size; back to the automatic size reads Auto', () => {
  const page = open({ inner: 1920, dpr: 1 });
  page.window.bumpFontScale(0.1);
  assert.equal(page.label, '110%');
  page.window.bumpFontScale(-0.1);
  assert.equal(page.label, 'Auto 100%');
  for (let i = 0; i < 12; i++) page.window.bumpFontScale(-0.1);
  assert.equal(page.label, '50%');
});

test('a phone-sized window does not fix an old size for every display', () => {
  const page = open({ inner: 600, store: { iac_admin_font_scale: '0.7' } });
  assert.equal(page.label, 'Auto 100%');
  page.resize({ innerWidth: 1710, outerWidth: 1710 });
  assert.equal(page.label, '70%');
});

'use strict';
// Every admin menu link and tab panel must be in TABS, or switchTab() sends the
// click to Orders and the tab "opens nothing" (📦 NDR, 3–5 Dec 2026).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('every admin tab link and panel is a known tab', () => {
  const s = fs.readFileSync(path.resolve(__dirname, '../../../public/admin/index.html'), 'utf8');
  const tabs = new Set([...s.match(/const TABS = \[(.*?)\];/)[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]));
  const links = [...s.matchAll(/data-tab="([a-z]+)"/g)].map((m) => m[1]);
  const panels = [...s.matchAll(/id="tab-([a-z]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set([...links, ...panels])].filter((t) => !tabs.has(t)), []);
});

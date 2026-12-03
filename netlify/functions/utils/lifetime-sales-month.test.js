'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { monthLabels } = require('./lifetime-sales');

test('cards get the monthly label only, never a real count', () => {
  const doc = {
    counts: { big: 1441 },
    yesterday: { day: '2026-12-03', counts: { big: 89, small: 1, mid: 4 }, carried: { copy: 70 } },
  };
  const out = monthLabels(doc, new Set(['mid']));
  assert.deepStrictEqual(out, { big: '2K+', copy: '2K+' });   // 89x30, 70x30; small = 30 < 50; mid hidden
  assert.ok(!JSON.stringify(out).includes('1441'));
  assert.deepStrictEqual(monthLabels(null, new Set()), {});
});

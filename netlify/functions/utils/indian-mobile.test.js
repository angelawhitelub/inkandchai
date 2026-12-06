'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { indianMobile, mobileProblem } = require('./indian-mobile');

test('indian mobile: exactly 10 digits 6-9, +91 / 0 prefixes stripped', () => {
  assert.equal(indianMobile('98113 26585'), '9811326585');
  assert.equal(indianMobile('+91 98113-26585'), '9811326585');
  assert.equal(indianMobile('919811326585'), '9811326585');
  assert.equal(indianMobile('09811326585'), '9811326585');
  assert.equal(indianMobile('98113265855'), null);      // IC-20261202-JUM7N: 11 digits
  assert.equal(indianMobile('981132658'), null);
  assert.equal(indianMobile('5811326585'), null);
  assert.equal(indianMobile(''), null);
  assert.match(mobileProblem('98113265855'), /has 11 digits \(98113265855\)/);
  assert.match(mobileProblem('5811326585'), /start with 6, 7, 8 or 9/);
  assert.equal(mobileProblem('9811326585'), '');
});

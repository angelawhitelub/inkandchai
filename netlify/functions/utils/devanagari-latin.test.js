'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { transliterate } = require('./devanagari-latin');
const { sanitizeAddressText } = require('./nimbuspost-import');

test('Hindi address becomes readable Latin instead of an empty line', () => {
  assert.equal(transliterate('बीकानेर राजस्थान'), 'bikaner rajasthan');
  assert.equal(transliterate('मकान नं. १२'), 'makan nan. 12');
  const line = sanitizeAddressText('लखोटे का चौक बीकानेर राजस्थान नियर नरसिंह जी टेंपल के पास', 200);
  assert.ok(line.length > 30, line);
  assert.match(line, /^lakhote ka chauk bikaner/);
});

test('English addresses are untouched', () => {
  assert.equal(transliterate('Flat 4B, Green Park'), 'Flat 4B, Green Park');
  assert.equal(sanitizeAddressText('Flat 4B, Green Park', 200), 'Flat 4B, Green Park');
});

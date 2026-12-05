'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { imagePrompt, noEmoji } = require('../generate-aplus-image')._lib;

test('A+ picture prompt: drawn from the module, emoji removed, no text/covers/real faces', () => {
  const p = imagePrompt({ title: 'Belonging', author: 'Sonia Gandhi', category: 'Biography', heading: '🌏 Bridging Cultures', body: 'From Italy to India.' });
  assert.match(p, /"Belonging" by Sonia Gandhi \(Biography\)/);
  assert.match(p, /Bridging Cultures\. From Italy to India\./);
  assert.doesNotMatch(p, /🌏/);
  assert.match(p, /no text/i);
  assert.match(p, /No book covers/);
  assert.match(p, /real, identifiable person/);
  assert.equal(noEmoji('👩‍🦳 An Intimate Portrait'), 'An Intimate Portrait');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { imagePrompt, noEmoji, pickImageModel } = require('../generate-aplus-image')._lib;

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

test('image model: newest gpt-image, full before mini, dall-e-3 last', () => {
  assert.equal(pickImageModel(['gpt-4.1', 'gpt-image-1-mini', 'gpt-image-1.5', 'dall-e-3']), 'gpt-image-1.5');
  assert.equal(pickImageModel(['gpt-image-2-mini', 'gpt-image-2', 'gpt-image-2-2026-10-01']), 'gpt-image-2');
  assert.equal(pickImageModel(['gpt-4o', 'dall-e-3']), 'dall-e-3');
  assert.equal(pickImageModel(['gpt-4o']), null);
});

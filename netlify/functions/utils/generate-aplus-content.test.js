'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shapeDraft, LIMITS } = require('../generate-aplus-content')._lib;

test('A+ draft: cover goes on the first module only, markdown is stripped, limits hold', () => {
  const out = shapeDraft({
    heading: '📖 Inside Belonging',
    intro: 'A memoir.',
    blocks: [
      { heading: '📖 The story', body: '**Bold** start\n## Heading\n• one\n• two' },
      { heading: '✨ Why it matters', body: 'x'.repeat(4000) },
      { heading: '', body: '' },
      { heading: 'a' }, { heading: 'b' }, { heading: 'c' }, { heading: 'd' },
    ],
  }, { title: 'Belonging', cover: 'https://cdn.example/cover.jpg' });
  assert.equal(out.heading, '📖 Inside Belonging');
  assert.equal(out.blocks.length, 5);
  assert.deepEqual(out.blocks[0], {
    layout: 'image-left', heading: '📖 The story', body: 'Bold start\nHeading\n• one\n• two',
    image_url: 'https://cdn.example/cover.jpg', image_alt: 'Belonging book cover',
  });
  assert.equal(out.blocks[1].layout, 'wide');
  assert.equal(out.blocks[1].image_url, '');
  assert.equal(out.blocks[1].body.length, LIMITS.block_body);
});

test('A+ draft: no https cover means text modules only, and a default heading', () => {
  const out = shapeDraft({ blocks: [{ heading: 'One', body: 'Text' }] }, { title: 'X', cover: 'data:image/png;base64,AAA' });
  assert.equal(out.heading, 'Discover more about this book');
  assert.equal(out.blocks[0].layout, 'wide');
  assert.equal(out.blocks[0].image_url, '');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { booksOf } = require('../admin-order-items');

test('book lines only, in order, with qty and slug; payment markers and blanks dropped', () => {
  const order = { cart_items: JSON.stringify([
    { title: 'Anxious People', qty: 2, price: 299, url: '/product/anxious-people/' },
    { _payment: { mode: 'partial_cod' } },
    { name: 'Vibe', quantity: '1' },
    { title: '  ' },
  ]) };
  assert.deepEqual(booksOf(order), [
    { title: 'Anxious People', qty: 2, price: 299, slug: 'anxious-people' },
    { title: 'Vibe', qty: 1, price: null, slug: null },
  ]);
  assert.deepEqual(booksOf({ cart_items: 'not json' }), []);
});

test('10%-paid order: the first book carries the payment terms and is still listed', () => {
  const terms = { mode: 'partial_cod', full_total: 500, deposit: 50, balance: 450, rate: 0.1 };
  const expected = [
    { title: 'Sample Book One', qty: 2, price: 150, slug: 'sample-book-one' },
    { title: 'Sample Book Two', qty: 1, price: 200, slug: 'sample-book-two' },
  ];
  for (const key of ['_payment', '__payment']) {
    const cart = [
      { title: 'Sample Book One', qty: 2, price: 150, slug: 'sample-book-one', [key]: terms },
      { title: 'Sample Book Two', qty: 1, price: 200, slug: 'sample-book-two' },
    ];
    assert.deepEqual(booksOf({ cart_items: cart }), expected, key);
    // Terms on a line of their own are not a book.
    assert.deepEqual(booksOf({ cart_items: [{ [key]: terms }, ...cart.slice(1)] }), expected.slice(1), `${key} alone`);
  }
});

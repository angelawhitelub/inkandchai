const test = require('node:test');
const assert = require('node:assert');
const ws = require('./xb-weight-slab');
const { slabCourier } = require('../xpressbees-ship');

const QUOTES = [
  { id: '2', name: 'Xpressbees 2 K.G', total_charges: 89, min_weight: 2000 },
  { id: '3', name: 'Xpressbees 5 K.G', total_charges: 142, min_weight: 5000 },
  { id: '6', name: 'Air Xpressbees 0.5 K.G', total_charges: 54, min_weight: 500 },
  { id: '4', name: 'Xpressbees 10 K.G', total_charges: 192, min_weight: 10000 },
  { id: '1', name: 'Surface Xpressbees 0.5 K.G', total_charges: 38, min_weight: 500 },
  { id: '12298', name: 'Xpressbees 1 K.G', total_charges: 87, min_weight: 1000 },
];
const built = (books) => ({ _meta: { books } });

test('book count: copies, and sets count their books', () => {
  assert.equal(ws.bookCount([{ title: 'Aab-E-Hayat', qty: 1 }, { title: 'Jannat Ke Pattay', qty: 1 }, { title: 'Peer e Kamil', qty: 1 }, { title: 'Amarbail', qty: 1 }]), 4);
  assert.equal(ws.bookCount([{ title: 'Peer e Kamil', qty: 2 }]), 2);
  assert.equal(ws.bookCount([{ title: 'Influence + Influencing the Masses Combo of 2', qty: 1 }]), 2);
  assert.equal(ws.bookCount([{ title: 'Atomic Habits + Psychology of Money + Ikigai + The Courage to Be Disliked | Set of 4 Bestselling Self Help Books', qty: 1 }]), 4);
  assert.equal(ws.bookCount([{ title: 'Panchatantra ki Laghu Kathayen - Collection of 10 Books', qty: 1 }]), 10);
  assert.equal(ws.bookCount([{ title: '100 Non-Negotiable Rules for Men', qty: 1 }]), 1);
});

test('slab: 1 book 0.5 kg, 2-3 books 1 kg, 4+ books 5 kg', () => {
  assert.equal(ws.slabFor(1).courier_id, '1');
  assert.equal(ws.slabFor(2).courier_id, '12298');
  assert.equal(ws.slabFor(3).courier_id, '12298');
  assert.equal(ws.slabFor(4).courier_id, '3');
  assert.equal(ws.slabFor(16).courier_id, '3');
});

test('courier: auto-ship default 0.5 kg is replaced by the slab', () => {
  assert.equal(slabCourier(QUOTES, built(1), { forceId: '1', priority: [] }).id, '1');
  assert.equal(slabCourier(QUOTES, built(3), { forceId: '1', priority: [] }).id, '12298');
  assert.equal(slabCourier(QUOTES, built(4), { forceId: '1', priority: [] }).id, '3');
  assert.equal(slabCourier(QUOTES, built(2), { priority: ['surface'] }).id, '12298');
});

test('courier: an explicit other courier still wins', () => {
  assert.equal(slabCourier(QUOTES, built(4), { forceId: '6', priority: [] }).id, '6');
});

test('courier: missing slab falls to the next heavier surface service, else a no_service refusal', () => {
  const no1kg = QUOTES.filter((q) => q.id !== '12298');
  assert.equal(slabCourier(no1kg, built(2), { forceId: '1', priority: [] }).id, '2');
  const only05 = QUOTES.filter((q) => ['1', '6'].includes(q.id));
  assert.throws(() => slabCourier(only05, built(5), { forceId: '1', priority: [] }), /not serviceable for this pincode.*Available:/);
  const { classifyXbError } = require('./xpressbees-errors');
  try { slabCourier(only05, built(5), { forceId: '1', priority: [] }); } catch (e) { assert.equal(classifyXbError(e.message).kind, 'no_service'); }
});

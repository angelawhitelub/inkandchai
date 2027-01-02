'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { holdFromReleases, holdFromSplit, preorderChecker, splitHeld, recentPreorder } = require('./preorder-hold');

const NOW = Date.parse('2026-11-06T06:00:00Z');
const order = (...cart_items) => ({ id: 'u1', razorpay_order_id: 'IC-1', cart_items });
const LIVE = { 'the-law-of-the-sublime-by-robert-greene': '2026-11-10', 'thought-rules-by-rhonda-byrne': '2026-11-24' };

test('a line for a book still ahead of its date holds the order', () => {
  const hold = holdFromReleases(order({ slug: 'the-law-of-the-sublime-by-robert-greene', title: 'The Law of the Sublime' }), LIVE, NOW);
  assert.equal(hold.kind, 'preorder');
  assert.equal(hold.release, '2026-11-10');
  assert.match(hold.reason, /before 9 Nov 2026/);
  assert.match(hold.reason, /The Law of the Sublime/);
});

test('an order with no pre-order in it goes', () => {
  assert.equal(holdFromReleases(order({ slug: 'verity', title: 'Verity' }), LIVE, NOW), null);
  assert.equal(holdFromReleases({ cart_items: null }, LIVE, NOW), null);
});

test('a mixed order waits for its latest book', () => {
  const hold = holdFromReleases(order(
    { slug: 'verity', title: 'Verity' },
    { slug: 'the-law-of-the-sublime-by-robert-greene', title: 'A' },
    { slug: 'thought-rules-by-rhonda-byrne', title: 'B' },
  ), LIVE, NOW);
  assert.equal(hold.release, '2026-11-24');
  assert.deepEqual(hold.titles, ['A', 'B']);
});

test("the book's current date wins over the stamp: moved earlier is free, moved later still waits", () => {
  assert.equal(holdFromReleases(order({ slug: 'released-early', title: 'X', _release: '2026-12-25' }), LIVE, NOW), null);
  const later = holdFromReleases(order({ slug: 'thought-rules-by-rhonda-byrne', title: 'B', _release: '2026-11-07' }), LIVE, NOW);
  assert.equal(later.release, '2026-11-24');
});

test('with the books unreadable the stamp on the line still holds it', () => {
  assert.equal(holdFromReleases(order({ slug: 'x', title: 'X', _release: '2026-11-20' }), null, NOW).release, '2026-11-20');
  assert.equal(holdFromReleases(order({ slug: 'x', title: 'X', _release: '2026-11-01' }), null, NOW), null);
});

test('the day before release the order is free, judged in IST', () => {
  const live = { x: '2026-11-10' };
  const stamped = order({ slug: 'x', title: 'X', _release: '2026-11-10' });
  for (const books of [null, live]) {
    assert.ok(holdFromReleases(stamped, books, Date.parse('2026-11-08T18:29:00Z')));      // 8 Nov, 23:59 IST
    assert.equal(holdFromReleases(stamped, books, Date.parse('2026-11-08T18:31:00Z')), null); // 9 Nov, 00:01 IST
  }
  assert.equal(holdFromReleases(stamped, {}, NOW), null);
});

test('a 10%-paid pre-order waits too: its payment terms sit on the book itself', () => {
  const o = order({ slug: 'thought-rules-by-rhonda-byrne', title: 'Thought Rules', _payment: { balance: 450 } });
  assert.equal(holdFromReleases(o, LIVE, NOW).release, '2026-11-24');
});

test('the nightly run also takes older pre-orders, from any time before release to a week after', () => {
  const o = order({ slug: 'x', title: 'X', _release: '2026-11-10', _payment: { balance: 1 } });
  assert.equal(recentPreorder(o, Date.parse('2026-10-20T06:00:00Z')), true);
  assert.equal(recentPreorder(o, Date.parse('2026-11-17T06:00:00Z')), true);
  assert.equal(recentPreorder(o, Date.parse('2026-11-18T06:00:00Z')), false);
  assert.equal(recentPreorder(order({ slug: 'verity', title: 'Verity' }), NOW), false);
});

test('a WhatsApp order line with only a title is matched to the book', () => {
  assert.equal(holdFromReleases(order({ title: 'The Law of the Sublime', qty: 1 }), LIVE, NOW).release, '2026-11-10');
  assert.equal(holdFromReleases(order({ title: 'Verity', qty: 1 }), LIVE, NOW), null);
  assert.equal(holdFromReleases(order({ title: 'The', qty: 1 }), { 'the-secret': '2026-11-10' }, NOW), null);
});

test('payment bookkeeping lines and a cart saved as text are handled', () => {
  const text = JSON.stringify([{ _payment: { balance: 10 }, slug: 'thought-rules-by-rhonda-byrne' }, { slug: 'the-law-of-the-sublime-by-robert-greene', title: 'L' }]);
  assert.equal(holdFromReleases({ cart_items: text }, LIVE, NOW).titles[0], 'L');
  assert.equal(holdFromReleases({ cart_items: 'not json' }, LIVE, NOW), null);
});

test('preorderChecker reads the books once and falls back to stamps if that fails', async () => {
  let reads = 0;
  const db = { from: () => { reads += 1; const b = { select: () => b, or: () => b, order: () => b, range: async () => ({ data: [{ slug: 'Soon', published_on: '20 November 2026' }], error: null }) }; return b; } };
  const check = await preorderChecker(db, NOW);
  const readsAfter = reads;
  assert.equal(check(order({ slug: 'soon', title: 'S' })).release, '2026-11-20');
  assert.equal(check(order({ slug: 'other', title: 'O' })), null);
  assert.equal(reads, readsAfter);

  const broken = { from: () => { const b = { select: () => b, or: () => b, order: () => b, range: async () => ({ data: null, error: { message: 'connection reset' } }) }; return b; } };
  const fallback = await preorderChecker(broken, NOW);
  assert.equal(fallback(order({ slug: 'x', title: 'X', _release: '2026-11-20' })).release, '2026-11-20');
});

test('splitHeld separates the orders', () => {
  const a = order({ slug: 'verity' });
  const b = order({ slug: 'the-law-of-the-sublime-by-robert-greene', title: 'L' });
  const { free, held } = splitHeld([a, b], (o) => holdFromReleases(o, LIVE, NOW));
  assert.deepEqual(free, [a]);
  assert.equal(held[0].order, b);
  assert.equal(held[0].release, '2026-11-10');
});

test('handling time: an order waits until its handover date (IST), then goes', () => {
  const { holdFromHandling, handoverISO } = require('./preorder-hold');
  // Placed 11 Nov, 20:12 IST; the book has 3 extra handling days → ships by 15 Nov.
  const placed = '2026-11-11T14:42:00Z';
  assert.equal(handoverISO(placed, 3), '2026-11-15');
  assert.equal(handoverISO('2026-11-11T20:00:00Z', 0), '2026-11-12'); // 01:30 IST: before the 03:00 cutoff
  const o = { created_at: placed, cart_items: [{ slug: 'slow-book', title: 'Slow Book' }, { slug: 'verity', title: 'Verity' }] };
  const H = { 'slow-book': 3 };
  const hold = holdFromHandling(o, H, Date.parse('2026-11-14T18:29:00Z')); // 14 Nov, 23:59 IST
  assert.equal(hold.kind, 'handling');
  assert.equal(hold.release, '2026-11-15');
  assert.match(hold.reason, /15 Nov 2026/);
  assert.match(hold.reason, /Slow Book \+3 days/);
  assert.equal(holdFromHandling(o, H, Date.parse('2026-11-14T18:31:00Z')), null); // 15 Nov, 00:01 IST
  // Books without handling days are never held.
  assert.equal(holdFromHandling({ created_at: placed, cart_items: [{ slug: 'verity' }] }, H, Date.parse(placed)), null);
  // Settings unreadable: the days stamped at checkout decide.
  assert.equal(holdFromHandling({ created_at: placed, cart_items: [{ slug: 'x', _handling_days: 2 }] }, null, Date.parse(placed)).release, '2026-11-14');
});

test('preorderChecker also holds for handling time, read once', async () => {
  const NOWH = Date.parse('2026-11-12T06:00:00Z');
  const db = { from: (table) => { const b = { select: () => b, or: () => b, order: () => b, not: () => b, gt: () => b,
    range: async () => ({ data: table === 'product_settings' ? [{ slug: 'Slow-Book', handling_days: 3 }] : [], error: null }) }; return b; } };
  const check = await preorderChecker(db, NOWH);
  const hold = check({ created_at: '2026-11-11T14:42:00Z', cart_items: [{ slug: 'slow-book', title: 'Slow Book' }] });
  assert.equal(hold.kind, 'handling');
  assert.equal(hold.release, '2026-11-15');
  assert.equal(check({ created_at: '2026-11-11T14:42:00Z', cart_items: [{ slug: 'verity' }] }), null);
});

// Owner, 2 Jan 2027: books of a split order that are still to come.
const parcel = (split, over = {}) => ({ id: 'u2', razorpay_order_id: 'IC-1-S2', source: 'split', created_at: '2027-01-02T17:00:00Z',
  cart_items: [{ slug: 'verity', title: 'Verity', _split: { of: 'IC-1', n: 2, ...split } }, { slug: 'dune', title: 'Dune' }], ...over });

test('a split shipment waits for its books: free from the day before they are expected, in IST', () => {
  const o = parcel({ wait: '2027-01-05' });
  const hold = holdFromSplit(o, Date.parse('2027-01-03T18:29:00Z'));             // 3 Jan, 23:59 IST
  assert.equal(hold.kind, 'split');
  assert.equal(hold.release, null, 'not a day anybody promised the customer');
  assert.deepEqual(hold.titles, ['Verity', 'Dune']);
  assert.match(hold.reason, /expected on 5 Jan 2027.*before 4 Jan 2027/);
  assert.equal(holdFromSplit(o, Date.parse('2027-01-03T18:31:00Z')), null);      // 4 Jan, 00:01 IST
});

test('with no day known it waits until the owner says the books are here', () => {
  assert.match(holdFromSplit(parcel({ wait: 'open' }), Date.parse('2030-01-01T00:00:00Z')).reason, /not here yet/);
  assert.equal(holdFromSplit(parcel({ ready_at: '2027-01-06T05:00:00Z' })), null);
  assert.equal(holdFromSplit(parcel({})), null, 'a split shipment without a wait ships like any order');
  assert.equal(holdFromSplit(order({ slug: 'verity', title: 'Verity', _split: { children: ['IC-1-S2'], wait: 'open' } })), null, 'the original never waits');
});

test('every courier path holds it, the XpressBees feed too, and "Push anyway" does not lift it', async () => {
  const now = Date.parse('2027-01-03T12:00:00Z');
  const bad = { from: () => { throw new Error('down'); } };
  const o = parcel({ wait: 'open' });
  for (const opts of [{}, { ignoreHandling: true }, { released: new Set(['IC-1-S2']) }]) {
    const holdFor = await preorderChecker(bad, now, { released: new Set(), ...opts });
    assert.equal(holdFor(o)?.kind, 'split');
    assert.equal(holdFor(order({ slug: 'verity', title: 'Verity' })), null);
  }
});

test('the nightly run finds a split shipment made long ago once its books are due or here', () => {
  const now = Date.parse('2027-02-01T15:30:00Z');
  assert.equal(recentPreorder(parcel({ wait: '2027-02-02' }), now), true);
  assert.equal(recentPreorder(parcel({ wait: '2027-01-30' }), now), true);
  assert.equal(recentPreorder(parcel({ ready_at: '2027-01-31T05:00:00Z' }), now), true);
  for (const s of [{}, { wait: 'open' }, { wait: '2027-01-10' }, { ready_at: '2027-01-10T05:00:00Z' }, { wait: 'open', ready_at: '2027-01-31T05:00:00Z' }]) {
    assert.equal(recentPreorder(parcel(s), now), false, JSON.stringify(s));
  }
});

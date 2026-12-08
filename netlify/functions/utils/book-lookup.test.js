'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findBookCover, lookupBook, parseQuantity, priceBooksList } = require('./book-lookup');
const { buildCartFromBooks, withCovers } = require('./push-bot-order');

test('explicit copy markers are read; numbers inside titles are not', () => {
  const cases = {
    'Who Moved My Cheese ×60': ['Who Moved My Cheese', 60],
    'Ikigai x2': ['Ikigai', 2], 'Ikigai 2x': ['Ikigai', 2], 'Ikigai * 3': ['Ikigai', 3],
    '2 x Ikigai': ['Ikigai', 2], '3 copies of Ikigai': ['Ikigai', 3],
    'Ikigai (2 copies)': ['Ikigai', 2], 'Ikigai - 3 pcs': ['Ikigai', 3], 'Ikigai qty 4': ['Ikigai', 4],
    'Harry Potter Vol 2': ['Harry Potter Vol 2', 1], 'Catch-22': ['Catch-22', 1], '1984': ['1984', 1],
    'Malcolm X': ['Malcolm X', 1], 'The 5 AM Club': ['The 5 AM Club', 1], 'Harry Potter (2)': ['Harry Potter (2)', 1],
  };
  for (const [line, [title, qty]] of Object.entries(cases)) assert.deepEqual(parseQuantity(line), { title, qty }, line);
});

test('the 1 Nov case: 60 copies are priced as 60, with free shipping', async () => {
  const lookupBook = async (t) => (/cheese/i.test(t) ? { title: 'Who Moved My Cheese?', price: 99, slug: 'who-moved-my-cheese' } : null);
  const p = await priceBooksList('Who Moved My Cheese ×60', 349, { lookupBook });
  assert.equal(p.subtotalRs, 5940);
  assert.equal(p.shippingRs, 0);
  assert.equal(p.copies, 60);
  assert.equal(p.items[0].unitPrice, 99);
  assert.equal(p.items[0].qty, 60);
});

test('the Orders cart carries the copies', async () => {
  assert.deepEqual(await buildCartFromBooks('Who Moved My Cheese ×60', 5940), [{ title: 'Who Moved My Cheese', qty: 60, price: 99 }]);
  const priceBooksList = async () => ({ items: [{ unitPrice: 250 }, { unitPrice: 400 }] });
  assert.deepEqual(await buildCartFromBooks('Ikigai ×2, Atomic Habits', 900, { priceBooksList }),
    [{ title: 'Ikigai', qty: 2, price: 250 }, { title: 'Atomic Habits', qty: 1, price: 400 }]);
  assert.deepEqual(await buildCartFromBooks('Ikigai', 299), [{ title: 'Ikigai', qty: 1, price: 299 }]);
});

test('a pasted Amazon title with " | " stays one cart line; unmatched titles share the total', async () => {
  const pasted = "System Design Interview Vol 1 & Vol 2 Combo Set by Alex Xu | An Insider's Guide to System Design Interviews | Complete 2 Books Collection";
  const priceBooksList = async () => ({ items: [{ unitPrice: 349, matched: false }] });
  assert.deepEqual(await buildCartFromBooks(pasted, 389, { priceBooksList }), [{ title: pasted, qty: 1, price: 389 }]);
  const two = async () => ({ items: [{ unitPrice: 450, matched: true }, { unitPrice: 349, matched: false }] });
  assert.deepEqual(await buildCartFromBooks('Designing Data-Intensive Applications, Database Internals', 698, { priceBooksList: two }),
    [{ title: 'Designing Data-Intensive Applications', qty: 1, price: 450 }, { title: 'Database Internals', qty: 1, price: 349 }]);
});

const WFF = { slug: 'without-fear-or-favour-by-sanjay-kishan-kaul', title: 'Without Fear or Favour by Sanjay Kishan Kaul', author: 'Sanjay Kishan Kaul, Jay Vinayak Ojha', price_inr: 549 };
const MIND = { slug: 'mind-without-fear', title: 'Mind Without Fear', author: 'Someone Else', price_inr: 199 };

test('the 4 Nov case: a listed custom book is found from the name the customer typed', async () => {
  const seen = [];
  const hit = await lookupBook('Without Fear or Favour by Sanjay Kaul', {
    staticBooks: [],
    findCustomProducts: async (t) => { seen.push(t); return [MIND, WFF]; },
  });
  assert.deepEqual(seen, ['Without Fear or Favour by Sanjay Kaul']);
  assert.equal(hit.slug, WFF.slug);
  // ₹549 stored; quoted at this week's swing price (utils/weekly-price).
  assert.equal(hit.price, require('./weekly-price').weeklyPrice(WFF.slug, 549));
  assert.equal(hit.source, 'custom');
});

test('a catalogue row sharing a couple of words is not quoted as the book', async () => {
  const hit = await lookupBook('Without Fear or Favour', { staticBooks: [], findCustomProducts: async () => [MIND] });
  assert.equal(hit, null);
});

test('a catalogue row with an extra word in the request still matches; no price means no match', async () => {
  const deps = { staticBooks: [], findCustomProducts: async () => [WFF] };
  assert.equal((await lookupBook('Without Fear or Favour Sanjay Kaul hardcover', deps)).slug, WFF.slug);
  assert.equal(await lookupBook('Without Fear or Favour', { staticBooks: [], findCustomProducts: async () => [{ ...WFF, price_inr: 0 }] }), null);
});

test('order lines get the cover of that book; an unmatched line, a failed or a slow lookup stays as it was', async () => {
  const cart = [{ title: 'Ikigai', qty: 1, price: 199 }, { title: 'Unlisted', qty: 1, price: 300 }, { title: 'Boom', qty: 1, price: 1 }, { title: 'Slow', qty: 1, price: 1 }];
  const findBookCover = (t) => {
    if (t === 'Boom') return Promise.reject(new Error('db down'));
    if (t === 'Slow') return new Promise(() => {});
    return Promise.resolve(t === 'Ikigai' ? '/images/ikigai.webp' : '');
  };
  assert.deepEqual(await withCovers(cart, { findBookCover, timeoutMs: 20 }), [{ title: 'Ikigai', qty: 1, price: 199, img: '/images/ikigai.webp' }, cart[1], cart[2], cart[3]]);
});

const coverOf = (title, books) => findBookCover(title, {
  findCustomProducts: async () => [],
  staticBooks: books.map(([t, image]) => ({ title: t, image })),
});

test('a cover needs the same main title: a near match is another book', async () => {
  const life = ['You Can Heal Your Life by Louise Hay', '/life.jpg'];
  assert.equal(await coverOf('You Can Heal Your Body (Hindi)', [life]), '');
  assert.equal(await coverOf('You Can Heal Your Body', [life]), '');
  assert.equal(await coverOf('Heartstopper Vol 6', [['Heartstopper Vol 5', '/5.jpg']]), '');
  assert.equal(await coverOf('Harry Potter', [['Harry Potter and the Goblet of Fire', '/hp.jpg']]), '');
  assert.equal(await coverOf('You Can Heal Your Life', [life]), '/life.jpg');
});

test('subtitle, author, tags, case and leading articles do not change which book it is', async () => {
  assert.equal(await coverOf('Heal Your Body', [['Heal Your Body: The Mental Causes for Physical Illness', '/h.jpg']]), '/h.jpg');
  assert.equal(await coverOf('forty rules of love by elif shafak', [['The Forty Rules of Love', '/f.jpg']]), '/f.jpg');
  assert.equal(await coverOf('Who Moved My Cheese', [['Who Moved My Cheese? #Trending', '/c.jpg']]), '/c.jpg');
  assert.equal(await coverOf('Without Fear or Favour by Sanjay Kaul', [['Without Fear or Favour by Sanjay Kishan Kaul', '/w.jpg']]), '/w.jpg');
});

test('a cover must be in the language asked for', async () => {
  const english = ['The Alchemist', '/en.jpg'];
  const hindi = ['(Hindi) The Alchemist', '/hi.jpg'];
  assert.equal(await coverOf('The Alchemist (Hindi)', [english]), '');
  assert.equal(await coverOf('The Alchemist', [hindi]), '');
  assert.equal(await coverOf('The Alchemist Hindi', [english, hindi]), '/hi.jpg');
});

test('a placeholder is not a cover, and the live catalogue is asked first', async () => {
  assert.equal(await coverOf('Ikigai', [['Ikigai', '/images/cover-coming-soon.png']]), '');
  assert.equal(await coverOf('Ikigai', [['Ikigai', '']]), '');
  const cover = await findBookCover('Ikigai', {
    findCustomProducts: async () => [{ title: 'Ikigai', image_url: '/live.webp' }],
    staticBooks: [{ title: 'Ikigai', image: '/old.jpg' }],
  });
  assert.equal(cover, '/live.webp');
});

test('a book whose page was taken down is never priced; the bot is told it was removed', async () => {
  const { lookupBook, priceBooksList } = require('./book-lookup');
  const staticBooks = [
    { title: 'The Secret', author: 'Rhonda Byrne', price: 299, slug: 'the-secret-by-rhonda-byrne', source: 'static', _titleTokens: ['secret', 'rhonda', 'byrne'] },
    { title: 'Atomic Habits', author: 'James Clear', price: 399, slug: 'atomic-habits', source: 'static', _titleTokens: ['atomic', 'habits', 'james', 'clear'] },
  ];
  const deps = { staticBooks, findCustomProducts: async () => [], deletedSlugSet: async () => new Set(['the-secret-by-rhonda-byrne']) };
  const gone = await lookupBook('the secret rhonda byrne', deps);
  assert.equal(gone.removed, true);
  assert.equal(gone.price, undefined);
  const live = await lookupBook('atomic habits', deps);
  assert.equal(live.price, require('./weekly-price').weeklyPrice('atomic-habits', 399));
  const lookup = (t) => lookupBook(t, deps);
  const priced = await priceBooksList('The Secret by Rhonda Byrne, Atomic Habits', 349, { lookupBook: lookup, limitMap: async () => ({}) });
  assert.deepEqual(priced.removed, ['The Secret']);
  assert.ok(priced.unmatched.includes('The Secret by Rhonda Byrne'));
  // Nothing removed: unchanged behaviour, and a KV failure fails open.
  const open = await lookupBook('the secret', { ...deps, deletedSlugSet: async () => { throw new Error('kv down'); } });
  assert.equal(open.price, 299);
});

test('a combo request finds the combo listing, never a single book (Peer-e-Kamil & Aab-e-Hayat, 8 Dec)', async () => {
  const { termsFor } = require('./search-candidates');
  assert.ok(!termsFor('Peer-e-Kamil & Aab-e-Hayat Combo').includes('and'), '"&" must not become a required word');
  const single = { title: 'Urdu Peer e Kamil', author: 'Umera Ahmed', price: 279, slug: 'urdu-peer-e-kamil', source: 'static', _titleTokens: ['urdu', 'peer', 'e', 'kamil', 'umera', 'ahmed'] };
  const combo = { slug: 'peer-e-kamil-aab-e-hayat-combo', title: 'Peer-e-Kamil & Aab-e-Hayat by Umera Ahmed | Roman Urdu (Roman English Edition) | Combo of 2 Books', author: 'Umera Ahmed', price_inr: 1099 };
  const hit = await lookupBook('Peer-e-Kamil & Aab-e-Hayat by Umera Ahmed Roman Urdu Combo', { staticBooks: [single], findCustomProducts: async () => [combo] });
  assert.equal(hit.slug, 'peer-e-kamil-aab-e-hayat-combo');
  // Combo not found at all: unmatched (flagged), not the single book's price.
  assert.equal(await lookupBook('Peer-e-Kamil & Aab-e-Hayat Combo', { staticBooks: [single], findCustomProducts: async () => [] }), null);
  // A plain title still finds the single book.
  assert.equal((await lookupBook('Urdu Peer e Kamil', { staticBooks: [single], findCustomProducts: async () => [] })).slug, 'urdu-peer-e-kamil');
});

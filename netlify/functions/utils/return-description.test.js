'use strict';
// Returns refused because the book is what its page says (utils/return-description).
const test = require('node:test');
const assert = require('node:assert/strict');
const RD = require('./return-description');
const { bookLanguageLabel } = require('./book-details');

const PAGES = {
  'blue-river-hindi': { title: 'Blue River in Hindi', format: 'Paperback', language: '' },
  'blue-river': { title: 'Blue River', format: 'Paperback', language: 'English' },
  'blue-river-roman': { title: 'Blue River in Roman English', format: 'Paperback', language: 'English' },
  'red-hill': { title: 'Red Hill', format: 'Hardcover', language: 'English' },
};
const db = { from: (t) => { let slug; const q = { select: () => q, eq: (k, v) => { slug = v; return q; }, maybeSingle: async () => ({ data: t === 'custom_products' ? PAGES[slug] || null : null }) }; return q; } };
const order = (slugs, created = '2027-01-05T10:00:00Z') => ({ created_at: created, cart_items: slugs.map((s) => ({ title: (PAGES[s] || {}).title || s, slug: s })) });
const run = (slugs, reason, read, o = {}) => {
  let asked = 0;
  const ord = order(slugs, o.created);
  return RD.check(db, { order: ord, items: ord.cart_items.map((i) => ({ title: i.title })), reason }, { ...o, aiRead: async () => { asked += 1; return read; } }).then((r) => ({ r, asked }));
};
const wants = (topic, wanted) => ({ kind: 'expected_other', topic, wanted });

test('expected a hardcover, the page says Paperback: refused, quoting the page', async () => {
  const { r } = await run(['blue-river'], 'I assumed the book was going to be a hardcover', wants('binding', 'hardcover'));
  assert.deepEqual(r.says, ['Format: Paperback']);
  assert.match(r.message, /product matches its description\. The product page says: Format: Paperback\./);
});

test('wanted another language than the page states: refused', async () => {
  assert.match((await run(['blue-river-roman'], 'i want fully in english version', wants('language', 'English'))).r.says[0], /^Language: Roman English/);
  assert.deepEqual((await run(['blue-river-hindi'], 'I wanted it in English', wants('language', 'English'))).r.says, ['Language: Hindi']);
  assert.deepEqual((await run(['blue-river'], 'I want this book in Hindi', wants('language', 'Hindi'))).r.says, ['Language: English']);
});

test('the page decides, not the AI: it states what they wanted, so the return goes on', async () => {
  assert.equal((await run(['red-hill'], 'I expected a hardcover', wants('binding', 'hardcover'))).r, null);
  assert.equal((await run(['blue-river'], 'I wanted English but this is Hindi', wants('language', 'English'))).r, null);
  // The AI names something the customer never said.
  assert.equal((await run(['blue-river'], 'I expected a nicer paperback', wants('binding', 'hardcover'))).r, null);
});

test('a fault, a wrong or doubtful copy, or a late parcel is never refused, and the AI is not asked', async () => {
  for (const why of ['Expected hardcover and the cover is damaged', 'Ordered English, got the wrong book in Hindi', 'This is a pirated paperback, not the original',
    'Hindi print is too small to read', 'pages missing in the paperback', 'It came late, I bought a hardcover elsewhere', 'Duplicate copy, not hardcover', 'paper quality is bad for a hardcover price']) {
    const { r, asked } = await run(['blue-river'], why, wants('binding', 'hardcover'));
    assert.equal(r, null, why); assert.equal(asked, 0, why);
  }
});

test('no reason, change of mind, an AI failure or an older order: a normal return', async () => {
  assert.equal((await run(['blue-river'], 'Returned within 7 days', wants('binding', 'hardcover'))).asked, 0);
  assert.equal((await run(['blue-river'], 'Changed my mind about the hardcover', { kind: 'other' })).r, null);
  assert.equal((await run(['blue-river'], 'I expected a hardcover', null)).r, null);
  const old = await run(['blue-river'], 'I expected a hardcover', wants('binding', 'hardcover'), { created: '2026-12-29T10:00:00Z' });
  assert.equal(old.r, null); assert.equal(old.asked, 0);
  assert.ok((await run(['blue-river'], 'I expected a hardcover', wants('binding', 'hardcover'), { created: '2026-12-29T10:00:00Z', anyDate: true })).r);
});

test('several books: every one must be as described, and an unknown page is never quoted', async () => {
  assert.equal((await run(['blue-river', 'red-hill'], 'I expected a hardcover', wants('binding', 'hardcover'))).r, null);
  assert.equal((await run(['no-such-page'], 'I expected a hardcover', wants('binding', 'hardcover'))).r, null);
});

test('the note is kept with the reason and read back for the customer', async () => {
  const note = RD.noteFor('I expected a hardcover', ['Format: Paperback']);
  assert.equal(RD.noteOf(note), 'the product matches its description (Format: Paperback)');
  assert.equal(RD.noteOf('I expected a hardcover'), '');
  const sent = [];
  const out = await RD.notifyRefused({ customer_email: 'asha@example.com', customer_name: 'Asha <b>', order_display_id: 'IC-1', items: [{ title: 'Blue River' }] }, ['Format: Paperback'], { sendEmail: async (m) => sent.push(m) });
  assert.equal(out.ok, true);
  assert.match(sent[0].html, /product matches its description/); assert.match(sent[0].html, /Asha/); assert.doesNotMatch(sent[0].html, /<b>,/);
});

test('the Language row follows an edition named in the title', () => {
  const l = (title, language = '') => bookLanguageLabel({ title, language });
  assert.match(l('Blue River in Roman Urdu (Roman English)', 'English'), /^Roman English/);
  assert.equal(l('Blue River Hindi Edition'), 'Hindi');
  assert.equal(l('Blue River + Red Hill Hindi Combo of 2'), 'Hindi');
  assert.equal(l('Blue River + Red Hill (Hindi)'), 'English');
  assert.equal(l('Learn Tamil in English'), 'English');
  assert.equal(l('Roman Stories'), 'English');
  assert.equal(l('Blue River Hindi Edition', 'Marathi'), 'Marathi');
});

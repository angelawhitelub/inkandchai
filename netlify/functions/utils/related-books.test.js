const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.resolve(__dirname, '../../..');
const rel = require(path.join(root, 'netlify/functions/utils/related-books'));
const cartJs = fs.readFileSync(path.join(root, 'public/js/cart.js'), 'utf8');

const book = (slug, title, extra = {}) => ({
  slug, url: `/product/${slug}/`, title, author: '', category: 'Fiction', tags: '', description: '',
  price: 299, img: 'x.webp', ...extra,
});

const pool = [
  book('hp1', "Harry Potter and the Philosopher's Stone by J.K. Rowling", { category: 'Kids Book', description: 'wizard school magic hogwarts' }),
  book('hp2', 'Harry Potter and the Chamber of Secrets', { author: 'J.K. Rowling', category: 'Kids Book', description: 'wizard hogwarts magic' }),
  book('hp1-hb', "Harry Potter and the Philosopher's Stone (Hardcover)", { category: 'Kids Book' }),
  book('hp-hi', 'Hindi Harry Potter aur Paras Pathar', { category: 'Hindi Books' }),
  book('colour', 'Magic Wizards Colouring Book for Kids', { category: 'Kids Book', description: 'wizard magic colouring' }),
  book('chm', "Can't Hurt Me (Paperback)", { category: 'All Self Help', description: 'discipline mental toughness navy seal goggins' }),
  book('nf', 'Never Finished', { category: 'All Self Help', description: 'discipline mental toughness goggins seal' }),
  book('chm-ta', "(Tamil) Can't Hurt Me", { category: 'All Self Help', description: 'discipline mental toughness goggins' }),
  book('cook', 'Indian Cooking Made Easy', { category: 'Cookery', description: 'recipes curry spices' }),
];

function ranked(slug, limit = 6) {
  const index = rel.buildIndex(pool);
  const base = pool.find((p) => p.slug === slug);
  return rel.rankRelated(base, pool, { index, exclude: new Set(), limit }).map((r) => r.product.slug);
}

test('a series comes first, and another format of the same book never appears', () => {
  const out = ranked('hp1');
  assert.equal(out[0], 'hp2');
  assert.ok(!out.includes('hp1-hb'), 'the hardback of the same book is not a recommendation');
});

test('another language edition is never shown on an English page', () => {
  assert.ok(!ranked('hp1').includes('hp-hi'));
  assert.ok(!ranked('chm').includes('chm-ta'));
  assert.equal(rel.langOf({ title: '(Tamil) The Psychology of Money' }), 'tamil');
  assert.equal(rel.langOf({ title: 'गोदान' }), 'hindi');
  assert.equal(rel.langOf({ title: 'Atomic Habits' }), 'english');
});

test('colouring and activity books stay off pages that are not one', () => {
  assert.ok(!ranked('hp1').includes('colour'));
});

test('an unrelated book is not shown just to fill the shelf', () => {
  assert.ok(!ranked('chm').includes('cook'));
  assert.deepEqual(ranked('chm'), ['nf']);
});

test('the author named in the title counts when the author field is blank', () => {
  assert.equal(rel.authorOf(pool[0]), 'j k rowling');
  assert.equal(rel.authorOf(pool[1]), 'j k rowling');
  assert.equal(rel.realAuthor('Various'), '');
  assert.equal(rel.realAuthor('Prakash Books'), '', 'a publisher is not an author');
});

test('"More by" only when the shelf really is that author, never with a blank name', () => {
  const rows = [pool[1], pool[1], pool[1]].map((p) => ({ product: p }));
  assert.deepEqual(rel.shelfHeading(pool[0], rows), { kind: 'author', author: 'J.K. Rowling' });
  assert.deepEqual(rel.shelfHeading(pool[5], rows), { kind: 'similar' });
});

test('format words do not make two books different', () => {
  assert.equal(rel.coreTitle("Can't Hurt Me (Paperback)"), rel.coreTitle("Can't Hurt Me (HARDCOVER)"));
  assert.equal(rel.coreTitle('Before the Coffee Gets Cold: A Novel'), 'before coffee gets cold');
});

test('the cart shows a single suggestion', () => {
  assert.match(cartJs, /&limit=1&exclude=/);
  assert.match(cartJs, /\.slice\(0, 1\);/);
});

test('product pages load the related shelf and never show an empty "More by"', () => {
  assert.match(cartJs, /initRelatedShelf\(\);/);
  assert.match(cartJs, /mode=related&limit=24&fill=1/);
  const gen = fs.readFileSync(path.join(root, 'generate_site.py'), 'utf8');
  assert.match(gen, /_own_author not in \("various", "unknown"\)/);
});

test('fill: a full shelf tops up past six with same-category books, related ones still first (owner 1 Dec 2026)', () => {
  const many = [book('base', 'Atomic Habits', { author: 'James Clear', category: 'All Self Help', description: 'habits routine change' })];
  for (let i = 0; i < 14; i++) many.push(book(`sh${i}`, `Self Help Volume ${String.fromCharCode(65 + i)}${i} Zebra${i}`, { category: 'All Self Help', description: `unrelated words q${i}` }));
  many.push(book('rel', 'The Clear Habit Journal', { author: 'James Clear', category: 'All Self Help', description: 'habits routine change' }));
  const index = rel.buildIndex(many);
  const base = many[0];
  const short = rel.rankRelated(base, many, { index, exclude: new Set(), limit: 12 });
  const full = rel.rankRelated(base, many, { index, exclude: new Set(), limit: 12, fill: true });
  assert.ok(short.length <= 6, `without fill the shelf stops at six (${short.length})`);
  assert.equal(full.length, 12);
  assert.equal(full[0].product.slug, 'rel');
  assert.ok(cartJs.includes('mode=related&limit=24&fill=1'), 'the PDP asks for a full shelf');
});

test('a mapped R2 cover carries the original as img_alt for the page to fall back on', () => {
  const s = rel.slim(book('x', 'X', { img: 'https://cdn.shopify.com/s/files/1/a.jpg?v=1' }));
  assert.match(s.img, /r2\.dev\/[0-9a-f]{24}-400\.webp$/);
  assert.equal(s.img_alt, 'https://cdn.shopify.com/s/files/1/a.jpg?v=1');
  assert.equal(rel.slim(book('y', 'Y', { img: 'https://example.com/y.webp' })).img_alt, '');
  assert.ok(cartJs.includes('p.img_alt'), 'the shelf uses the fallback');
});

test('product pages carry the New Arrivals and Browsing History shelves (owner 1 Dec 2026)', () => {
  assert.ok(cartJs.includes('/.netlify/functions/new-arrivals-custom'));
  assert.ok(cartJs.includes("const IAC_HISTORY_KEY = 'iac_recently_viewed'"));
  // the history never leaves the browser
  const block = cartJs.slice(cartJs.indexOf('function recordProductView'), cartJs.indexOf('function fillPdpShelf'));
  assert.ok(!/fetch\(/.test(block));
});

test('an adult book never gets children\'s books that only share a subtitle topic (Protocols, 1 Dec 2026)', () => {
  const p = [
    book('protocols', 'Protocols: An Operating Manual for the Human Body', { author: 'Andrew Huberman', category: 'Science', description: 'science based tools sleep focus health' }),
    book('kids1', '100 Things to Know About the Human Body', { category: 'Fiction', description: 'amazing facts' }),
    book('kids2', 'First Encyclopedia of the Human Body', { category: 'english' }),
    book('kids3', 'The Human Body', { category: 'Books', description: 'A fun book for kids aged 8 and up' }),
    book('adult', 'Own Your Body', { category: 'Books', description: 'health liver sleep science tools' }),
    book('hp1', 'Harry Potter and the Goblet of Fire', { category: 'Kids Book' }),
    book('hp2', 'Harry Potter and the Order of the Phoenix', { category: 'Kids Book' }),
  ];
  const index = rel.buildIndex(p);
  const out = rel.rankRelated(p[0], p, { index, exclude: new Set(), limit: 12, fill: true }).map((r) => r.product.slug);
  for (const k of ['kids1', 'kids2', 'kids3']) assert.ok(!out.includes(k), `${k} is a children's book`);
  assert.ok(out.includes('adult'), 'the adult health book stays');
  // A real series still comes first ('a series comes first' above covers the bonus).
  const hp = rel.rankRelated(p[5], p, { index, exclude: new Set(), limit: 6 });
  assert.equal(hp[0].product.slug, 'hp2');
});

test('a children\'s page does not fill up with grown-up books that only share a word', () => {
  const p = [
    book('k1', '100 Things to Know About the Human Body', { description: 'amazing body facts' }),
    book('k2', 'First Encyclopedia of the Human Body', { description: 'body facts' }),
    book('a1', 'Human Compatible', { description: 'artificial intelligence human control' }),
  ];
  const index = rel.buildIndex(p);
  const out = rel.rankRelated(p[0], p, { index, exclude: new Set(), limit: 6, fill: true }).map((r) => r.product.slug);
  assert.ok(out.includes('k2'));
  assert.ok(!out.includes('a1'));
});

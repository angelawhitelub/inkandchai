'use strict';
// Clone order with another book in place of one in the order (owner, 24 Dec
// 2026): one book out of a combo, and only names of live listings.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || 'test-signing-secret-for-clone';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://db.example.com';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test';

const { signAdminToken } = require('./admin-auth');
const { handler, _test } = require('../admin-clone-order');
const { findListed, nameKey } = require('../admin-product-search');

const COMBO = 'The Courage To Be Disliked + The Art of Persuasion | Set of 2 Books';
const order = {
  id: 'u1', razorpay_order_id: 'IC-20261201-ABCDE', status: 'delivered', tracking_id: '1', customer_name: 'Asha',
  customer_phone: '9876543210', customer_address: '12 MG Road, Pune, Maharashtra 411001', amount_paise: 32900,
  cart_items: [{ title: COMBO, slug: 'combo-2', qty: 1, price: 329, img: 'combo.webp', _payment: { mode: 'prepaid' } }, { title: 'Sapiens', slug: 'sapiens', qty: 1, price: 299 }],
};
const LISTED = [
  { slug: 'the-art-of-persuasion-74109', title: 'The Art of Persuasion', author: 'Bob Burg', price: '199.00', img: 'aop.jpg' },
  { slug: 'twin-a', title: 'Twin', price: '100' }, { slug: 'twin-b', title: 'Twin', price: '120' },
  { slug: 'gone', title: 'Gone Book', price: '100' },
];

/** custom_products answers with LISTED; every other table is empty. */
function db(orders = [order]) {
  const inserted = [];
  const rowsFor = { custom_products: LISTED.map((b) => ({ ...b, price_inr: b.price, image_url: b.img })), deleted_products: [], orders: [] };
  const from = (table) => {
    let rows = rowsFor[table] || [];
    const q = {
      select: () => q, limit: () => q, eq: (c, v) => { if (table === 'orders') rows = orders.filter((o) => o[c] === v); return q; },
      or: (f) => { const w = /title\.ilike\.%(.*?)%/.exec(f)?.[1]; const re = new RegExp(String(w).replace(/_/g, '.'), 'i'); rows = rows.filter((r) => re.test(r.title)); return q; },
      in: () => q, maybeSingle: async () => ({ data: rows[0] || null }),
      insert: async (row) => { inserted.push(row); return { error: null }; },
      then: (ok, bad) => Promise.resolve({ data: rows, error: null }).then(ok, bad),
    };
    return q;
  };
  return { from, inserted };
}
const resolve = async ([{ slug }]) => {
  const b = LISTED.find((x) => x.slug === slug);
  return { cart: b ? [{ slug, qty: 1, title: b.title, price: Number(b.price), _pid: 'ICTEST', ...(slug === 'gone' ? { _removed: true } : {}) }] : [] };
};
async function post(body, supabase = db(), role = 'support') {
  const event = { httpMethod: 'POST', path: '/.netlify/functions/admin-clone-order', body: JSON.stringify({ order_id: order.razorpay_order_id, ...body }),
    headers: { 'x-admin-token': signAdminToken({ sub: 'email:care@example.com', role }) } };
  const res = await handler(event, {}, { supabase, resolve });
  return { status: res.statusCode, body: JSON.parse(res.body), supabase };
}

test('staff can send one book of a combo; the copy carries the listing, not the combo', async () => {
  const r = await post({ dry_run: false, items: [{ index: 0, qty: 1, title: 'the art of  persuasion' }] });
  assert.equal(r.status, 200);
  assert.equal(r.supabase.inserted.length, 1);
  const row = r.supabase.inserted[0];
  assert.equal(row.razorpay_order_id, 'IC-20261201-ABCDE-N2');
  assert.equal(row.amount_paise, 0);
  const [line] = row.cart_items;
  assert.equal(row.cart_items.length, 1);
  assert.deepEqual([line.title, line.slug, line.url, line.price, line.qty, line._pid, line._payment], ['The Art of Persuasion', 'the-art-of-persuasion-74109', '/product/the-art-of-persuasion-74109/', 199, 1, 'ICTEST', undefined]);
  assert.notEqual(line.img, 'combo.webp');
  assert.equal(line._clone.by, 'care@example.com');
  assert.deepEqual(line._clone.changed, [{ from: COMBO, to: 'The Art of Persuasion' }]);
  assert.match(r.body.warnings.join(' '), /Sending "The Art of Persuasion" instead of "The Courage/);
});

test('a name that is not one listed product is refused, with the nearest listings', async () => {
  let r = await post({ dry_run: false, items: [{ index: 0, qty: 1, title: 'Art of Persuasion' }] });
  assert.equal(r.status, 400);
  assert.equal(r.body.index, 0);
  assert.deepEqual(r.body.suggestions.map((b) => b.slug), ['the-art-of-persuasion-74109']);
  assert.equal(r.supabase.inserted.length, 0);
  r = await post({ dry_run: false, items: [{ index: 0, qty: 1, title: 'A Book Nobody Lists' }] });
  assert.match(r.body.error, /No listed product/);
  r = await post({ items: [{ index: 0, qty: 1, title: '   ' }] });
  assert.match(r.body.error, /Type the name/);
  r = await post({ items: [{ index: 0, qty: 1, title: 'Gone Book' }] });
  assert.match(r.body.error, /no longer on the website/);
});

test('two listings with one name: the picked one is sent, and a made-up slug does not count', async () => {
  let r = await post({ items: [{ index: 0, qty: 1, title: 'Twin' }] });
  assert.equal(r.status, 400);
  assert.equal(r.body.suggestions.length, 2);
  r = await post({ items: [{ index: 0, qty: 1, title: 'Twin', slug: 'twin-b' }] });
  assert.equal(r.status, 200);
  r = await post({ items: [{ index: 0, qty: 1, title: 'Twin', slug: 'something-else' }] });
  assert.equal(r.status, 400);
});

test('an unchanged name keeps the saved line, and a product sent by the browser is ignored', async () => {
  const { items } = await _test.resolveItems(db(), order, [{ index: 1, qty: 2, title: 'SAPIENS', product: { title: 'Free laptop' } }], { resolve });
  assert.deepEqual(items, [{ index: 1, qty: 2 }]);
  const { row } = _test.buildClone(order, { items });
  assert.deepEqual([row.cart_items[0].title, row.cart_items[0].price, row.cart_items[0].qty], ['Sapiens', 299, 2]);
});

test('names match whatever the quotes, case and punctuation, in every script', async () => {
  assert.equal(nameKey('Can’t Hurt Me: (Hindi)'), nameKey("can't hurt me hindi"));
  assert.notEqual(nameKey('வசப்படுத்தும் கலை'), nameKey('வசப்படுத்தும் கல'));
  const r = await findListed(db(), { title: 'THE ART OF PERSUASION' });
  assert.equal(r.book.slug, 'the-art-of-persuasion-74109');
});

test('the window reads the book names out of a combo', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../../public/admin/index.html'), 'utf8');
  const src = html.slice(html.indexOf('function cloneComboParts'), html.indexOf('function cloneSay'));
  const parts = new Function(`${src}; return cloneComboParts;`)();
  const cases = [
    [COMBO, ['The Courage To Be Disliked', 'The Art of Persuasion']],
    ['Influence: The Art of Persuasion + Influencing the Masses Combo of 2', ['Influence: The Art of Persuasion', 'Influencing the Masses']],
    ["David Goggins Combo (Hindi) — Can't Hurt Me + Never Finished (Set of 2 Books)", ["Can't Hurt Me", 'Never Finished']],
    ['Peer-e-Kamil & Aab-e-Hayat by Umera Ahmed | Roman Urdu (Roman English Edition) | Combo of 2 | Urdu in Roman Script', ['Peer-e-Kamil', 'Aab-e-Hayat by Umera Ahmed']],
    ['The Obesity Code + The Hunger Code (2 Book Combo Set) by Dr. Jason Fung | Intermittent Fasting', ['The Obesity Code', 'The Hunger Code']],
    ['The Off-Campus Series Complete Collection — 5 Books by Elle Kennedy | The Deal + The Mistake + The Score + The Goal + The Legacy', ['The Deal', 'The Mistake', 'The Score', 'The Goal', 'The Legacy']],
    ['$100M लीड्स + $100M ऑफर्स | Hindi Edition Combo of 2 Books | Business & Marketing by Alex Hormozi', ['$100M लीड्स', '$100M ऑफर्स']],
    ['The Art of Persuasion', []], ['Pride & Prejudice', []], ['Set of 2 Novels', []],
  ];
  for (const [title, want] of cases) assert.deepEqual(parts(title), want, title);
});

test('customers never receive the login, note or AWB kept on a copied order', () => {
  const { customerLines } = require('./customer-lines');
  const { row } = _test.buildClone(order, { note: 'internal words' }, undefined, 'care@example.com');
  const seen = customerLines(row.cart_items);
  assert.doesNotMatch(JSON.stringify(seen), /care@example\.com|internal words|_clone/);
  assert.deepEqual(seen.map((l) => l.title), row.cart_items.map((l) => l.title));
  assert.ok(row.cart_items[0]._clone, 'the saved order keeps them');
  for (const f of ['track-order', 'get-my-orders']) {
    assert.match(fs.readFileSync(path.join(__dirname, `../${f}.js`), 'utf8'), /customerLines\(/, f);
  }
});

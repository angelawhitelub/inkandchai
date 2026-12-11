const test = require('node:test');
const assert = require('node:assert');
const { createClient } = require('@supabase/supabase-js');
const { scope } = require('./store-scope');

const ONLY_OURS = 'and=(or(source.is.null,source.neq.paperbound))';

// Build the URL the way the app does, through the real client.
async function urlOf(build) {
  let seen = null;
  const db = createClient('https://x.supabase.co', 'k', { global: { fetch: async (u, i) => { seen = scope(String(u), i.method); return new Response('[]', { status: 200 }); } } });
  await build(db);
  return decodeURIComponent(seen);
}

test('order reads, updates and deletes skip paperbound', async () => {
  for (const build of [
    (db) => db.from('orders').select('*').eq('status', 'paid'),
    (db) => db.from('orders').select('id,source').or('status.eq.paid,status.is.null'),
    (db) => db.from('orders').select('id', { count: 'exact', head: true }),
    (db) => db.from('orders').update({ status: 'cancelled' }).eq('id', 1),
    (db) => db.from('orders').delete().eq('id', 1),
  ]) assert.ok((await urlOf(build)).endsWith(ONLY_OURS));
});

test('inserts, other tables and other hosts are untouched', async () => {
  assert.ok(!(await urlOf((db) => db.from('orders').insert({ a: 1 }))).includes('paperbound'));
  assert.ok(!(await urlOf((db) => db.from('product_overrides').select('*'))).includes('paperbound'));
  assert.equal(scope('https://example.com/rest/v1/orders?select=*'), 'https://example.com/rest/v1/orders?select=*');
});

test('a query that already picks by source is left alone', async () => {
  for (const build of [
    (db) => db.from('orders').select('*').or('source.is.null,source.neq.paperbound'),
    (db) => db.from('orders').select('*').or('and(source.is.null,or(status.eq.a,status.eq.b)),and(source.neq.paperbound,or(status.eq.a,status.eq.b))'),
    (db) => db.from('orders').select('*').eq('source', 'replacement'),
  ]) assert.ok(!(await urlOf(build)).endsWith(ONLY_OURS));
});

test('"is this payment already saved?" still sees both shops', async () => {
  assert.ok(!(await urlOf((db) => db.from('orders').select('id').eq('razorpay_payment_id', 'pay_1').maybeSingle())).includes('paperbound'));
  // "has no payment id" is an ordinary listing.
  assert.ok((await urlOf((db) => db.from('orders').select('id').is('razorpay_payment_id', null))).endsWith(ONLY_OURS));
});

test('returns skip PB- orders', async () => {
  assert.ok((await urlOf((db) => db.from('return_requests').select('*'))).endsWith('order_display_id.not.like.PB-*))'));
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fn = require('../admin-intl-ship');

function fakeDb(order) {
  const writes = [];
  const q = (rows) => {
    const chain = {
      _upd: null,
      select() { return chain; }, or() { return chain; }, eq() { return chain; }, is() { return chain; },
      limit() { return Promise.resolve({ data: rows, error: null }); },
      update(u) { chain._upd = u; writes.push(u); return { eq() { return this; }, is() { return this; }, select() { return Promise.resolve({ data: [{ id: 1 }], error: null }); }, then: (r) => r({ error: null }) }; },
    };
    return chain;
  };
  return { writes, from() { return q(order ? [order] : []); } };
}
const call = (body, db, sent = { whatsapp: { ok: true }, email: { ok: true } }) => fn.handler(
  { httpMethod: 'POST', body: JSON.stringify(body) }, {},
  { requireAdmin: () => null, supabase: db, sendShippedNotification: async () => sent },
).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body) }));

const intlOrder = { id: 1, razorpay_order_id: 'IC-20261204-ABCDE', status: 'paid', customer_address: 'Dubai, United Arab Emirates', tracking_id: null };

test('records the manual booking and notifies the customer', async () => {
  const db = fakeDb(intlOrder);
  const r = await call({ order_id: 'IC-20261204-ABCDE', awb: 'DHL1234567', courier: 'DHL' }, db);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'shipped');
  assert.equal(r.body.country, 'United Arab Emirates');
  assert.deepEqual(r.body.notified, { whatsapp: true, email: true });
  assert.equal(db.writes[0].tracking_id, 'DHL1234567');
});

test('refuses domestic, already-tracked and cancelled orders, and bad input', async () => {
  assert.equal((await call({ order_id: 'X1', awb: 'A12345', courier: 'DHL' }, fakeDb({ ...intlOrder, customer_address: 'Delhi, 110024' }))).status, 400);
  assert.equal((await call({ order_id: 'X1', awb: 'A12345', courier: 'DHL' }, fakeDb({ ...intlOrder, tracking_id: 'OLD' }))).status, 409);
  assert.equal((await call({ order_id: 'X1', awb: 'A12345', courier: 'DHL' }, fakeDb({ ...intlOrder, status: 'cancelled' }))).status, 409);
  assert.equal((await call({ order_id: 'X1', awb: 'a b', courier: 'DHL' }, fakeDb(intlOrder))).status, 400);
  assert.equal((await call({ order_id: 'X1', awb: 'A12345', courier: '' }, fakeDb(intlOrder))).status, 400);
  assert.equal((await call({ order_id: 'X1', awb: 'A12345', courier: 'DHL', tracking_url: 'http://x' }, fakeDb(intlOrder))).status, 400);
});

test('looks the order up by its number, never compares the uuid id with a non-uuid (7 Dec bug)', async () => {
  const seen = [];
  const db = fakeDb({ ...intlOrder, customer_address: '2A, Northstar Lane, Maidenhead, SL6 4HU, United Kingdom' });
  const from = db.from;
  db.from = () => { const c = from(); const eq = c.eq; c.eq = (k, v) => { seen.push([k, v]); return eq.call(c, k, v); }; c.or = () => { throw new Error('or() used'); }; return c; };
  const r = await call({ order_id: 'IC-20261204-ABCDE', awb: 'LP992952795IN', courier: 'India Post International Tracked Packet' }, db);
  assert.equal(r.status, 200);
  assert.deepEqual(seen[0], ['razorpay_order_id', 'IC-20261204-ABCDE']);
  assert.equal(r.body.tracking_url, 'https://t.17track.net/en#nums=LP992952795IN');
});

test('a bare number on a UK order is stored as +44, not left to become +91', async () => {
  const db = fakeDb({ ...intlOrder, customer_phone: '7775324671', customer_address: '2A, Northstar Lane, Maidenhead, SL6 4HU, United Kingdom' });
  const r = await call({ order_id: 'IC-20261204-ABCDE', awb: 'LP992952795IN', courier: 'India Post International Tracked Packet' }, db);
  assert.equal(r.status, 200);
  assert.equal(db.writes[0].customer_phone, '+447775324671');
  const db2 = fakeDb({ ...intlOrder, customer_phone: '+971501234567' });
  await call({ order_id: 'IC-20261204-ABCDE', awb: 'DHL1234567', courier: 'DHL' }, db2);
  assert.equal('customer_phone' in db2.writes[0], false);
});

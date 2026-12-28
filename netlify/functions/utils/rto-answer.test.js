'use strict';
// The page behind the buttons in the returned-parcel email.
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.invalid';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-service-key';
const rtoAsk = require('./rto-ask');

const ID = 'IC-20261020-AAAAA';
const kv = new Map([['_backlog', { ids: [] }]]);
const store = { get: async (k) => kv.get(k) || null, setJSON: async (k, v) => { kv.set(k, v); }, delete: async () => {}, list: async () => ({ blobs: [] }) };

const base = () => ({ id: 'u1', razorpay_order_id: ID, razorpay_payment_id: 'pay_x', amount_paise: 49900, status: 'rto', source: 'website',
  customer_name: 'Riya Test', customer_phone: '9876543210', customer_email: 'r@example.com', customer_address: '12 Lake Road, Kolkata, West Bengal - 700029',
  courier_name: 'DTDC Surface', cart_items: [{ title: 'Some Book', qty: 1, price: 499 }], rto_offer_state: 'sent', rto_offer_sent_at: '2026-10-20T10:00:00Z',
  refund_id: null, refund_state: null, tracking_id: '7D1', created_at: '2026-10-10T10:00:00Z' });

function db(row) {
  const rows = [row];
  const from = () => {
    const f = []; let patch = null; let ins = null; let one = false;
    const q = new Proxy({}, { get(_t, k) {
      if (k === 'then') {
        return (res, rej) => {
          if (ins) { const r = { id: 'new' + rows.length, ...ins }; rows.push(r); return Promise.resolve({ data: one ? r : [r], error: null }).then(res, rej); }
          const hit = rows.filter((r) => f.every((t) => t(r)));
          if (patch) hit.forEach((r) => Object.assign(r, patch));
          const data = hit.map((r) => ({ ...r }));
          return Promise.resolve({ data: one ? data[0] || null : data, error: null }).then(res, rej);
        };
      }
      return (a, b, c) => {
        if (k === 'eq') f.push((r) => a.includes('->') || r[a] === b);
        if (k === 'eq' && a.includes('->')) f.push((r) => r.source === 'replacement');
        if (k === 'in') f.push((r) => b.includes(r[a]));
        if (k === 'is') f.push((r) => (r[a] ?? null) === b);
        if (k === 'not') f.push((r) => (r[a] ?? null) !== c);
        if (k === 'update') patch = a;
        if (k === 'insert') ins = Array.isArray(a) ? a[0] : a;
        if (k === 'single' || k === 'maybeSingle') one = true;
        return q;
      };
    } });
    return q;
  };
  return { rows, from };
}

// @netlify/blobs exists only in the Worker build (a KV shim), so it is given here.
function blobs() {
  const Module = require('node:module'); const real = Module._load;
  Module._load = function load(name, ...rest) { return name === '@netlify/blobs' ? { getStore: () => store, connectLambda: () => {} } : real.call(this, name, ...rest); };
  return () => { Module._load = real; };
}

function load(row) {
  const fake = db(row);
  const put = (name, exports) => { const p = require.resolve(name); const old = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; return () => { if (old) require.cache[p] = old; else delete require.cache[p]; }; };
  const undo = [put('@supabase/supabase-js', { createClient: () => fake }), blobs()];
  const p = require.resolve('../rto-answer'); delete require.cache[p];
  const { handler } = require('../rto-answer');
  return { fake, handler, done: () => { undo.forEach((u) => u()); delete require.cache[p]; } };
}
const k = () => new URL(rtoAsk.linkFor(ID), 'https://inkandchai.in').searchParams.get('k');
const get = (h, key = k()) => h({ httpMethod: 'GET', queryStringParameters: { o: ID, k: key } });
const post = (h, body) => h({ httpMethod: 'POST', body: JSON.stringify({ o: ID, k: k(), ...body }) });

test('opening the link shows the question and decides nothing', async () => {
  const t = load(base());
  try {
    const before = JSON.stringify(t.fake.rows);
    const r = await get(t.handler);
    const d = JSON.parse(r.body);
    assert.equal(r.statusCode, 200);
    assert.deepEqual([d.open, d.books, d.phone], [true, 'Some Book', '9876543210']);
    assert.match(d.refund, /₹345/);
    // A mail scanner opening ?a=refund changes nothing either.
    await t.handler({ httpMethod: 'GET', queryStringParameters: { o: ID, k: k(), a: 'refund', action: 'refund' } });
    assert.equal(JSON.stringify(t.fake.rows), before);
  } finally { t.done(); }
});

test('a wrong or missing signature gets nothing, and another order\'s key does not open this one', async () => {
  const t = load(base());
  try {
    const other = new URL(rtoAsk.linkFor('IC-20261020-ZZZZZ'), 'https://inkandchai.in').searchParams.get('k');
    for (const key of ['', 'x', other]) {
      const r = await get(t.handler, key);
      assert.equal(r.statusCode, 403);
      assert.doesNotMatch(r.body, /Riya|Lake Road|98765/);
    }
    assert.equal((await t.handler({ httpMethod: 'POST', body: JSON.stringify({ o: ID, k: other, action: 'refund' }) })).statusCode, 403);
    assert.equal(t.fake.rows[0].rto_offer_state, 'sent');
  } finally { t.done(); }
});

test('refund: recorded once; "send again" afterwards is refused', async () => {
  const t = load(base());
  try {
    const r = await post(t.handler, { action: 'refund' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(t.fake.rows[0].rto_offer_state, 'refund');
    assert.match(JSON.parse(r.body).message, /₹345/);
    const again = await post(t.handler, { action: 'again', address: base().customer_address, phone: '9876543210' });
    assert.equal(again.statusCode, 409);
    assert.equal(t.fake.rows.length, 1, 'no second parcel');
  } finally { t.done(); }
});

test('send again: one free order to the corrected address, not with the courier that returned it', async () => {
  const t = load(base());
  try {
    for (const bad of [{ address: 'Kolkata', phone: '9876543210' }, { address: base().customer_address, phone: '12345' }]) {
      assert.equal((await post(t.handler, { action: 'again', ...bad })).statusCode, 400);
    }
    const r = await post(t.handler, { action: 'again', address: 'Flat 3B, 14 Park Street, Kolkata, West Bengal 700016', phone: '+91 91234 56780' });
    assert.equal(r.statusCode, 200, r.body);
    const made = t.fake.rows[1];
    assert.equal(made.source, 'replacement');
    assert.equal(made.customer_address, 'Flat 3B, 14 Park Street, Kolkata, West Bengal 700016');
    assert.match(String(made.customer_phone), /9123456780/);
    assert.deepEqual(made.cart_items[0]._replacement.avoid_couriers, ['dtdc']);
    assert.equal(t.fake.rows[0].rto_offer_state, 'reship');
    assert.equal((await post(t.handler, { action: 'again', address: base().customer_address, phone: '9876543210' })).statusCode, 409);
    assert.equal((await post(t.handler, { action: 'refund' })).statusCode, 409);
    assert.equal(t.fake.rows.length, 2);
  } finally { t.done(); }
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fn = require('../admin-wrong-tracking');

const AWB = 'LP000000001IN';
const base = { id: 'u1', razorpay_order_id: 'IC-1', status: 'shipped', tracking_id: AWB, razorpay_payment_id: 'pay_1', customer_name: 'asha k', customer_email: 'a@example.com', customer_address: 'Leeds, United Kingdom' };
function run(order, body, { others = ['IC-2'], updated = 1, emailOk = true } = {}) {
  const writes = []; const mails = [];
  const db = { from: () => {
    const c = { key: '', select() { return c; }, eq(k, v) { c.key = k; return c; },
      limit() { return Promise.resolve({ error: null, data: c.key === 'tracking_id' ? ['IC-1', ...others].map((x) => ({ razorpay_order_id: x })) : [order] }); },
      update(u) { const f = []; const w = { eq(k, v) { f.push([k, v]); return w; }, select() { writes.push({ u, f }); return Promise.resolve({ error: null, data: updated ? [{ id: 'u1' }] : [] }); } }; return w; } };
    return c;
  } };
  return fn.handler({ httpMethod: 'POST', body: JSON.stringify({ order_id: 'IC-1', wrong_awb: AWB, ...body }) }, {}, {
    requireAdmin: () => null, supabase: db, sendEmail: async (m) => { mails.push(m); return { ok: emailOk }; },
  }).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body), writes, mails }));
}

test('dry run is the default: shows the words, changes and sends nothing', async () => {
  const r = await run(base, {});
  assert.equal(r.body.dry_run, true);
  assert.match(r.body.text, /Hi Asha,/);
  assert.match(r.body.text, /ignore our previous/);
  assert.equal(r.writes.length + r.mails.length, 0);
});

test('real run clears the wrong number (only that number) and sends one email', async () => {
  const r = await run(base, { dry_run: false });
  assert.equal(r.body.email_sent, true);
  assert.deepEqual(r.writes[0].f, [['id', 'u1'], ['tracking_id', AWB]]);
  assert.equal(r.writes[0].u.status, 'paid');
  assert.equal(r.writes[0].u.tracking_id, null);
  assert.equal(r.writes[0].u.shipped_notified_at, null);
  assert.equal(r.mails.length, 1);
});

test('refuses anything else, and a second press sends nothing', async () => {
  for (const [o, opt] of [[{ ...base, tracking_id: 'OTHER' }], [{ ...base, status: 'delivered' }], [{ ...base, customer_address: 'Delhi, 110024' }], [base, { others: [] }], [base, { updated: 0 }]]) {
    const r = await run(o, { dry_run: false }, opt);
    assert.ok(r.status >= 400);
    assert.equal(r.mails.length, 0);
  }
});

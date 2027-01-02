'use strict';

// admin-split-order from the request to the saved rows, on an invented order in
// a small in-memory database: what the owner's split of a parcel that is already
// on its way leaves behind (owner, 2 Jan 2027).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const FN = path.join(__dirname, '../../netlify/functions');
process.env.SUPABASE_URL = 'http://db.invalid';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.ADMIN_SECRET = 'test-secret';

const db = { orders: [], order_stock_moves: [], fail: null };
function table(name) {
  const where = []; let op = 'read', payload, one = false, max = Infinity;
  const q = {
    select: () => q, order: () => q,
    eq: (c, v) => { where.push((r) => String(r[c]) === String(v)); return q; },
    is: (c, v) => { where.push((r) => (r[c] == null ? null : r[c]) === v); return q; },
    in: (c, vs) => { where.push((r) => vs.map(String).includes(String(r[c]))); return q; },
    limit: (n) => { max = n; return q; },
    maybeSingle: () => { one = true; return q; },
    insert: (rows) => { op = 'insert'; payload = [].concat(rows); return q; },
    update: (patch) => { op = 'update'; payload = patch; return q; },
    delete: () => { op = 'delete'; return q; },
    then: (ok, bad) => Promise.resolve().then(() => {
      if (db.fail && db.fail.table === name && db.fail.op === op) return { data: null, error: { message: db.fail.message } };
      const hit = db[name].filter((r) => where.every((f) => f(r)));
      if (op === 'insert') { db[name].push(...structuredClone(payload)); return { data: payload, error: null }; }
      if (op === 'update') { hit.forEach((r) => Object.assign(r, structuredClone(payload))); return { data: hit, error: null }; }
      if (op === 'delete') { db[name] = db[name].filter((r) => !hit.includes(r)); return { data: hit, error: null }; }
      const out = structuredClone(hit.slice(0, max));
      return { data: one ? out[0] || null : out, error: null };
    }).then(ok, bad),
  };
  return q;
}
const stub = (file, exports) => { require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
const calls = { asked: [], pushed: [], mail: [], text: [] };
stub(require.resolve('@supabase/supabase-js', { paths: [FN] }), { createClient: () => ({ from: table }) });
stub(path.join(FN, 'utils/admin-auth.js'), { requireAdmin: () => null });
stub(path.join(FN, 'utils/email.js'), { sendEmail: async (m) => { calls.mail.push(m); return { ok: true }; } });
stub(path.join(FN, 'utils/whatsapp.js'), { sendText: async (to, t) => { calls.text.push(t); return { ok: true }; }, sendWhatsApp: async () => ({ ok: true }) });
stub(path.join(FN, 'admin-xb-serviceability.js'), { orderServiceability: async (o) => { calls.asked.push(o.razorpay_order_id); return { serviceable: true, pincode: '110001' }; } });
stub(path.join(FN, 'nimbuspost-order-push.js'), { handler: async (e) => { calls.pushed.push(JSON.parse(e.body)); return { statusCode: 200, body: '{"summary":{"pushed":1}}' }; } });
const { handler } = require(path.join(FN, 'admin-split-order.js'));
const { preorderChecker } = require(path.join(FN, 'utils/preorder-hold.js'));

const PID = 'IC-CW-20270101-AB3CD';
const book = (t, price, extra = {}) => ({ title: t, slug: t.toLowerCase(), price, qty: 1, ...extra });
function reset(over = {}) {
  db.fail = null;
  for (const k of Object.keys(calls)) calls[k].length = 0;
  db.orders = [{
    id: 'u-1', razorpay_order_id: PID, razorpay_payment_id: 'OM1', amount_paise: 95000, status: 'shipped', shipment_payment_type: 'prepaid',
    tracking_id: '1434TEST', shipment_moved_at: '2027-01-02T10:49:02Z', created_at: '2027-01-01T05:00:00Z',
    customer_name: 'Asha Test', customer_email: 'asha@example.com', customer_phone: '9999999999', customer_address: '1 Test Road, Delhi 110001', user_id: null, source: null,
    cart_items: [book('Alpha', 300, { _coupon: { code: 'SAVE', discount: 250 }, _pid: 'IC-1' }), book('Beta', 400), book('Gamma', 200), book('Delta', 300)],
    ...over,
  }];
  db.order_stock_moves = [{ order_id: 'u-1', slug: '*', qty: 0 }, { order_id: 'u-1', slug: 'alpha', qty: 1 }, { order_id: 'u-1', slug: 'beta', qty: 1 }];
}
const call = async (body) => { const r = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({ order_id: PID, ...body }) }); return { code: r.statusCode, ...JSON.parse(r.body) }; };
const row = (id) => db.orders.find((o) => o.razorpay_order_id === id);
// Alpha is still to come, Delta has not been bought; Beta and Gamma are in the parcel.
const SPLIT = { shipments: [[{ index: 0, qty: 1 }], [{ index: 3, qty: 1 }]], waits: ['2027-01-05', 'open'], notify: false };

test('a parcel already picked up is refused until the owner confirms what left in it', async () => {
  reset();
  const r = await call({ ...SPLIT, dry_run: false });
  assert.equal(r.code, 409);
  assert.match(r.error, /already been picked up/);
  assert.equal(db.orders.length, 1);
});

test('the preview changes nothing and says what will happen', async () => {
  reset();
  const before = structuredClone(db.orders);
  const r = await call({ ...SPLIT, part_sent: true });
  assert.equal(r.dry_run, true);
  assert.deepEqual(r.keeps.map((b) => b.title), ['Beta', 'Gamma']);
  assert.deepEqual(r.new_shipments.map((s) => [s.order, s.wait, s.books.map((b) => b.title)]), [
    ['IC-20270101-AB3CD-S2', '2027-01-05', ['Alpha']], ['IC-20270101-AB3CD-S3', 'open', ['Delta']]]);
  assert.match(r.warnings[0], /already with the courier \(AWB 1434TEST\)/);
  assert.match(r.courier_plan, /-S2: Waits for its books, expected 5 Jan 2027/);
  assert.match(r.courier_plan, /-S3: .*Books are here/);
  assert.deepEqual(db.orders, before);
  assert.equal(db.order_stock_moves.length, 3);
});

test('the real split: the money and the coupon stay, the books move, nobody is told, no courier is asked', async () => {
  reset();
  const r = await call({ ...SPLIT, part_sent: true, dry_run: false });
  assert.equal(r.success, true, r.error);
  const p = row(PID), s2 = row('IC-20270101-AB3CD-S2'), s3 = row('IC-20270101-AB3CD-S3');
  assert.equal(db.orders.length, 3);

  assert.equal(p.amount_paise, 95000);
  assert.equal(p.tracking_id, '1434TEST');
  assert.equal(p.status, 'shipped');
  assert.deepEqual(p.cart_items.map((l) => l.title), ['Beta', 'Gamma']);
  assert.deepEqual(p.cart_items[0]._coupon, { code: 'SAVE', discount: 250 });
  assert.deepEqual(p.cart_items[0]._split.children, ['IC-20270101-AB3CD-S2', 'IC-20270101-AB3CD-S3']);
  assert.deepEqual(p.cart_items[0]._split.original_cart.map((l) => l.title), ['Alpha', 'Beta', 'Gamma', 'Delta']);

  for (const c of [s2, s3]) {
    assert.equal(c.amount_paise, 0);
    assert.equal(c.status, 'confirmed');
    assert.equal(c.source, 'split');
    assert.equal(c.shipment_payment_type, 'prepaid');
    assert.equal(c.customer_address, p.customer_address);
    assert.equal(c.cart_items[0]._split.of, PID);
    assert.equal(c.cart_items[0]._coupon, undefined);
  }
  assert.equal(s2.cart_items[0]._pid, 'IC-1');
  assert.equal(s2.cart_items[0]._split.wait, '2027-01-05');
  assert.equal(s3.cart_items[0]._split.wait, 'open');

  // Counted stock: what each order took, each book once; the trigger's marker on both children.
  const took = (id) => db.order_stock_moves.filter((m) => m.order_id === id && m.qty > 0).map((m) => m.slug);
  assert.deepEqual([took('u-1'), took(s2.id), took(s3.id)], [['beta'], ['alpha'], []]);
  for (const c of [s2, s3]) assert.ok(db.order_stock_moves.some((m) => m.order_id === c.id && m.slug === '*'));

  assert.deepEqual([calls.asked, calls.pushed, calls.mail, calls.text], [[], [], [], []]);
  assert.match(r.routes[0].note, /expected 5 Jan 2027/);

  const holdFor = await preorderChecker({ from: () => { throw new Error('down'); } }, Date.parse('2027-01-03T15:30:00Z'), { released: new Set() });
  assert.deepEqual([s2, s3, p].map((o) => holdFor(o)?.kind || null), ['split', 'split', null]);
});

test('if the paid order cannot be saved nothing is left behind', async () => {
  reset();
  db.fail = { table: 'orders', op: 'update', message: 'no connection' };
  const r = await call({ ...SPLIT, part_sent: true, dry_run: false });
  assert.equal(r.code, 500);
  assert.match(r.error, /Nothing was split/);
  assert.equal(db.orders.length, 1);
  assert.deepEqual(db.orders[0].cart_items.map((l) => l.title), ['Alpha', 'Beta', 'Gamma', 'Delta']);
  assert.deepEqual(db.order_stock_moves.map((m) => [m.order_id, m.slug, m.qty]), [['u-1', '*', 0], ['u-1', 'alpha', 1], ['u-1', 'beta', 1]]);
});

test('a shipment that does not wait is routed and announced as before', async () => {
  reset({ shipment_moved_at: null });
  const r = await call({ shipments: [[{ index: 0, qty: 1 }], [{ index: 3, qty: 1 }]], waits: ['', 'open'], dry_run: false });
  assert.equal(r.success, true, r.error);
  assert.deepEqual(calls.asked, ['IC-20270101-AB3CD-S2'], 'only the one that ships now is checked with XpressBees');
  assert.match(r.warnings[0], /Pack only the books listed/);
  assert.equal(calls.mail.length, 1);
  assert.match(calls.mail[0].html, /3 parcels/);
  assert.equal('wait' in row('IC-20270101-AB3CD-S2').cart_items[0]._split, false);
});

test('"Books are here" frees a waiting shipment; a new day or no day holds it again; only for split shipments without an AWB', async () => {
  reset();
  await call({ ...SPLIT, part_sent: true, dry_run: false });
  const id = 'IC-20270101-AB3CD-S3';
  const holdFor = await preorderChecker({ from: () => { throw new Error('down'); } }, Date.parse('2027-01-03T15:30:00Z'), { released: new Set() });
  let r = await call({ order_id: id, set_wait: '' });
  assert.equal(r.success, true, r.error);
  assert.match(r.note, /Its books are here/);
  assert.equal(holdFor(row(id)), null);
  assert.equal(row(id).cart_items[0]._split.of, PID);
  assert.ok(row(id).cart_items[0]._split.ready_at);
  r = await call({ order_id: id, set_wait: '2027-01-20' });
  assert.match(r.note, /expected 20 Jan 2027/);
  assert.equal(holdFor(row(id)).kind, 'split');
  assert.equal(row(id).cart_items[0]._split.ready_at, undefined);

  assert.equal((await call({ order_id: id, set_wait: 'next week' })).code, 400);
  assert.equal((await call({ order_id: PID, set_wait: 'open' })).code, 409);
  row(id).tracking_id = '99';
  assert.equal((await call({ order_id: id, set_wait: '' })).code, 409);
  assert.equal((await call({ ...SPLIT, waits: ['5 Jan'], part_sent: true })).code, 400);
});

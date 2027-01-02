'use strict';

// What the customer sees of an order sent in several parcels: My Orders, the
// Track page, the invoice and the WhatsApp bot (owner, 2 Jan 2027).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '../..');
const FN = path.join(ROOT, 'netlify/functions');
process.env.SUPABASE_URL = 'http://db.invalid';
process.env.SUPABASE_SERVICE_KEY = 'test';

let rows = [];
let failOn = null;   // (filters) => message
function query(name) {
  const f = []; let one = false, max = Infinity;
  const q = {
    select: () => q, order: () => q,
    eq: (c, v) => { f.push([c, 'eq', v]); return q; },
    in: (c, v) => { f.push([c, 'in', v]); return q; },
    ilike: (c, v) => { f.push([c, 'ilike', v]); return q; },
    or: () => { f.push(['customer_phone', 'phone']); return q; },
    limit: (n) => { max = n; return q; },
    maybeSingle: () => { one = true; return q; },
    then: (ok, bad) => Promise.resolve().then(() => {
      const why = failOn && name === 'orders' && failOn(f);
      if (why) return { data: null, error: { message: why } };
      const like = (v, p) => new RegExp('^' + String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i').test(String(v || ''));
      const hit = name !== 'orders' ? [] : rows.filter((r) => f.every(([c, op, v]) => (
        op === 'eq' ? r[c] === v : op === 'in' ? v.includes(r[c]) : op === 'ilike' ? like(r[c], v) : true)));
      const out = structuredClone(hit.slice(0, max));
      return { data: one ? out[0] || null : out, error: null };
    }).then(ok, bad),
  };
  return q;
}
let account = { id: 'acc-1', email: 'login@example.com', user_metadata: {} };
const stub = (file, exports) => { require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
stub(require.resolve('@supabase/supabase-js', { paths: [FN] }), {
  createClient: () => ({ from: query, auth: { getUser: async () => ({ data: { user: account }, error: null }) } }),
});
const track = require(path.join(FN, 'track-order.js')).handler;
const mine = require(path.join(FN, 'get-my-orders.js')).handler;
const split = require(path.join(FN, 'utils/order-split.js'));

const PID = 'IC-CW-20270101-AB3CD', S2 = 'IC-20270101-AB3CD-S2', S3 = 'IC-20270101-AB3CD-S3';
const book = (title, extra = {}) => ({ title, slug: title.toLowerCase(), price: 200, qty: 1, ...extra });
const who = { customer_name: 'Asha Test', customer_email: 'asha@example.com', customer_phone: '9999999999', customer_address: '1 Test Road, Delhi 110001' };
function family(over = {}) {
  return [
    { id: 'u1', razorpay_order_id: PID, razorpay_payment_id: 'OM1', amount_paise: 55000, status: 'shipped', shipment_payment_type: 'prepaid', tracking_id: '1434TEST',
      shipment_moved_at: '2027-01-02T10:49:02Z', created_at: '2027-01-01T05:00:00Z', ...who, source: null, user_id: null,
      cart_items: [book('Beta', { _coupon: { code: 'SAVE', discount: 250 }, _split: { children: [S2, S3], at: '2027-01-02T17:00:00Z', original_cart: [book('Alpha'), book('Beta'), book('Gamma'), book('Delta')] } })], ...over },
    { id: 'u2', razorpay_order_id: S2, amount_paise: 0, status: 'confirmed', shipment_payment_type: 'prepaid', created_at: '2027-01-02T17:00:00Z', ...who, source: 'split',
      cart_items: [book('Alpha', { _split: { of: PID, n: 2, wait: '2027-01-05' } }), book('Gamma', { qty: 2 })] },
    { id: 'u3', razorpay_order_id: S3, amount_paise: 0, status: 'confirmed', shipment_payment_type: 'prepaid', created_at: '2027-01-02T17:00:00Z', ...who, source: 'split',
      cart_items: [book('Delta', { _split: { of: PID, n: 3, wait: 'open' } })] },
  ];
}
const look = async (id, q = who.customer_email) => JSON.parse((await track({ httpMethod: 'GET', queryStringParameters: { id, q }, headers: {} })).body);

test('Track lists every parcel of a split order with its books, from the first parcel and from any other', async () => {
  rows = family();
  for (const id of [PID, S2, S3, 'AB3CD']) {
    const { order } = await look(id);
    const here = id === 'AB3CD' ? PID : id;
    assert.deepEqual(order.parcels.map((p) => [p.order_id, p.n, p.of, p.status, p.here]),
      [[PID, 1, 3, 'shipped', here === PID], [S2, 2, 3, 'confirmed', here === S2], [S3, 3, 3, 'confirmed', here === S3]]);
    assert.deepEqual(order.parcels[1].books, [{ title: 'Alpha', qty: 1 }, { title: 'Gamma', qty: 2 }]);
  }
  for (const id of [PID, S2]) assert.doesNotMatch(JSON.stringify(await look(id)), /2027-01-05|"wait"/, 'the day the shop expects the books is nobody\'s promise');
});

test('Track: an ordinary order has no parcel list, a failed extra read never breaks the page, nobody else sees the rest', async () => {
  rows = family();
  rows[0].cart_items = [book('Beta')];
  assert.equal((await look(PID)).order.parcels, undefined);

  rows = family();
  failOn = (f) => (f.some(([, op]) => op === 'in') ? 'down' : '');
  const { order } = await look(PID);
  failOn = null;
  assert.equal(order.status, 'shipped');
  assert.equal(order.parcels, undefined);

  rows = family();
  rows[1].customer_email = 'other@example.com'; rows[1].customer_phone = '8888888888';
  assert.deepEqual((await look(PID)).order.parcels.map((p) => p.order_id), [PID, S3]);
});

test('My Orders gets all parcels when only the first is linked to the account', async () => {
  rows = family({ user_id: 'acc-1' });
  const r = await mine({ httpMethod: 'GET', headers: { authorization: 'Bearer x' } });
  const list = JSON.parse(r.body).orders;
  assert.doesNotMatch(r.body, /2027-01-05|"wait"/);
  assert.deepEqual(list.map((o) => o.razorpay_order_id).sort(), [PID, S2, S3].sort());
  // Not one that merely names this order.
  rows.push({ ...structuredClone(rows[1]), id: 'u9', source: null, cart_items: [book('Zeta')] });
  rows[1].razorpay_order_id = 'IC-OTHER';
  const again = JSON.parse((await mine({ httpMethod: 'GET', headers: { authorization: 'Bearer x' } })).body).orders;
  assert.deepEqual(again.map((o) => o.id).sort(), ['u1', 'u3']);
});

// The page's own code, cut out of auth.js.
function page() {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/auth.js'), 'utf8');
  const from = src.indexOf('function splitInfoClient'), to = src.indexOf('\n  }\n', src.indexOf('function splitNoticeBlock')) + 5;
  assert.ok(from > 0 && to > from);
  const ctx = { escHtml: (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])) };
  vm.runInNewContext(`${src.slice(from, to)}; this.api = { parcelsTogether, parcelName, splitNoticeBlock };`, ctx);
  return ctx.api;
}
const words = (html) => html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

test('My Orders keeps the parcels together, the first on top, and names them', () => {
  const api = page();
  const [p, a, b] = family();
  const other = { razorpay_order_id: 'IC-20270102-ZZZZZ', cart_items: [book('Zeta')] };
  const list = [b, a, other, p];   // newest first: the new parcels are younger than the paid order
  assert.deepEqual([...api.parcelsTogether(list)].map((o) => o.razorpay_order_id), [other.razorpay_order_id, PID, S2, S3]);
  assert.deepEqual([p, a, b, other].map((o) => api.parcelName(o, list)), ['Parcel 1 of 3', 'Parcel 2 of 3', 'Parcel 3 of 3', '']);
  assert.deepEqual([...api.parcelsTogether([b, a])].map((o) => o.razorpay_order_id), [S3, S2], 'the first parcel is not in the list');
  assert.equal(api.parcelName(a, [b, a]), 'Parcel 2');
});

test('My Orders says where the other books are, and never a day', () => {
  const api = page();
  const list = family();
  const [p, a, b] = list;
  assert.match(words(api.splitNoticeBlock(p, list)), /in 3 parcels\. This one has the 1 book above\. The other 3 books come in 2 more parcels \(IC-20270101-AB3CD-S2, IC-20270101-AB3CD-S3\), each with its own tracking/);
  assert.match(words(api.splitNoticeBlock(a, list)), /^Parcel 2 of 3, order IC-CW-20270101-AB3CD\. Not sent yet: we send it as soon as all 3 books above are ready/);
  assert.match(words(api.splitNoticeBlock(b, list)), /as soon as the book above is ready/);
  assert.match(words(api.splitNoticeBlock({ ...a, status: 'shipped', tracking_id: '99' }, list)), /sent separately\. Nothing to pay/);
  assert.equal(words(api.splitNoticeBlock({ ...a, status: 'cancelled' }, list)), 'Parcel 2 of 3, order IC-CW-20270101-AB3CD.');
  assert.equal(api.splitNoticeBlock({ cart_items: [book('Zeta')] }, list), '');
  for (const o of list) assert.doesNotMatch(api.splitNoticeBlock(o, list), /2027-01-05|5 Jan/);
  const bad = family()[1]; bad.cart_items[0]._split.of = '<img src=x>';
  assert.doesNotMatch(api.splitNoticeBlock(bad, list), /<img/);
});

test('the invoice of a split order: every book, the coupon, and the part-paid terms', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public/js/invoice.js'), 'utf8'), { window });
  const [p] = family();   // four books of ₹200, less ₹250
  const m = window.iacInvoiceMoney(p);
  assert.deepEqual([[...m.items].map((i) => i.title), m.subtotal, m.discount, m.shipping, m.total], [['Alpha', 'Beta', 'Gamma', 'Delta'], 800, 250, 0, 550]);

  // ₹55 paid online, ₹495 at the door: said on the order's own first line.
  const part = family({ amount_paise: 5500 })[0];
  part.cart_items[0]._payment = { mode: 'partial_cod', full_total: 550, balance: 495 };
  const q = window.iacInvoiceMoney(part);
  assert.deepEqual([q.partial, q.discount, q.total], [true, 250, 550]);
  assert.match(window.iacInvoiceHtml(part), /Part Paid Online, Rest on Delivery/);
});

test('the WhatsApp bot is told which parcel it is looking at, and to promise no day', () => {
  const [p, a] = family();
  assert.match(split.splitContextLine(p), /Sent in 3 parcels.*NOT missing.*IC-20270101-AB3CD-S2, IC-20270101-AB3CD-S3/);
  assert.match(split.splitContextLine(a), /belong to order IC-CW-20270101-AB3CD.*Nothing to pay.*do not promise one/);
  assert.doesNotMatch(split.splitContextLine(a), /2027-01-05/);
  a.cart_items[0]._split.ready_at = 'x'; delete a.cart_items[0]._split.wait;
  assert.doesNotMatch(split.splitContextLine(a), /on their way to our shop/);
  assert.equal(split.splitContextLine({ cart_items: [book('Zeta')] }), '');
});

test('the paid order of a split cannot be cancelled and refunded as a whole by the customer', () => {
  const { quoteLateCancel } = require(path.join(FN, 'utils/prepaid-late-cancel.js'));
  const [p] = family({ courier_name: 'XpressBees', last_courier_status: 'In Transit' });
  const whole = structuredClone(p); delete whole.cart_items[0]._split;
  assert.equal(quoteLateCancel(whole).eligible, true, 'the same order before it was split');
  const q = quoteLateCancel(p);
  assert.equal(q.eligible, false);
  assert.match(q.message, /separate parcels/);
});

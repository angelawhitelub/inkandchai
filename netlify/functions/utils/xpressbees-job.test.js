// The XpressBees run that the admin's "Book on XpressBees (API)" starts:
// processOrders (shared by the HTTP call and worker/xb-booking-job.js), its
// saved price checks, and the owner's email at the end.
const test = require('node:test');
const assert = require('node:assert');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://supabase.invalid';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'x';
const xb = require('./xpressbees');

// The double-booking guard reads the XpressBees panel live; here it is empty.
require('./xpressbees').panelOrders = async () => ({ rows: [] });
const ship = require('../xpressbees-ship');

const old = Date.now() - 2 * 3600e3;
const order = (n, extra = {}) => ({
  id: 'db' + n, razorpay_order_id: 'order_T' + n, status: 'paid', source: 'site',
  created_at: new Date(old).toISOString(), tracking_id: null, cancellation_requested_at: null,
  customer_name: 'Asha ' + n, customer_phone: '98765432' + String(n).padStart(2, '0'),
  customer_address: 'House 1, MG Road, Pune, Maharashtra 411001',
  cart_items: JSON.stringify([{ title: 'Book ' + n, qty: 1, price: 299 }]),
  amount_paise: 29900, razorpay_payment_id: 'pay_' + n, ...extra,
});

// Just enough of supabase-js: select().in(), update().eq()[.is().select()].
function fakeDb(rows) {
  const updates = [];
  return {
    updates,
    from() {
      return {
        select: () => ({ in: async (_c, ids) => ({ data: rows.filter(r => ids.includes(r.razorpay_order_id)), error: null }) }),
        update(patch) {
          const q = { eq(_c, id) { updates.push({ id, patch }); return q; }, is() { return q; },
            select: async () => ({ data: [], error: null }), then: (ok) => ok({ error: null }) };
          return q;
        },
      };
    },
  };
}
function fakeStore() {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), set: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
const QUOTE = [{ id: '1', name: 'Surface Xpressbees 0.5 K.G', total_charges: 52 }];

function stubXb(t, { book } = {}) {
  const calls = { quote: 0, book: 0, inFlight: 0, maxInFlight: 0 };
  t.mock.method(xb, 'serviceability', async () => {
    calls.quote++; calls.inFlight++; calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight);
    await new Promise(r => setTimeout(r, 5));
    calls.inFlight--;
    return QUOTE;
  });
  t.mock.method(xb, 'book', book || (async (p) => { calls.book++; return { awb_number: 'AWB' + p.order_number, courier_name: 'XpressBees' }; }));
  t.mock.method(global, 'fetch', async () => { throw new Error('no network in tests'); });
  return calls;
}

test('a second price check reuses the saved one instead of asking XpressBees', async (t) => {
  const calls = stubXb(t);
  const rows = [order(1), order(2), order(3)];
  const store = fakeStore();
  const opts = { dry_run: true, supabase: fakeDb(rows), quoteStore: store };
  const ids = rows.map(r => r.razorpay_order_id);

  const first = await ship.processOrders(ids, opts);
  assert.strictEqual(first.booked.length, 3);
  assert.ok(first.booked.every(b => !b.cached && b.courier_charges === 52));
  assert.strictEqual(calls.quote, 3);

  const second = await ship.processOrders(ids, opts);
  assert.strictEqual(calls.quote, 3, 'no new quotes');
  assert.ok(second.booked.every(b => b.cached));
  assert.deepStrictEqual(second.booked.map(b => b.order_id), ids, 'kept in the order asked');
});

test('changing the address makes the saved check stale', async (t) => {
  const calls = stubXb(t);
  const store = fakeStore();
  const r = order(1);
  await ship.processOrders([r.razorpay_order_id], { dry_run: true, supabase: fakeDb([r]), quoteStore: store });
  const moved = { ...r, customer_address: 'Flat 9, Park Street, Kolkata, West Bengal 700016' };
  const again = await ship.processOrders([r.razorpay_order_id], { dry_run: true, supabase: fakeDb([moved]), quoteStore: store });
  assert.strictEqual(calls.quote, 2);
  assert.strictEqual(again.booked[0].pincode, '700016');
  assert.strictEqual(again.booked[0].cached, false);
});

test('booking after a check uses the saved quote, then drops it', async (t) => {
  const calls = stubXb(t);
  const rows = [order(1), order(2)];
  const store = fakeStore();
  const db = fakeDb(rows);
  const ids = rows.map(r => r.razorpay_order_id);
  await ship.processOrders(ids, { dry_run: true, supabase: db, quoteStore: store });
  const out = await ship.processOrders(ids, { supabase: db, quoteStore: store });
  assert.strictEqual(calls.quote, 2, 'booking asked for no new prices');
  assert.strictEqual(calls.book, 2);
  assert.deepStrictEqual(out.booked.map(b => b.awb), ['AWBorder_T1', 'AWBorder_T2']);
  assert.strictEqual(store.m.size, 0);
  assert.ok(db.updates.some(u => u.patch.tracking_id === 'AWBorder_T1'));
});

test('orders are checked several at a time', async (t) => {
  const calls = stubXb(t);
  const rows = Array.from({ length: 12 }, (_, i) => order(i + 1));
  await ship.processOrders(rows.map(r => r.razorpay_order_id), { dry_run: true, supabase: fakeDb(rows), quoteStore: null });
  assert.strictEqual(calls.quote, 12);
  assert.ok(calls.maxInFlight > 1 && calls.maxInFlight <= 6, 'max in flight ' + calls.maxInFlight);
});

test('an unserviceable pincode is remembered; a wallet refusal is not and stops the rest', async (t) => {
  const store = fakeStore();
  stubXb(t);
  xb.serviceability.mock.mockImplementation(async ({ destination }) => (destination === '411001' ? [] : QUOTE));
  const bad = order(1);
  await ship.processOrders([bad.razorpay_order_id], { dry_run: true, supabase: fakeDb([bad]), quoteStore: store });
  assert.strictEqual(store.m.size, 1);
  const again = await ship.processOrders([bad.razorpay_order_id], { dry_run: true, supabase: fakeDb([bad]), quoteStore: store });
  assert.strictEqual(again.failed[0].cached, true);

  xb.book.mock.mockImplementation(async () => { throw new Error('Insufficient wallet balance'); });
  const rows = Array.from({ length: 6 }, (_, i) => order(i + 10, { customer_address: 'House 1, MG Road, Mumbai, Maharashtra 400001' }));
  const out = await ship.processOrders(rows.map(r => r.razorpay_order_id), { concurrency: 1, supabase: fakeDb(rows), quoteStore: fakeStore() });
  assert.strictEqual(out.booked.length, 0);
  assert.strictEqual(out.failed.length, 1);
  assert.strictEqual(out.failed[0].kind, 'wallet');
  assert.ok(out.skipped.every(s => s.kind === 'wallet_stop') && out.skipped.length === 5);
});

test('the owner is emailed the result of a booking run, not of a price check', async () => {
  process.env.STORE_OWNER_EMAIL = 'owner@example.test';
  const sent = [];
  const sendEmail = async (m) => { sent.push(m); };
  const job = {
    mode: 'book', started_at: Date.now(), stop_reason: 'wallet',
    booked: [{ order_id: 'order_A', awb: 'AWB1', collectable: 0, courier_charges: 52, db_updated: true, notified: { whatsapp: true, email: true } }],
    failed: [{ order_id: 'order_B', kind: 'wallet', title: 'Wallet empty', error: 'Insufficient wallet balance' }],
    skipped: [], not_attempted: ['order_C'],
  };
  assert.deepStrictEqual(await ship.jobFinished(job, { sendEmail }), { sent: true, provider: '' });
  assert.strictEqual(sent[0].to, 'owner@example.test');
  assert.match(sent[0].subject, /1 booked, 1 failed — stopped/);
  assert.match(sent[0].html, /AWB1/);
  assert.match(sent[0].html, /order_C/);
  assert.match(sent[0].html, /wallet ran out/);
  assert.deepStrictEqual(await ship.jobFinished({ ...job, mode: 'preview' }, { sendEmail }), { skipped: 'preview' });
  assert.strictEqual(sent.length, 1);
  // Every provider refused: reported as NOT sent (was recorded as sent before 30 Nov).
  const refused = await ship.jobFinished(job, { sendEmail: async () => ({ ok: false, error: 'resend: 429 daily quota' }) });
  assert.deepStrictEqual(refused, { sent: false, error: 'resend: 429 daily quota' });
});

test('five books: quoted and booked at 400 g on Surface 0.5 kg, whatever courier is asked for (owner, 22 Dec 2026)', async (t) => {
  const seen = {};
  stubXb(t, { book: async (p) => { seen.book = p; return { awb_number: 'AWB1', courier_name: 'Surface Xpressbees 0.5 K.G' }; } });
  t.mock.method(xb, 'serviceability', async (q) => { seen.weight = q.weight; return [
    { id: '12298', name: 'Xpressbees 1 K.G', total_charges: 40 }, { id: '3', name: 'Xpressbees 5 K.G', total_charges: 30 }, ...QUOTE]; });
  const row = order(77, { cart_items: JSON.stringify([{ title: 'Peer e Kamil', qty: 2, price: 299 }, { title: 'Set of 3 Books', qty: 1, price: 299 }]) });
  const out = await ship.processOrders([row.razorpay_order_id], { courier_id: '3', supabase: fakeDb([row]), quoteStore: null });
  assert.equal(out.booked.length, 1, JSON.stringify(out));
  assert.deepEqual([seen.weight, seen.book.courier_id, seen.book.package_weight], [400, '1', 400]);
});

// Owner, 24 Dec 2026: "first priority is surface xb 0.5 then air xb 0.5".
const BOTH = [{ id: '6', name: 'Air Xpressbees 0.5 K.G', total_charges: 80 }, ...QUOTE];
const FULL = 'XpressBees booking failed: Capacity exceeded for today. Please try again later';
async function bookWith(t, { quotes = BOTH, refuse = {}, opts = {}, n = 78 }) {
  const tried = [];
  stubXb(t, { book: async (p) => {
    tried.push(p.courier_id);
    if (refuse[p.courier_id]) throw new Error(refuse[p.courier_id]);
    return { awb_number: 'AWB' + p.courier_id };
  } });
  t.mock.method(xb, 'serviceability', async () => quotes);
  const row = order(n);
  const db = fakeDb([row]);
  const out = await ship.processOrders([row.razorpay_order_id], { supabase: db, quoteStore: null, bookingGuard: () => null, ...opts });
  return { out, tried, saved: db.updates.find((u) => u.patch.tracking_id) };
}

test('Surface full for the day: booked on Air, once, and Air is what the order records', async (t) => {
  const { out, tried, saved } = await bookWith(t, { refuse: { 1: FULL } });
  assert.deepEqual(tried, ['1', '6']);
  assert.equal(out.booked.length, 1, JSON.stringify(out));
  assert.deepEqual([out.booked[0].courier_name, out.booked[0].courier_charges], ['Air Xpressbees 0.5 K.G', 80]);
  assert.deepEqual([saved.patch.tracking_id, saved.patch.courier_name], ['AWB6', 'Air Xpressbees 0.5 K.G']);
});

test('Surface not offered: Air is quoted and booked', async (t) => {
  const { out, tried } = await bookWith(t, { quotes: [BOTH[0]] });
  assert.deepEqual([tried, out.booked.length], [['6'], 1]);
});

test('Surface works: Air is never tried', async (t) => {
  assert.deepEqual((await bookWith(t, {})).tried, ['1']);
});

test('both full: one failure, kind capacity (auto-ship sends it to NimbusPost)', async (t) => {
  const { out, tried } = await bookWith(t, { refuse: { 1: FULL, 6: FULL } });
  assert.deepEqual([tried, out.booked.length, out.failed.map((f) => f.kind)], [['1', '6'], 0, ['capacity']]);
});

// A second try after an unclear answer could book the parcel twice.
test('a timeout, an empty wallet or a bad address never moves on to Air', async (t) => {
  for (const [msg, kind] of [['XpressBees booking failed: timed out', 'network'], ['XpressBees booking failed: Insufficient wallet balance', 'wallet'],
    ['XpressBees booking failed: The Consignee Address field must be at least 5 characters in length.', 'address'], ['XpressBees booking failed: something new', 'other']]) {
    await t.test(kind, async (t2) => {
      const { out, tried } = await bookWith(t2, { refuse: { 1: msg } });
      assert.deepEqual([tried, out.failed.map((f) => f.kind)], [['1'], [kind]]);
    });
  }
});

test('an order already in the panel: Surface then Air, both with the panel Ship, one API try', async (t) => {
  require('./xpressbees-panel-ship')._reset();
  const tried = [];
  const panelCall = async (path, o = {}) => {
    if (path.startsWith('/shipment/list')) return { httpStatus: 200, data: { data: { records: [] } } };
    if (path.startsWith('/order/list')) return { httpStatus: 200, data: { data: { records: [{ id: 9, order_id: 'order_T78', fulfillment_status: 'new', awb_numbers: '' }] } } };
    if (path.startsWith('/warehouse/list')) return { httpStatus: 200, data: { data: { records: [{ id: 1, is_default: '1' }] } } };
    tried.push(`${o.body.courier_id}${o.body.request_auto_pickup === 'yes' ? '' : ' no pickup'}`);
    return { httpStatus: 200, data: o.body.courier_id === 6 ? { status: true, data: { status: 'booked', awb_number: 'P6' } } : { status: false, message: 'Capacity exceeded for today. Please try again later' } };
  };
  const { out, tried: api } = await bookWith(t, { refuse: { 1: 'XpressBees booking failed: Order number already in use.' }, opts: { panel_ship: true, panelCall } });
  assert.deepEqual([api, tried], [['1'], ['1', '1 no pickup', '6']]);
  assert.deepEqual(out.booked.map((b) => [b.awb, b.via, b.courier_name]), [['P6', 'panel', 'Air Xpressbees 0.5 K.G']], JSON.stringify(out));
});

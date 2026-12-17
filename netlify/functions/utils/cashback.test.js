'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const C = require('./cashback');
const S = require('./scratch-cards');

/** In-memory Supabase stand-in for orders + scratch_cards (the bits these modules use). */
function memDb({ orders = [], cards = [] } = {}) {
  const tables = { orders: orders.map((o) => ({ ...o })), scratch_cards: cards.map((c, i) => ({ id: `c${i}`, created_at: new Date(2026, 11, 1, 0, 0, i).toISOString(), ...c })) };
  let seq = 100;
  const db = {
    tables,
    from(table) {
      const rows = tables[table];
      const q = { f: [], op: 'select', val: null, order: [], limit: null };
      const match = (r) => q.f.every((fn) => fn(r));
      const run = () => {
        if (q.op === 'insert') {
          const v = { id: `c${seq++}`, created_at: new Date(Date.now() + seq).toISOString(), ...q.val };
          if (rows.some((r) => r.code === v.code)) return { data: null, error: { code: '23505', message: 'dup' } };
          rows.push(v);
          return { data: [v], error: null };
        }
        if (q.op === 'delete') {
          const gone = rows.filter(match);
          tables[table] = rows.filter((r) => !match(r));
          return { data: gone, error: null };
        }
        if (q.op === 'update') {
          const hit = rows.filter(match);
          hit.forEach((r) => Object.assign(r, q.val));
          return { data: hit, error: null };
        }
        let out = rows.filter(match);
        for (const [k, asc] of q.order.slice().reverse()) out = out.slice().sort((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (asc ? 1 : -1));
        if (q.limit != null) out = out.slice(0, q.limit);
        return { data: out, error: null };
      };
      const api = {
        select() { return api; },
        insert(v) { q.op = 'insert'; q.val = v; return api; },
        delete() { q.op = 'delete'; return api; },
        update(v) { q.op = 'update'; q.val = v; return api; },
        eq(k, v) { q.f.push((r) => r[k] === v); return api; },
        in(k, vs) { q.f.push((r) => vs.includes(r[k])); return api; },
        like(k, pat) { const pre = pat.replace(/%$/, ''); q.f.push((r) => String(r[k] || '').startsWith(pre)); return api; },
        gte(k, v) { q.f.push((r) => r[k] >= v); return api; },
        order(k, o = {}) { q.order.push([k, o.ascending !== false]); return api; },
        limit(n) { q.limit = n; return api; },
        range(a, b) { q.limit = b - a + 1; return api; },
        async maybeSingle() { const r = run(); return { data: (r.data || [])[0] || null, error: r.error }; },
        async single() { const r = run(); return { data: r.data ? r.data[0] : null, error: r.error }; },
        then(res, rej) { try { res(run()); } catch (e) { rej(e); } },
      };
      return api;
    },
  };
  return db;
}

const ON = { offer: { on: true } };

test('amount: whole rupees in the tier range for the amount paid, capped at 10%, same every time', () => {
  for (const [paid, lo, hi] of [[35000, 10, 25], [39999, 10, 25], [40000, 15, 40], [79900, 15, 40], [80000, 25, 50], [250000, 25, 50]]) {
    const seen = new Set();
    for (let i = 0; i < 400; i++) {
      const v = C.cashbackRupees(`IC-20261217-${i}`, paid);
      assert.ok(Number.isInteger(v) && v >= lo && v <= Math.min(hi, Math.max(10, Math.floor(paid / 1000))), `${paid}: ${v}`);
      seen.add(v);
    }
    assert.ok(seen.size >= Math.min(hi, Math.floor(paid / 1000)) - lo, `${paid}: spread over the range (${seen.size})`);
  }
  assert.equal(C.cashbackRupees('IC-X', 45000), C.cashbackRupees('ic-x', 45000), 'fixed by order id');
  assert.equal(C.cashbackRupees('IC-A', 9900), 10, 'small order: ₹10');
  assert.ok(C.cashbackRupees('IC-B', 15000) <= 15, '10% cap');
});

test('cashback codes are told apart from reward cards and return credit', () => {
  assert.equal(C.isCashbackCode('SCRATCH-CBAB2345'), true);
  assert.equal(C.isCashbackCode('SCRATCH-CBAB234'), false, '7 chars = reward card');
  assert.equal(C.isCashbackCode('SCRATCH-ABC234'), false, 'return credit');
});

test('a paid order earns store credit once (min = value, usable, 90 days); partial / unpaid earn nothing', async () => {
  const db = memDb({ orders: [
    { razorpay_order_id: 'IC-1', status: 'paid', amount_paise: 45000, customer_phone: '9876543210', customer_email: 'a@x.in', customer_name: 'A' },
    { razorpay_order_id: 'IC-2', status: 'partial_cod_pending', amount_paise: 45000 },
    { razorpay_order_id: 'IC-3', status: 'paid', amount_paise: 45000, shipment_payment_type: 'partial_cod' },
  ] });
  const r = await C.mintCashback(db, { razorpay_order_id: 'IC-1', status: 'paid' });
  assert.equal(r.created, true);
  const card = db.tables.scratch_cards[0];
  assert.ok(C.isCashback(card));
  assert.equal(card.value_paise, C.cashbackRupees('IC-1', 45000) * 100);
  assert.equal(card.min_subtotal_paise, card.value_paise);
  assert.equal(card.status, 'scratched');
  assert.equal(card.customer_phone, '9876543210');
  assert.ok(Math.abs(Date.parse(card.expires_at) - Date.now() - 90 * 864e5) < 60e3);
  assert.equal((await C.mintCashback(db, { razorpay_order_id: 'IC-1', status: 'paid' })).reason, 'already_exists');
  assert.equal(db.tables.scratch_cards.length, 1);
  assert.equal((await C.mintCashback(db, { razorpay_order_id: 'IC-2', status: 'paid' })).reason, 'not_paid');
  assert.equal((await C.mintCashback(db, { razorpay_order_id: 'IC-3', status: 'paid' })).reason, 'not_prepaid');
});

test('two payment confirmations at once keep one cashback', async () => {
  const db = memDb({
    orders: [{ razorpay_order_id: 'IC-9', status: 'paid', amount_paise: 90000 }],
    cards: [{ code: 'SCRATCH-CBAAAAAA', value_paise: 3000, min_subtotal_paise: 3000, status: 'scratched', source_order_id: 'IC-9' }],
  });
  // the other path's row appeared after our "already exists?" look: simulate by minting with the look skipped
  const realFrom = db.from.bind(db);
  let first = true;
  db.from = (t) => {
    const api = realFrom(t);
    if (t === 'scratch_cards' && first) { first = false; const orig = api.eq; api.eq = (k, v) => (k === 'source_order_id' ? { then: (res) => res({ data: [], error: null }) } : orig(k, v)); }
    return api;
  };
  const r = await C.mintCashback(db, { razorpay_order_id: 'IC-9', status: 'paid' });
  assert.equal(r.created, false);
  assert.equal(r.card.code, 'SCRATCH-CBAAAAAA');
  assert.equal(db.tables.scratch_cards.filter((c) => c.source_order_id === 'IC-9').length, 1);
});

test('generateCardForOrder gives cashback when the offer is on, the old scratch card when off', async () => {
  const order = { razorpay_order_id: 'IC-5', status: 'paid', amount_paise: 50000 };
  let db = memDb({ orders: [order] });
  await S.generateCardForOrder(db, order, ON);
  assert.ok(C.isCashback(db.tables.scratch_cards[0]));
  db = memDb({ orders: [order] });
  await S.generateCardForOrder(db, order, { offer: { on: false } });
  const card = db.tables.scratch_cards[0];
  assert.ok(card && !C.isCashback(card) && card.status === 'unscratched' && card.min_subtotal_paise === 39900);
});

test('cashback unlocks on delivery and ends with a cancelled / returned order', async () => {
  const card = { code: 'SCRATCH-CBQWERTY', value_paise: 2300, min_subtotal_paise: 2300, status: 'scratched', source_order_id: 'IC-20261217-AB3CD', expires_at: new Date(Date.now() + 864e5).toISOString() };
  const at = (status) => memDb({ orders: [{ razorpay_order_id: card.source_order_id, status }], cards: [card] });
  assert.equal(await S.rewardCardBlock(at('delivered'), card), null);
  for (const st of ['paid', 'shipped', 'in_transit', 'out_for_delivery']) {
    const b = await S.rewardCardBlock(at(st), card);
    assert.equal(b.reason, 'not_unlocked', st);
    assert.match(b.message, /₹23 cashback unlocks once order AB3CD is delivered/);
  }
  for (const st of ['cancelled', 'refunded', 'rto']) assert.equal((await S.rewardCardBlock(at(st), card)).reason, 'order_cancelled', st);
  // Cash on Delivery checks too (cod-order uses storeCreditCheck)
  assert.equal((await S.storeCreditCheck(at('shipped'), card.code, 500)).code, 'not_unlocked');
  assert.equal((await S.storeCreditCheck(at('delivered'), card.code, 500)).ok, true);
  // claim at checkout
  assert.equal((await S.claimScratchCardForOrder(at('shipped'), card.code, 'IC-NEXT')).reason, 'not_unlocked');
  assert.equal((await S.claimScratchCardForOrder(at('delivered'), card.code, 'IC-NEXT')).claimed, true);
});

test('checkout lookup: same phone + email only; ready vs waiting for delivery', async () => {
  const exp = new Date(Date.now() + 864e5).toISOString();
  const db = memDb({
    orders: [{ razorpay_order_id: 'IC-AAAAA', status: 'delivered' }, { razorpay_order_id: 'IC-BBBBB', status: 'shipped' }, { razorpay_order_id: 'IC-CCCCC', status: 'cancelled' }],
    cards: [
      { code: 'SCRATCH-CBREADY2', value_paise: 2700, min_subtotal_paise: 2700, status: 'scratched', source_order_id: 'IC-AAAAA', customer_phone: '919876543210', customer_email: 'A@x.in', expires_at: exp },
      { code: 'SCRATCH-CBWAIT22', value_paise: 1500, min_subtotal_paise: 1500, status: 'scratched', source_order_id: 'IC-BBBBB', customer_phone: '9876543210', customer_email: 'a@x.in', expires_at: exp },
      { code: 'SCRATCH-CBGONE22', value_paise: 4000, min_subtotal_paise: 4000, status: 'scratched', source_order_id: 'IC-CCCCC', customer_phone: '9876543210', customer_email: 'a@x.in', expires_at: exp },
      { code: 'SCRATCH-RETURN', value_paise: 50000, min_subtotal_paise: 50000, status: 'scratched', source_order_id: 'IC-AAAAA', customer_phone: '9876543210', expires_at: exp },
    ],
  });
  const mine = await C.cashbackFor(db, { phone: '+91 98765 43210', email: 'a@x.in' });
  assert.deepEqual(mine.ready.map((c) => c.code), ['SCRATCH-CBREADY2']);
  assert.deepEqual(mine.waiting, [{ value: 15, order: 'BBBBB' }]);
  const other = await C.cashbackFor(db, { phone: '9876543210', email: 'someone@else.in' });
  assert.deepEqual(other, { ready: [], waiting: [] });
});

test('admin numbers', () => {
  const { summarise } = require('../admin-cashback')._test;
  const exp = new Date(Date.now() + 864e5).toISOString();
  const s = summarise([
    { code: 'SCRATCH-CBAAAAAA', value_paise: 2000, status: 'redeemed', source_order_id: '1', expires_at: exp },
    { code: 'SCRATCH-CBBBBBBB', value_paise: 3000, status: 'scratched', source_order_id: '2', expires_at: exp },
    { code: 'SCRATCH-CBCCCCCC', value_paise: 1000, status: 'scratched', source_order_id: '3', expires_at: exp },
    { code: 'SCRATCH-CBDDDDDD', value_paise: 4000, status: 'scratched', source_order_id: '4', expires_at: exp },
    { code: 'SCRATCH-ABCDEFG', value_paise: 7500, status: 'scratched', source_order_id: '5', expires_at: exp },
  ], (id) => ({ 1: 'delivered', 2: 'delivered', 3: 'shipped', 4: 'cancelled' })[id]);
  assert.deepEqual([s.issued, s.issued_rs, s.used, s.ready, s.waiting, s.void], [4, 100, 1, 1, 1, 1]);
  assert.equal(s.average_rs, 25);
});

test('checkout advertises cashback, offers the customer\'s own, and no longer promises a ₹200 scratch card', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../../public/checkout/index.html'), 'utf8');
  for (const s of ['id="cashbackStrip"', 'id="myCashbackNote"', 'function loadMyCashback(', "action: 'mine'", 'loadMyCashback(addr);', 'function renderCashbackCard(', 'href="/cashback/"', 'applyCashbackUi();']) {
    assert.ok(html.includes(s), s);
  }
  assert.ok(!/cashback scratch card \(up to ₹200\)\.`/.test(html.replace("'earns a cashback scratch card (up to ₹200)'", '')), 'only the switched-off fallback mentions ₹200');
  const page = fs.readFileSync(path.join(__dirname, '../../../public/cashback/index.html'), 'utf8');
  for (const s of ['₹10 – ₹25', '₹15 – ₹40', '₹25 – ₹50', '90 days', 'delivered', 'same mobile number and email']) assert.ok(page.includes(s), s);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const fn = require('../check-duplicate-order');

const { matchDuplicates } = fn._test;
const NOW = Date.parse('2026-12-08T00:00:00Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const PK = { slug: 'peer-e-kamil-in-roman-english-by-umera-ahmad', title: 'Peer e Kamil in Roman English (Roman Urdu) by Umera Ahmad' };

test('same book within 24 h is a duplicate; names only the caller\'s own books', () => {
  const r = matchDuplicates([PK, { slug: 'other', title: 'Other' }], [
    { razorpay_order_id: 'IC-CW-20261207-5292W', status: 'cod_pending', created_at: ago(0.1), cart_items: [{ ...PK }, { slug: 'secret', title: 'Secret book' }] },
  ], NOW);
  assert.strictEqual(r.duplicate, true);
  assert.deepStrictEqual(r.titles, [PK.title]);
  assert.strictEqual(r.hours, 0.1);
  assert.ok(!JSON.stringify(r).includes('5292W'));
  assert.ok(!JSON.stringify(r).includes('Secret'));
});

test('matches by title when the slug differs', () => {
  const r = matchDuplicates([{ slug: 'new-slug', title: 'Peer e Kamil in Roman English (Roman Urdu) by Umera Ahmad' }], [
    { id: 'IC-1', status: 'paid', created_at: ago(3), cart_items: [{ slug: 'old', title: 'Peer-e-Kamil in Roman English (Roman Urdu) by Umera Ahmad' }] },
  ], NOW);
  assert.strictEqual(r.duplicate, true);
});

test('older than 24 h, dead, unpaid or replacement orders do not count', () => {
  const rows = [
    { id: 'IC-A', status: 'paid', created_at: ago(25), cart_items: [PK] },
    { id: 'IC-B', status: 'cancelled', created_at: ago(1), cart_items: [PK] },
    { id: 'IC-C', status: 'payment_failed', created_at: ago(1), cart_items: [PK] },
    { id: 'IC-D', status: 'pending_payment', created_at: ago(1), cart_items: [PK] },
    { id: 'IC-R-20261207-AAAAA', status: 'paid', created_at: ago(1), cart_items: [PK] },
    { id: 'IC-E', status: 'paid', created_at: ago(1), cart_items: [{ slug: 'different', title: 'Different' }] },
  ];
  assert.deepStrictEqual(matchDuplicates([PK], rows, NOW), { duplicate: false });
  assert.deepStrictEqual(matchDuplicates([], rows, NOW), { duplicate: false });
});

test('handler fails open and looks up by phone and email', async () => {
  const calls = [];
  const q = (rows) => {
    const b = {
      select() { return b; }, gte() { return b; }, limit() { return Promise.resolve({ data: rows, error: null }); },
      in(col, v) { calls.push([col, v]); return b; }, ilike(col, v) { calls.push([col, v]); return b; },
    };
    return b;
  };
  const db = { from: () => q([{ id: 'IC-X', status: 'cod_pending', created_at: ago(0.2), cart_items: [PK] }]) };
  const ev = (body) => ({ httpMethod: 'POST', headers: {}, body: JSON.stringify(body) });
  const res = await fn._handle(ev({ phone: '7450968705', email: 'A@B.com', cart: [PK] }), { db, now: NOW, overLimit: async () => false });
  assert.strictEqual(JSON.parse(res.body).duplicate, true);
  assert.ok(calls.some(([c, v]) => c === 'customer_phone' && v.includes('+917450968705')));
  assert.ok(calls.some(([c, v]) => c === 'customer_email' && v === 'a@b.com'));

  const broken = { from: () => { throw new Error('db down'); } };
  const r2 = await fn._handle(ev({ phone: '7450968705', cart: [PK] }), { db: broken, now: NOW, overLimit: async () => false });
  assert.deepStrictEqual(JSON.parse(r2.body), { duplicate: false });
});

test('checkout: COD / partial COD asks the COD rules first; a duplicate is online only (owner, 17 Dec 2026)', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../../public/checkout/index.html'), 'utf8');
  const i = html.indexOf('async function submitOrder(method)');
  const body = html.slice(i, html.indexOf('async function doPartialPayment', i));
  const at = body.indexOf("const gate = await codRulesCheck(addr, method === 'partial' ? 'partial' : 'cod');");
  assert.ok(at > -1, 'checked for COD and partial COD');
  assert.ok(body.indexOf("if (method === 'cod' || method === 'partial')") < at);
  assert.ok(at < body.indexOf('codConfirmChoice({ weak: codWeak })'), 'before the COD popup');
  assert.ok(body.indexOf("addr.country !== 'IN'") < at, 'international (prepaid) returns before it');
  assert.ok(body.includes("if ((await prepaidOnlyAsk(gate)) !== 'online') return;"));
  assert.ok(!html.includes('Place it anyway'), 'no way to place a duplicate on COD');
  assert.ok(html.includes("Don't place this order") && html.includes('Pay online instead'));
  const cod = html.slice(html.indexOf('async function doCOD'), html.indexOf('async function autoLogin'));
  assert.ok(cod.includes('dup_ack: _dupAck'));
});

test('"Place it anyway" orders are never held, and hold nothing else', () => {
  const dupLib = require('./duplicate-orders');
  const base = { customer_phone: '7450968705', customer_address: 'Mazar gali, Kolkata, West Bengal, 700015', cart_items: [{ title: PK.title }] };
  const a = { ...base, razorpay_order_id: 'IC-CW-20261207-5292W', status: 'cod_pending', created_at: ago(0.2) };
  const b = { ...base, razorpay_order_id: 'IC-CW-20261207-WZQV8', status: 'cod_pending', created_at: ago(0.1) };
  assert.ok(dupLib.findDuplicates([a, b]).has('IC-CW-20261207-WZQV8'), 'without the ack the later one is held');
  const acked = { ...b, cart_items: [{ title: PK.title, _dup_ack: true }] };
  assert.strictEqual(dupLib.findDuplicates([a, acked]).size, 0);
  const moved = { ...acked, customer_address: 'Other street, Howrah, 711101' };
  assert.strictEqual(dupLib.findDuplicates([a, moved]).size, 0, 'different address: neither held');
});

test('cod-order stamps _dup_ack only when the checkout sends dup_ack:true', () => {
  const src = fs.readFileSync(path.join(__dirname, '../cod-order.js'), 'utf8');
  assert.ok(src.includes("if (body.dup_ack === true && cart[0] && typeof cart[0] === 'object') cart[0]._dup_ack = true;"));
});

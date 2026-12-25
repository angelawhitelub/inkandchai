'use strict';
// Books sent again for nothing are never worded as COD (customer of
// IC-20261024-KF44F-N2, 25 Dec 2026: "why the re-order appear as COD").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { isFreeReship } = require('./replacement-order');

const FN = path.resolve(__dirname, '..');
const PUB = path.resolve(FN, '../../public');
const read = (p) => fs.readFileSync(p, 'utf8');
const old = new Date(Date.now() - 9 * 86400e3).toISOString();
const clone = (o = {}) => ({ id: 'u1', razorpay_order_id: 'IC-20261024-AB3CD-N2', source: 'clone', status: 'confirmed', amount_paise: 0,
  shipment_payment_type: 'prepaid', razorpay_payment_id: null, customer_name: 'Asha Rao', customer_phone: '9876543210', customer_email: 'a@x.com',
  created_at: old, tracking_id: null, cart_items: [{ title: 'Book', qty: 1, price: 1599 }], ...o });
const cod = (o = {}) => clone({ razorpay_order_id: 'IC-20261224-AB3CD', source: 'website', status: 'cod_pending', amount_paise: 159900, shipment_payment_type: 'cod', ...o });

test('which orders have nothing to collect', () => {
  assert.equal(isFreeReship(clone()), true);
  assert.equal(isFreeReship(clone({ status: 'shipped' })), true);
  assert.equal(isFreeReship(clone({ source: 'split', razorpay_order_id: 'IC-20261024-AB3CD-S2' })), true);
  assert.equal(isFreeReship(clone({ source: 'replacement', razorpay_order_id: 'IC-R-20261024-AB3CD' })), true);
  assert.equal(isFreeReship(clone({ amount_paise: 159900, status: 'cod_pending' })), false, 'a COD copy is collected');
  assert.equal(isFreeReship(cod()), false);
  assert.equal(isFreeReship(cod({ status: 'paid', razorpay_payment_id: 'pay_1' })), false);
  assert.equal(isFreeReship(null), false);
});

test('every "no payment id = COD" reading leaves these orders out', () => {
  let seen = 0;
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? null : walk(p);
    if (!/\.js$/.test(e.name) || /\.test\.js$/.test(e.name)) return null;
    for (const m of read(p).matchAll(/(?:const|let)\s+isCOD\s*=\s*([^;]{0,500});/g)) {
      if (!/!\w+\.razorpay_payment_id/.test(m[1])) continue;
      seen += 1;
      assert.match(m[1], /isFreeReship|!isFree\b/, `${path.relative(FN, p)} would tell a customer who owes nothing to pay cash`);
    }
    return null;
  });
  walk(FN);
  assert.ok(seen >= 7, `found ${seen}`);
});

test('out for delivery on WhatsApp: no cash asked for a free copy, still asked for COD', async () => {
  const id = require.resolve('./whatsapp');
  const real = require(id);
  const sent = [];
  require.cache[id].exports = { ...real, sendWhatsApp: async (m) => { sent.push(m); return {}; } };
  const mod = require.resolve('./delivery-notifications');
  delete require.cache[mod];
  try {
    const { sendOFDNotification } = require(mod);
    await sendOFDNotification(clone({ status: 'out_for_delivery' }));
    await sendOFDNotification(cod({ status: 'out_for_delivery' }));
  } finally { require.cache[id].exports = real; delete require.cache[mod]; }
  assert.match(sent[0].params[2], /no payment needed/);
  assert.match(sent[1].params[2], /₹1,599 cash ready/);
});

test('nothing cancels a free copy as if it were COD', () => {
  const { eligible } = require('./ticket-cod-cancel');
  const ticket = { category: 'change_cancel', customer_email: 'a@x.com', customer_phone: '9876543210' };
  const ask = (order) => eligible({ ticket, order, intent: 'cancel_request', text: 'please cancel' });
  assert.equal(ask(clone()).ok, false);
  assert.equal(ask(cod()).ok, true);
  const { quoteUnpickedCancel } = require('./unpicked-cancel');
  const booked = { status: 'shipped', tracking_id: '143449611307698', shipped_at: old };
  assert.equal(quoteUnpickedCancel(clone(booked), Date.now(), { anyPayment: true }).eligible, false);
  const src = read(path.join(FN, 'cancel-order.js'));
  const guard = src.indexOf("reason: 'free_reship'");
  assert.ok(guard > 0 && guard < src.indexOf('Case 1: COD order'), 'My Orders refuses it before the COD branch');
});

test('My Orders and the admin read it as prepaid, a COD copy as COD', () => {
  const grab = (src, name) => { const at = src.indexOf(`function ${name}(`); assert.ok(at > 0, name); const end = src.indexOf('\n' + src.slice(src.lastIndexOf('\n', at) + 1, at) + '}', at); return src.slice(at, src.indexOf('}', end) + 1); };
  const auth = read(path.join(PUB, 'js/auth.js'));
  const free = new Function(`${grab(auth, 'isFreeCopyClient')}; return isFreeCopyClient;`)();
  assert.equal(free(clone()), true);
  assert.equal(free(clone({ amount_paise: 100 })), false);
  assert.equal(free(cod()), false);
  const block = grab(auth, 'cancelOrderBlock');
  assert.ok(block.indexOf('isFreeCopyClient(order)') < block.indexOf('const isCOD'), 'decided before the COD wording');
  const admin = read(path.join(PUB, 'admin/index.html'));
  const kind = new Function(`const isPartialOrder = () => false; ${grab(admin, 'isFreeCopy')}; ${grab(admin, 'orderPayKind')}; return orderPayKind;`)();
  assert.equal(kind(clone()), 'free');
  assert.equal(kind(clone({ status: 'shipped' })), 'free');
  assert.equal(kind(cod()), 'cod');
  assert.equal(kind(cod({ status: 'confirmed' })), 'prepaid_pending');
});

test('the ticket assistant is told it is prepaid', () => {
  const { factsText, ORDER_COLUMNS } = require('./support-ticket-ai');
  assert.match(factsText(clone()), /Payment: prepaid \(books sent again, nothing to pay/);
  assert.match(factsText(cod()), /Payment: cash on delivery/);
  assert.ok(ORDER_COLUMNS.split(',').includes('source'), 'the row must carry source, or a clone reads as COD');
});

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

// `npm run deploy` runs this file first (package.json "guard"), so a new page or
// message that guesses "no payment id, so COD" cannot go live. Fix it by asking
// isFreeReship (server), isFreeCopy (admin) or isFreeCopyClient (My Orders)
// first. List a line below only when it cannot be about a free copy.
const FINE = [
  ['netlify/functions/request-cancellation.js', /const payLabel = /, 'a missing id reads Prepaid here'],
  ['netlify/functions/utils/not-picked-up.js', /return String\(original\.razorpay_payment_id/, 'the ORIGINAL order of a replacement'],
  ['netlify/functions/utils/return-refund.js', /return order\?\.razorpay_payment_id \?/, 'request-return refuses free copies before it'],
  ['netlify/functions/utils/rto-reship.js', /gatewayFor\(order\.razorpay_payment_id\)/, 'free copies leave one line earlier'],
  ['netlify/functions/utils/stock-notice.js', /COD_OPEN\.includes\(status\)/, 'free copies leave at the top of cancelRoute'],
  ['netlify/functions/utils/support-ticket-ai.js', /const paid = !!String\(order\.razorpay_payment_id/, 'cancelOption returns first for free copies'],
  ['netlify/functions/woo-channel.js', /transaction_id: money\.isCOD/, 'money comes from classifyShipmentMoney'],
  ['public/admin/index.html', /'Online \(Paid\)':/, 'the paid sheet of the Excel download, picks paid orders only'],
  ['netlify/functions/phonepe-payment-sweep-background.js', /razorpay_payment_id\.is\.null/, 'a query, not wording'],
];

test('nowhere does "no payment id" mean COD without asking first', () => {
  const ROOT = path.resolve(FN, '../..');
  const files = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); } else if (/\.js$/.test(e.name) && !/\.test\.js$/.test(e.name)) files.push(p);
  });
  [FN, path.join(PUB, 'js'), path.join(PUB, 'admin')].forEach(walk);
  ['admin/index.html', 'track/index.html', 'review/index.html', 'support/index.html'].forEach((f) => files.push(path.join(PUB, f)));
  const COD = /\bCOD\b|['"]cod['"]|cash on delivery|cash ready|\bisCOD\b/i;
  const ASKED = /isFreeReship|isFreeCopy|!isFree\b|isReplacement\(order\)/;
  const bad = [];
  let seen = 0;
  for (const p of files) {
    if (!fs.existsSync(p)) continue;
    const rel = path.relative(ROOT, p);
    const L = read(p).split('\n');
    L.forEach((line, i) => {
      if (!/razorpay_payment_id/.test(line) || /^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (!COD.test(L.slice(Math.max(0, i - 1), i + 2).join(' ').replace(/cod_pending|partial_cod\w*/g, ''))) return;
      if (!/[!?]|===/.test(line)) return;
      seen += 1;
      if (ASKED.test(L.slice(Math.max(0, i - 3), i + 4).join(' '))) return;
      if (FINE.some(([f, re]) => f === rel && re.test(line))) return;
      bad.push(`${rel}:${i + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  assert.ok(seen >= 12, `the scan still finds the readings (${seen})`);
  assert.deepEqual(bad, [], 'these would call books that are already paid for COD');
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
  assert.equal(kind(clone({ source: 'replacement', razorpay_order_id: 'IC-R-20261224-AB3CD', status: 'shipped' })), 'free');
  const slip = admin.slice(admin.indexOf('function printLabels()'), admin.indexOf('COLLECT NOTHING', admin.indexOf('function printLabels()')));
  assert.match(slip, /const isCOD = !isFree && /, 'the printed label never says COLLECT CASH on a free copy');
});

test('the ticket assistant is told it is prepaid', () => {
  const { factsText, ORDER_COLUMNS } = require('./support-ticket-ai');
  assert.match(factsText(clone()), /Payment: prepaid \(books sent again, nothing to pay/);
  assert.match(factsText(cod()), /Payment: cash on delivery/);
  assert.ok(ORDER_COLUMNS.split(',').includes('source'), 'the row must carry source, or a clone reads as COD');
});

// An open admin tab keeps the code it was loaded with, so on 25 Dec 2026 a tab
// from before the fix still called a free copy "Cash on delivery". Raising the
// number in public/admin/refresh.json AND data-revision in both pages makes
// every open tab reload itself within a minute (public/admin/refresh.js).
test('open admin tabs are told about the newest admin version', () => {
  const want = JSON.parse(read(path.join(PUB, 'admin/refresh.json'))).revision;
  assert.ok(want >= 2);
  for (const f of ['admin/index.html', 'admin/m/index.html']) {
    assert.equal(Number((read(path.join(PUB, f)).match(/refresh\.js[^>]*data-revision="(\d+)"/) || [])[1]), want, f);
  }
});

'use strict';
// Owner, 31 Dec 2026: "restore razorpay and international payments"; three buttons,
// Cashfree, PhonePe, Razorpay. (22-31 Dec: no Razorpay, India only.)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const Module = require('node:module');
process.env.PHONEPE_CLIENT_ID = process.env.PHONEPE_CLIENT_ID || 'test';        // never used: refused first
process.env.PHONEPE_CLIENT_SECRET = process.env.PHONEPE_CLIENT_SECRET || 'test';
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@netlify/blobs') return { getStore: () => ({ get: async () => null, setJSON: async () => {} }) };
  if (id === '@supabase/supabase-js') return { createClient: () => ({}) };
  return realLoad.call(this, id, ...rest);
};
const intl = require('./international');
const read = (f) => fs.readFileSync(path.join(__dirname, '../../..', f), 'utf8');
const home = { name: 'Test Person', phone: '9876543210', email: 't@example.com', address: '12 Test Street, New Delhi, Delhi' };
const abroad = { ...home, country: 'GB', phone: '+447561228009', address: '1 Road, Oldham, OL1 2JS, United Kingdom' };
const cart = [{ slug: 'x', title: 'X', qty: 1, price: 300 }];
const call = async (name, body, method = 'POST') => {
  const r = await require(`../${name}`).handler({ httpMethod: method, headers: {}, body: JSON.stringify(body) });
  const b = JSON.parse(r.body);
  return { status: r.statusCode, code: b.code, error: b.error, body: b };
};
const off = (t, ...names) => { for (const n of names) process.env[n] = 'off'; t.after(() => { for (const n of names) delete process.env[n]; }); };

test('checkout: Cashfree, PhonePe, Razorpay in that order, then COD', () => {
  const html = read('public/checkout/index.html');
  const at = ['cashfree', 'phonepe', 'razorpay'].map((m) => html.indexOf(`class="pay-method${m === 'phonepe' ? ' active' : ''}" data-method="${m}"`));
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], String(at));
  // PhonePe is the ticked one in the page itself, so checkout works if Cashfree is off.
  assert.match(html, /name="payMethod" value="phonepe" checked/);
  assert.match(html, /if \(!_payMethodChosen && !isIntl\(\)\) tickPayMethod\('cashfree'\);/);
  assert.match(html, /id="payCashfree" style="display:none;"/);
  assert.match(html, /selectedPayMethod\(\) === 'razorpay' \? doRazorpay\(addr, mode\) : doOnlinePay\(addr, mode\)/);
  assert.match(html, /async function doCOD\(/);
  assert.match(html, /<script src="https:\/\/checkout\.razorpay\.com\/v1\/checkout\.js" defer>/);
  // Asked for before the order is made: a blocked script leaves no unpaid order behind.
  assert.ok(html.indexOf("typeof Razorpay !== 'function'") < html.indexOf("fetch('/.netlify/functions/create-order'"));
});

test('an address abroad gets Razorpay only: Cashfree, PhonePe and COD are hidden', () => {
  const html = read('public/checkout/index.html');
  const ui = html.slice(html.indexOf('function applyCountryUi()'), html.indexOf('function calcShipping('));
  for (const s of ['data-method="phonepe"', "'payCashfree'", "'btnPartial'", "'btnCOD'", "'payLaterSlot'"]) assert.ok(ui.includes(s), s);
  assert.match(html, /id="ch-country"/);
  assert.match(html, /src="\/js\/intl-countries\.js\?v=/);
  assert.doesNotMatch(html, /We currently deliver within India only/);
});

test('only checkout (and the hidden eBooks page) loads the Razorpay script', () => {
  for (const f of ['public/index.html', 'public/product/index.html', 'public/js/checkout.js', 'generate_site.py']) {
    assert.doesNotMatch(read(f), /(checkout|cdn)\.razorpay\.com|RAZORPAY_KEY_ID = "/, f);
  }
});

test('Cashfree, PhonePe and COD send an address abroad to Razorpay', async () => {
  assert.equal(intl.accepting(), true);
  for (const name of ['phonepe-create-order', 'cod-order']) {
    const r = await call(name, { cart, payment_mode: 'full', customer: abroad });
    assert.deepEqual([r.status, r.code], [400, 'international_razorpay_only'], name);
  }
  const r = await call('create-order', { cart, payment_mode: 'partial_cod', customer: abroad });
  assert.deepEqual([r.status, r.code], [400, 'international_prepaid_only']);
});

test('the page is told what is open', async () => {
  const r = await call('cashfree-create-order', {}, 'GET');
  assert.deepEqual([r.body.razorpay, r.body.international], [true, true]);
});

test('INTERNATIONAL_ORDERS=off closes orders from abroad everywhere, not Razorpay', async (t) => {
  off(t, 'INTERNATIONAL_ORDERS');
  for (const name of ['create-order', 'phonepe-create-order', 'cod-order']) {
    const r = await call(name, { cart, payment_mode: 'full', customer: abroad });
    assert.deepEqual([r.status, r.code, r.error], [400, 'india_only', intl.CLOSED_MESSAGE], name);
  }
  assert.equal((await call('intl-shipping-quote', { cart, country: 'GB' })).code, 'india_only');
  assert.match(intl.botWhere(), /INDIA ONLY/);
  const g = await call('cashfree-create-order', {}, 'GET');
  assert.deepEqual([g.body.razorpay, g.body.international], [true, false]);
});

test('RAZORPAY_CHECKOUT=off closes both; payments already started are still verified', async (t) => {
  off(t, 'RAZORPAY_CHECKOUT');
  assert.equal(intl.accepting(), false);
  const r = await call('create-order', { cart, payment_mode: 'full', customer: home });
  assert.deepEqual([r.status, r.code], [400, 'razorpay_off']);
  assert.equal((await call('create-order', { cart, payment_mode: 'full', customer: abroad })).code, 'india_only');
  assert.doesNotMatch(read('netlify/functions/verify-payment.js') + read('netlify/functions/razorpay-webhook.js'), /razorpay_off/);
});

test('the bots tell customers abroad to order on the website and pay by Razorpay', () => {
  assert.match(intl.botWhere(), /WORLDWIDE/);
  for (const f of ['whatsapp-bot.js', 'ink-ai.js']) {
    const s = read(`netlify/functions/${f}`);
    assert.match(s, /Deliver to country/, f); assert.match(s, /through Razorpay/, f);
    assert.match(s, /NO PhonePe or Cashfree for international orders/, f);
  }
});

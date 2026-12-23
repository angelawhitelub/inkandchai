'use strict';
// Owner, 22 Dec 2026: "remove razorpay from checkout disable international
// deliveries. only phonepe should be there".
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
const cart = [{ slug: 'x', title: 'X', qty: 1, price: 300 }];
const call = async (name, body) => {
  const r = await require(`../${name}`).handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify(body) });
  return { status: r.statusCode, code: JSON.parse(r.body).code, error: JSON.parse(r.body).error };
};

test('checkout offers Cashfree above PhonePe, and COD; no Razorpay and no country picker', () => {
  const html = read('public/checkout/index.html');
  // Owner, 23 Dec 2026: "move cashfree to upward and down phonepe". PhonePe is
  // the ticked one in the page itself, so checkout works if Cashfree is off.
  assert.ok(html.indexOf('data-method="cashfree"') < html.indexOf('data-method="phonepe"'));
  assert.match(html, /name="payMethod" value="phonepe" checked/);
  assert.match(html, /if \(!_payMethodChosen\) \{\s+el\.querySelector\('input'\)\.checked = true;/);
  assert.doesNotMatch(html, /value="razorpay"|checkout\.razorpay\.com|RAZORPAY_KEY_ID|doRazorpay/);
  assert.doesNotMatch(html, /id="ch-country"|src="\/js\/intl-countries/);
  assert.match(html, /async function doOnlinePay\(/);
  // Cashfree is hidden until the server offers it (cashfree-create-order).
  assert.match(html, /id="payCashfree" style="display:none;"/);
  assert.match(html, /async function doCOD\(/);
  assert.match(html, /We currently deliver within India only/);
});

test('no shop page loads the Razorpay script (the eBooks page is hidden)', () => {
  for (const f of ['public/index.html', 'public/product/index.html', 'public/js/checkout.js', 'generate_site.py']) {
    assert.doesNotMatch(read(f), /(checkout|cdn)\.razorpay\.com|RAZORPAY_KEY_ID = "/, f);
  }
});

test('create-order refuses new Razorpay orders; payments already started are still verified', async () => {
  const r = await call('create-order', { cart, payment_mode: 'full', customer: home });
  assert.deepEqual([r.status, r.code], [400, 'razorpay_off']);
  assert.match(r.error, /PhonePe/);
  assert.doesNotMatch(read('netlify/functions/verify-payment.js') + read('netlify/functions/razorpay-webhook.js'), /razorpay_off/);
});

test('every way of ordering refuses an address abroad', async () => {
  assert.equal(intl.accepting(), false);
  const abroad = { ...home, country: 'GB', phone: '+447561228009', address: '1 Road, Oldham, OL1 2JS, United Kingdom' };
  for (const name of ['create-order', 'phonepe-create-order', 'cod-order']) {
    const r = await call(name, { cart, payment_mode: 'full', customer: abroad });
    assert.deepEqual([r.status, r.code, r.error], [400, 'india_only', intl.CLOSED_MESSAGE], name);
  }
  assert.equal((await call('intl-shipping-quote', { cart, country: 'GB' })).code, 'india_only');
});

test('the bots say India only, and older international orders still go to an agent', () => {
  const w = intl.botWhere();
  assert.match(w, /INDIA ONLY/);
  assert.match(w, /\[ESCALATE\]/);
  assert.doesNotMatch(w, /150|Razorpay/);
  for (const f of ['whatsapp-bot.js', 'ink-ai.js']) assert.doesNotMatch(read(`netlify/functions/${f}`), /worldwide delivery|Deliver to country|through Razorpay/, f);
});

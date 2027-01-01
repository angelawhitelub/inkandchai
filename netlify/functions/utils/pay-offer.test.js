'use strict';
// Owner, 2 Jan 2027: the Paytm cashback card on checkout, product pages and the
// homepage, "only via cashfree", with what the customer effectively pays.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const kv = {};
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === '@netlify/blobs') return { getStore: (s) => ({ get: async (k) => kv[`${s}:${k}`] || null, setJSON: async (k, v) => { kv[`${s}:${k}`] = JSON.parse(JSON.stringify(v)); } }) };
  return realLoad.call(this, id, ...rest);
};
Object.assign(process.env, { CASHFREE_APP_ID: 'test', CASHFREE_SECRET_KEY: 'test', CASHFREE_CHECKOUT: 'on', PAY_OFFER_CARD: 'on', ADMIN_SECRET: process.env.ADMIN_SECRET || 'test-secret' });

const card = require('../../../public/js/pay-offer.js');
const cf = require('./cashfree');
const offers = require('./pay-offer');
const delivery = require('./free-delivery');
const read = (f) => fs.readFileSync(path.join(__dirname, '../../..', f), 'utf8');

// Cashfree's own answer on 2 Jan 2027 (POST /pg/eligibility/offers).
const TERMS = '• New Paytm users (i.e. users making their first-ever Paytm transaction after app download) will get ₹100 cashback, and users who have not used Paytm in the last 60 days will get up to ₹300 cashback.<br> • A Paytm repeat user will receive a 5% discount coupon (Max up to ₹500), redeemable on subsequent Gold purchases within the Paytm app.<br> • Offers cannot be combined. Each user is eligible for only one offer, once, during the campaign period. <br>• To qualify, users must complete a payment of ₹99 or more on the merchant app using Paytm UPI during the offer period.<br> • Eligible users will receive a scratch card in the Paytm app.<br> • Scratch cards issued under this offer will expire 2 days after issuance.<br> • Once the user scratches the scratch card, the cashback will be credited within 24 hours. <br>';
const row = (change = {}) => ({
  eligibility: true,
  entity_type: 'CASHBACK',
  entity_details: {
    offer_details: { offer_type: 'CASHBACK', cashback_details: { cashback_type: 'flat', cashback_value: 100, max_cashback_amount: 100 } },
    offer_meta: { offer_title: 'Flat ₹100 Cashback Tncs Apply*', offer_code: 'PAYTM', offer_end_time: '2027-01-31T18:29:59Z' },
    offer_status: 'active',
    offer_tnc: { offer_tnc_type: 'text', offer_tnc_value: TERMS },
    ...change,
  },
});
const other = { eligibility: true, entity_details: { offer_meta: { offer_code: 'PAYTMUPICC' }, offer_status: 'active' } };
const OFFER = { amount: 100, min: 99, ends: '2027-01-31T18:29:59Z' };
const text = (html) => html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('Cashfree’s answer: the offer is taken only while it runs on the conditions the card states', () => {
  assert.deepEqual(offers.fromCashfree([other, row()]), OFFER);
  for (const [why, rows] of [
    ['not listed', [other]], ['empty', []], ['not a list', { message: 'x' }],
    ['paused', [row({ offer_status: 'inactive' })]],
    ['not for this payment', [{ ...row(), eligibility: false }]],
    ['a percentage now', [row({ offer_details: { cashback_details: { cashback_type: 'percentage', cashback_value: 5 } } })]],
    ['no longer for first-time users', [row({ offer_tnc: { offer_tnc_value: TERMS.replace('first-ever', 'next') } })]],
    ['another smallest payment', [row({ offer_tnc: { offer_tnc_value: TERMS.replace('₹99 or more', '₹499 or more') } })]],
    ['another scratch period', [row({ offer_tnc: { offer_tnc_value: TERMS.replace('expire 2 days', 'expire 1 day') } })]],
    ['the amount and the text disagree', [row({ offer_details: { cashback_details: { cashback_type: 'flat', cashback_value: 75 } } })]],
    ['no end date', [row({ offer_meta: { offer_code: 'PAYTM' } })]],
  ]) assert.equal(offers.fromCashfree(rows), null, why);
});

test('the card goes when the offer ends, when Cashfree has not answered for a day, and by either switch', (t) => {
  const at = '2027-01-02T00:00:00Z';
  const doc = { offer: OFFER, at };
  const now = Date.parse(at);
  assert.deepEqual(offers.live(doc, now + 3600e3), OFFER);
  assert.equal(offers.live(doc, now + 25 * 3600e3), null, 'a day without an answer');
  assert.equal(offers.live({ offer: OFFER, at: '2027-01-31T18:20:00Z' }, Date.parse('2027-01-31T18:30:00Z')), null, 'ended');
  assert.equal(offers.live({ offer: null, at }, now), null);
  assert.equal(offers.live(null, now), null);
  t.after(() => { process.env.PAY_OFFER_CARD = 'on'; process.env.CASHFREE_CHECKOUT = 'on'; });
  for (const name of ['PAY_OFFER_CARD', 'CASHFREE_CHECKOUT']) {
    process.env[name] = 'off';
    assert.equal(offers.live(doc, now + 1), null, name);
    process.env[name] = 'on';
  }
});

test('the sums: delivery on small orders counts, and never an offer that does not fit', () => {
  assert.equal(card.FREE_ABOVE, delivery.PREPAID_FREE_ABOVE);
  assert.equal(card.FEE, delivery.SHIPPING_FEE);
  const s = (price, free) => card.sums(OFFER, price, free);
  assert.deepEqual(s(499), { pay: 499, ship: 0, effective: 399 });
  assert.deepEqual(s(201), { pay: 201, ship: 0, effective: 101 });
  assert.deepEqual(s(200), { pay: 240, ship: 40, effective: 140 });
  assert.deepEqual(s(150, true), { pay: 150, ship: 0, effective: 50 }, 'a free-delivery book');
  assert.deepEqual(s(403.1, true), { pay: 403.1, ship: 0, effective: 303.1 });
  assert.equal(s(60), null, '₹0 left');
  assert.equal(s(98, true), null, 'below Paytm’s smallest payment');
  assert.equal(s(0), null);
  assert.equal(card.rupees(123456.5), '₹1,23,456.50');
  assert.equal(card.rupees(1899), '₹1,899');
  assert.equal(card.lastDay(OFFER.ends), '31 January');
});

test('product page card: effective price, Cashfree, and who gets it, all in sight', () => {
  const html = card.pageCard(OFFER, 199, false);
  const seen = text(html);
  assert.match(seen, /₹100 cashback Pay ?tm for first-time users Effective price ₹139 Apply Pay ₹239 with delivery through Cashfree , ₹100 comes back in your Paytm app\. How it works/);
  // Other scripts find the book's price by these; the card's numbers are not the price.
  assert.doesNotMatch(html, /data-product-price|class="(price|orig|save-badge)"/);
  assert.match(html, /data-nosnippet/);
  assert.match(html, new RegExp(`<script src="/js/pay-offer\\.js\\?v=${card.VERSION}" defer></script>$`));
  assert.deepEqual(JSON.parse(html.match(/data-offer="([^"]+)"/)[1].replace(/&quot;/g, '"')), OFFER);
  assert.equal(card.pageCard(OFFER, 59, false), '');
});

test('what the customer has to do and who gets what is one tap away, and after Apply in the card itself', () => {
  const view = { at: 'checkout', pay: 499, ship: 0, effective: 399 };
  const open = text(card.inner(OFFER, { ...view, open: true }));
  for (const s of ['Choose Cashfree at checkout', 'tap APPLY on the PAYTM offer', 'Pay ₹99 or more with the Paytm app', 'within 2 days', 'Your first ever payment with Paytm: ₹100',
    'Paytm not used in the last 60 days: up to ₹300', 'Everyone else: a Paytm Gold coupon, no cashback', 'Once per person, until 31 January', 'Paytm decides who gets it']) assert.ok(open.includes(s), s);
  assert.match(text(card.inner(OFFER, view)), /Effective total ₹399/);
  assert.match(text(card.inner(OFFER, { ...view, chosen: true })), /✓ Saved Next page: tap APPLY on the PAYTM offer, then pay with the Paytm app/);
  assert.match(text(card.inner(OFFER, { ...view, other: true })), /Only with Cashfree\. Tap Apply to pay there/);
  assert.match(text(card.inner(OFFER, { ...view, at: 'home' })), /Effective price ₹499 → ₹399 Apply Example: pay ₹499 through Cashfree .*Until 31 January/);
});

test('all three places carry the card, with the current script version', () => {
  const tag = `/js/pay-offer.js?v=${card.VERSION}"`;
  const page = read('public/checkout/index.html');
  const at = ['class="pay-method" data-method="razorpay"', 'id="payOffer"', 'id="btnPayNow"'].map((s) => page.indexOf(s));
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], 'between the payment buttons and Pay Now');
  assert.ok(page.includes(tag));
  assert.match(page, /applyCashbackUi\(\);\n {2}applyPayOfferUi\(\);\n\}/, 'redrawn with the totals');
  assert.match(page, /const offer = _cashfreeOn && !isIntl\(\) \? _payOffer : null;/);

  const theme = read('site_theme.py');
  assert.ok(theme.includes('<div id="payOffer" data-at="home"></div>') && theme.includes(tag));

  const worker = read('worker/index.js');
  assert.equal(worker.split('await withPayOffer(').length - 1, 2, 'catalogue pages and admin-made pages');
  assert.match(worker, /soldOutSet\(env, ctx, origin\)\)\.has\(key\)\) return response/);
});

test('the switch is on together with Cashfree, and the job that checks the offer runs every 15 minutes', () => {
  const toml = read('wrangler.toml');
  if (/^PAY_OFFER_CARD = "on"/m.test(toml)) assert.match(toml, /^CASHFREE_CHECKOUT = "on"/m);
  assert.match(read('jobs.toml'), /\[functions\."pay-offer-scheduled"\]\n {2}schedule = "\*\/15 \* \* \* \*"/);
  assert.match(toml, /^ {2}"\*\/15 \* \* \* \*"/m);
  assert.match(read('worker/scheduled-jobs.mjs'), /^ {2}'pay-offer-scheduled',/m);
});

test('the job saves Cashfree’s answer; the checkout and homepage get it, strangers cannot start it', async (t) => {
  const job = require('../pay-offer-scheduled').handler;
  const ask = async () => JSON.parse((await require('../cashfree-create-order').handler({ httpMethod: 'GET' })).body);
  const real = cf.offersFor;
  t.after(() => { cf.offersFor = real; });
  let asked = 0;
  const now = new Date(Date.now() + 30 * 86400e3).toISOString();   // the real end date passes one day
  const running = row(); running.entity_details.offer_meta.offer_end_time = now;
  cf.offersFor = async () => { asked += 1; return { ok: true, status: 200, data: [other, running] }; };

  assert.equal((await ask()).offer, undefined, 'nothing saved yet');
  assert.equal((await job({ httpMethod: 'GET', headers: {} })).statusCode >= 401, true);
  assert.equal(asked, 0);

  const cron = { httpMethod: 'POST', headers: { 'x-cloudflare-cron': '*/15 * * * *' } };
  assert.equal(JSON.parse((await job(cron)).body).card, true);
  assert.deepEqual((await ask()).offer, { ...OFFER, ends: now });

  cf.offersFor = async () => ({ ok: false, status: 500, data: {} });
  assert.equal((await job(cron)).statusCode, 502);
  assert.ok((await ask()).offer, 'one failed question does not take the card away');

  cf.offersFor = async () => ({ ok: true, status: 200, data: [other] });
  assert.equal(JSON.parse((await job(cron)).body).card, false);
  assert.equal((await ask()).offer, undefined, 'ended at Cashfree: gone here');
});

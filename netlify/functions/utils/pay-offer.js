'use strict';

/**
 * Is Cashfree still running the Paytm cashback offer the shop advertises?
 *
 * The card (public/js/pay-offer.js) promises other people's money, so it must
 * never outlive the offer or describe an older version of it. Every 15 minutes
 * pay-offer-scheduled asks Cashfree which offers it shows on a payment, and the
 * answer is kept in KV. Ended, paused, changed conditions, or no answer for a
 * day: no card anywhere. Off by hand: PAY_OFFER_CARD in wrangler.toml.
 */

const cf = require('./cashfree');

const STORE = 'catalog';
const KEY = 'pay-offer';
const CODE = 'PAYTM';
const ASK_FOR = 499;   // rupees; the offer does not depend on the amount
const FRESH_MS = 24 * 3600 * 1000;

// What the card tells customers, as Cashfree words it. The smallest payment is
// only in this text (their min_amount field says 0).
const MIN_PAYMENT = 99;
const SAID = [
  /first-ever Paytm transaction/i,
  /not used Paytm in the last 60 days will get up to ₹300/i,
  /only one offer, once/i,
  /payment of ₹99 or more/i,
  /using Paytm UPI/i,
  /expire 2 days after/i,
  /credited within 24 hours/i,
];

const store = () => require('@netlify/blobs').getStore(STORE);
const on = () => cf.checkoutOn() && String(process.env.PAY_OFFER_CARD || '').toLowerCase() === 'on';

/** The offer in Cashfree's list as the card shows it, or null when it is not there on these conditions. */
function fromCashfree(rows) {
  const row = (Array.isArray(rows) ? rows : []).find((r) => r && r.entity_details && r.entity_details.offer_meta && r.entity_details.offer_meta.offer_code === CODE);
  if (!row || row.eligibility === false) return null;
  const { offer_status: status, offer_meta: meta, offer_details: details, offer_tnc: tnc } = row.entity_details;
  const back = (details && details.cashback_details) || {};
  const text = String((tnc && tnc.offer_tnc_value) || '');
  const amount = Number(back.cashback_value);
  if (String(status).toLowerCase() !== 'active' || back.cashback_type !== 'flat' || !(amount > 0)) return null;
  if (!text.includes(`will get ₹${amount} cashback`) || !SAID.every((re) => re.test(text))) return null;
  if (!Number.isFinite(Date.parse(meta.offer_end_time))) return null;
  return { amount, min: MIN_PAYMENT, ends: meta.offer_end_time };
}

/** The offer to show right now from the saved answer { offer, at }, or null. */
function live(doc, now = Date.now()) {
  const offer = doc && doc.offer;
  return offer && on() && now < Date.parse(offer.ends) && now - Date.parse(doc.at) < FRESH_MS ? offer : null;
}

/** For the checkout and the homepage. Never fails: no answer is no offer. */
async function current() {
  try { return live(await store().get(KEY, { type: 'json' })); } catch { return null; }
}

/** Asks Cashfree and saves what it says. An error keeps the last answer (until it is a day old). */
async function refresh() {
  const r = await cf.offersFor(ASK_FOR);
  if (!r.ok || !Array.isArray(r.data)) throw new Error(`Cashfree offers: HTTP ${r.status}`);
  const doc = { offer: fromCashfree(r.data), at: new Date().toISOString() };
  await store().setJSON(KEY, doc);
  return doc;
}

module.exports = { STORE, KEY, fromCashfree, live, current, refresh, on };

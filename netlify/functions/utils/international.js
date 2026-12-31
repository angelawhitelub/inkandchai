'use strict';
/**
 * International delivery (owner, 4 Dec 2026).
 *
 * Closed 22-31 Dec 2026, open again since 31 Dec (owner: "restore razorpay and
 * international payments"). To close it: INTERNATIONAL_ORDERS = "off" in
 * wrangler.toml and deploy; checkout hides the country picker, and the quote, the
 * order functions and the bots say India only. The policy pages are edited by hand.
 *
 *   - Countries: worldwide since 18 Dec 2026 (owner), utils/intl-rates: every country
 *     with an India Post rate, 150 of them; it was 12. Checkout offers only these.
 *   - Shipping (owner, 7 Dec 2026): India Post International Tracked Packet
 *     (ITPS) rate for the country at the CART'S WEIGHT + ₹500 (HANDLING_FEE),
 *     once per order. Weight = each book's weight_grams from admin (custom
 *     listing or catalogue book details), else an estimate from its pages, else
 *     DEFAULT_BOOK_GRAMS a copy ("Set of 4" counts 4), + PACKING_GRAMS. Past the country's ITPS limit (2 or 5 kg)
 *     it goes as several full packets plus the rest. The customer sees one
 *     shipping figure only, never the rate, the weight or the ₹500.
 *     Checkout asks intl-shipping-quote; create-order charges the same.
 *     Was a flat ₹1,500 per 500 g (4–7 Dec), then the 500 g rate (7 Dec).
 *   - Payment: Razorpay only (it takes foreign cards), charged in INR. No COD,
 *     no partial COD, no PhonePe, no Pay Later.
 *   - Booking: by hand. No domestic courier path may book an international
 *     order (utils/booking-guard refuses them); the owner books with an
 *     international courier and enters the tracking number in admin.
 *
 * The order is marked two ways, so every path can tell:
 *   - the delivery address ends with the country's name ("…, United Arab Emirates");
 *   - cart_items[0]._ship_country carries the ISO code.
 * Pages read the list from public/js/intl-countries.js, built from this file by
 * scripts/build-intl-countries.js; a test keeps the two in step.
 */

// Razorpay is the only gateway for these orders, so without it they are closed too.
const razorpayOn = () => String(process.env.RAZORPAY_CHECKOUT || '').toLowerCase() !== 'off';
const accepting = () => razorpayOn() && String(process.env.INTERNATIONAL_ORDERS || '').toLowerCase() !== 'off';
const CLOSED_MESSAGE = 'We currently deliver within India only. Please enter an address in India.';
/** What an order function that is not Razorpay answers for an address abroad. */
const notHere = (what) => (accepting()
  ? { error: `International orders are paid online with Razorpay (cards accepted worldwide). ${what} only for addresses in India.`, code: 'international_razorpay_only' }
  : { error: CLOSED_MESSAGE, code: 'india_only' });

const SLAB_GRAMS = 660;          // one book's worth, packed: the bots' "about" figure
const HANDLING_FEE = 500;        // owner's amount on top of India Post, never shown on its own
const ITPS_STEP_GRAMS = 50;
// A book with no weight in admin. By its pages when those are known: 100 g + 1 g
// a page (owner, 11 Dec 2026: over 400 pages is over 500 g; his 700-page novels
// weigh 790 and 800 g). With neither, 600 g; it was 420 g, and an order of
// four thick novels was undercharged (IC-CW-20261210-9MD85).
const DEFAULT_BOOK_GRAMS = 600;
const COVER_GRAMS = 100;
const PACKING_GRAMS = 60;

const { TRACKED, SPEED_POST, NOT_SERVED, FIRST_12, POSTAL } = require('./intl-rates');

// code -> { first, step, unit (grams a step covers), maxKg }
const ITPS = {};
for (const [code, [, , first, step, maxKg]] of Object.entries(TRACKED)) ITPS[code] = { first, step, unit: ITPS_STEP_GRAMS, maxKg };
for (const [code, [, , first, step]] of Object.entries(SPEED_POST)) ITPS[code] = { first, step, unit: 250, maxKg: 20, speedPost: true };

/** India Post's own charge for this weight, or null for a country without a rate. */
function itpsCost(code, grams) {
  const r = ITPS[String(code || '').trim().toUpperCase()];
  if (!r) return null;
  const steps = Math.max(1, Math.ceil((Number(grams) || 0) / r.unit));
  return r.first + r.step * (steps - 1);
}

// The first 12 in the owner's order, then everyone else by name.
const COUNTRIES = [...Object.entries(TRACKED), ...Object.entries(SPEED_POST)]
  .map(([code, [name, dial]]) => ({ code, name, dial, ...(POSTAL[code] ? { postal: POSTAL[code] } : {}) }))
  .sort((a, b) => {
    const i = FIRST_12.indexOf(a.code), j = FIRST_12.indexOf(b.code);
    return i >= 0 || j >= 0 ? (i < 0 ? 99 : i) - (j < 0 ? 99 : j) : a.name.localeCompare(b.name);
  });

/**
 * What we promise there. The first 12 keep the owner's figures (12 Dec 2026).
 * Post to the rest of the world is slower and less even, so they get longer:
 * a 30-day refund promise to Brazil or Kenya would be paid out on parcels that
 * are merely on their way.
 */
function promise(code) {
  return FIRST_12.includes(code) ? { days: '10\u201320 days', refund: 30 } : { days: '15\u201330 days', refund: 45 };
}

const BY_CODE = new Map(COUNTRIES.map((c) => [c.code, c]));

function countryByCode(code) {
  return BY_CODE.get(String(code || '').trim().toUpperCase()) || null;
}

/** The country an address string ends with, or null (India / unknown). */
function countryFromAddress(address) {
  const tail = String(address || '').trim().replace(/[.\s,]+$/, '').toLowerCase();
  if (!tail) return null;
  for (const c of COUNTRIES) {
    const name = c.name.toLowerCase();
    if (tail === name || tail.endsWith(', ' + name) || tail.endsWith(',' + name)) return c;
  }
  return null;
}

/** An order row (or anything with cart_items / customer_address) bound for abroad. */
function shipCountry(order) {
  if (!order) return null;
  const items = Array.isArray(order.cart_items) ? order.cart_items : [];
  const tagged = items[0] && items[0]._ship_country;
  if (tagged && String(tagged).toUpperCase() !== 'IN') return countryByCode(tagged) || { code: String(tagged).toUpperCase(), name: String(tagged), dial: '' };
  return countryFromAddress(order.customer_address || order.address || '');
}
const isInternational = (order) => !!shipCountry(order);

/** India Post's charge for this weight, split into packets at the country's limit. */
function itpsCostSplit(code, grams) {
  const r = ITPS[String(code || '').trim().toUpperCase()];
  if (!r) return null;
  const g = Math.max(1, Math.round(Number(grams) || 0));
  const max = r.maxKg * 1000;
  const full = Math.floor(g / max);
  const rest = g - full * max;
  return full * itpsCost(code, max) + (rest > 0 ? itpsCost(code, rest) : 0);
}

/** Shipping an order of this weight costs the customer: India Post + ₹500 once. */
function feeForWeight(grams, code) {
  const cost = itpsCostSplit(code, grams);
  if (cost == null) throw new Error(`No international rate for ${code || '(no country)'}`);
  return cost + HANDLING_FEE;
}

/** One book's shipping (500 g): the figure the bots quote as "about". */
function internationalShipping(code) { return feeForWeight(SLAB_GRAMS, code); }

/** Copies a title stands for: "Set of 4", "Combo of 3", "(5 Books)", "3 Books Set" → N; else 1. */
function copiesInTitle(title) {
  const t = String(title || '');
  const m = /\b(?:set|combo|pack|bundle|box set)\s+of\s+(\d{1,2})\b/i.exec(t)
    || /\(\s*(\d{1,2})\s+books?\s*\)/i.exec(t)
    || /\b(\d{1,2})\s+books?\s+(?:set|combo|bundle|collection|box)\b/i.exec(t);
  const n = m ? parseInt(m[1], 10) : 1;
  return n >= 2 && n <= 20 ? n : 1;
}

const slugOf = (line) => String((line && line.slug) || '').trim().toLowerCase();

/** Grams of one listing with no weight in admin: from its pages, else the default per copy. */
function estimateGrams(title, pages) {
  const copies = copiesInTitle(title);
  const p = Number(pages);
  // A set's pages are trusted only when they can be the whole set's (100+ a book).
  if (p >= 40 && p <= 10000 && p >= (copies > 1 ? copies * 100 : 0)) return Math.round(COVER_GRAMS * copies + p);
  return DEFAULT_BOOK_GRAMS * copies;
}

/** Grams of a priced cart: facts { slug: { weight, pages } } from admin (a plain number is a weight). */
function cartGrams(cart, facts = {}) {
  let g = 0;
  for (const line of Array.isArray(cart) ? cart : []) {
    if (!line || line._payment || line.__payment) continue;
    const qty = Math.max(1, parseInt(line.qty ?? line.quantity ?? 1, 10) || 1);
    const f = facts[slugOf(line)];
    const known = Number(f && typeof f === 'object' ? f.weight : f);
    const each = Number.isFinite(known) && known > 0 ? known : estimateGrams(line.title || line.name, f && f.pages);
    g += each * qty;
  }
  return g > 0 ? Math.round(g + PACKING_GRAMS) : 0;
}

/** { slug: { weight, pages } } for these slugs: custom listings first, then catalogue book details. */
async function loadWeights(supabase, slugs) {
  const want = [...new Set((slugs || []).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))].slice(0, 200);
  const out = {};
  if (!supabase || !want.length) return out;
  const take = (rows) => {
    for (const r of rows || []) {
      const cur = out[String(r.slug).toLowerCase()] || (out[String(r.slug).toLowerCase()] = {});
      const w = Number(r.weight_grams), p = Number(r.pages);
      if (!cur.weight && w > 0 && w <= 50000) cur.weight = w;
      if (!cur.pages && p > 0) cur.pages = p;
    }
  };
  try {
    const { data } = await supabase.from('custom_products').select('slug,weight_grams,pages')
      .or(want.map((x) => `slug.ilike.${x}`).join(','));
    take(data);
  } catch { /* no details: defaults */ }
  try {
    const { data } = await supabase.from('catalog_content').select('slug,weight_grams,pages').in('slug', want);
    take(data);
  } catch { /* no details: defaults */ }
  return out;
}

/** Shipping for a priced cart (resolveCartPrices) to this country: { shipping, grams }. */
async function quoteShipping(supabase, cart, code) {
  const weights = await loadWeights(supabase, (cart || []).map(slugOf));
  const grams = cartGrams(cart, weights) || SLAB_GRAMS;
  return { shipping: feeForWeight(grams, code), grams };
}

/**
 * What both bots say about where we deliver (whatsapp-bot, ink-ai). "About"
 * figures are for one book; the list is kept short because it goes with every
 * reply. Never a rate, a weight or the surcharge (owner, 7 Dec 2026).
 */
const BOT_FIGURES = [...FIRST_12, 'DE', 'FR', 'NL', 'IE', 'ES', 'SE', 'CH', 'NZ', 'MY', 'JP', 'TH', 'BD', 'LK', 'MV', 'ZA', 'KE', 'MU'];
function botWhere() {
  if (!accepting()) {
    return `- We deliver within INDIA ONLY. International delivery is closed for now: if someone asks for delivery to any other country, say politely that we currently deliver within India only. Never quote international shipping, never promise a date it will reopen, and never call submit_order_request for an address outside India. Someone living abroad can still order for an address in India.
- An international order placed BEFORE that is still shipped and supported as promised (booked by hand; tracking is sent by WhatsApp and email; refund in full if not delivered within 30 days of dispatch, 45 for some countries). Any change, cancellation, return or problem on one: hand it to an agent (end with [ESCALATE]).`;
  }
  return `- We deliver WORLDWIDE, to ${COUNTRIES.length} countries: checkout lists them under "Deliver to country". We do NOT deliver to Pakistan or Italy. If a country is missing from the checkout list, say politely that we do not deliver there yet.`;
}
function botFigures() {
  return BOT_FIGURES.map((c) => `${c === 'AE' ? 'UAE' : countryByCode(c).name} ₹${internationalShipping(c).toLocaleString('en-IN')}`).join(', ');
}

/** Every country's checkout shipping, { AE: 820, ... } -- what the checkout page shows. */
function checkoutShippingTable() {
  return Object.fromEntries(COUNTRIES.map((c) => [c.code, internationalShipping(c.code)]));
}

/**
 * A phone number in international form, "+<dial><number>". The leading "+" is
 * kept on purpose: utils/whatsapp normalizePhone treats a bare 10-digit number
 * as Indian, and a Singapore number (65 + 8 digits) is exactly 10 digits.
 * Returns '' when the national part is not 6-12 digits.
 */
function intlPhone(dial, raw) {
  const d = String(dial || '').replace(/\D/g, '');
  let n = String(raw || '').replace(/\D/g, '');
  if (!d) return '';
  if (String(raw || '').trim().startsWith('+') && n.startsWith(d)) n = n.slice(d.length);
  else if (n.startsWith('00' + d)) n = n.slice(2 + d.length);
  // Typed with the code but no +: "971501234567", "33612345678". Brazil's 55 is also an area code.
  else if (n.startsWith(d) && (n.length > 12 || (n.length > 10 && n.length - d.length >= 8 && d !== '55'))) n = n.slice(d.length);
  else if (d === '7' && n.length === 11 && n[0] === '8') n = n.slice(1);      // Russia, Kazakhstan: 8 is the trunk prefix
  if (d !== '225' && d !== '229') n = n.replace(/^0+/, '');                    // Ivory Coast and Benin keep their 0
  if (n.length < 6 || n.length > 12) return '';
  return '+' + d + n;
}

module.exports = {
  accepting, razorpayOn, CLOSED_MESSAGE, notHere,
  COUNTRIES, NOT_SERVED, FIRST_12, promise, SLAB_GRAMS, HANDLING_FEE, ITPS, DEFAULT_BOOK_GRAMS, PACKING_GRAMS,
  countryByCode, countryFromAddress, shipCountry, isInternational,
  botWhere, botFigures, internationalShipping, feeForWeight, itpsCost, itpsCostSplit, checkoutShippingTable, intlPhone,
  copiesInTitle, estimateGrams, cartGrams, loadWeights, quoteShipping,
};

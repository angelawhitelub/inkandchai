'use strict';
/**
 * International delivery (owner, 4 Dec 2026).
 *
 *   - Countries: the main diaspora list below. Checkout offers only these.
 *   - Shipping (owner, 7 Dec 2026): India Post International Tracked Packet
 *     (ITPS) rate for the country at 500 g + ₹500 (HANDLING_FEE). Checkout
 *     charges that one figure; the customer never sees the India Post rate or
 *     the ₹500 split out. A heavier parcel owes the India Post difference
 *     (feeForWeight − what was paid), asked after the order is placed.
 *     Was a flat ₹1,500 per 500 g (4–7 Dec).
 *   - Payment: Razorpay only (it takes foreign cards), charged in INR. No COD,
 *     no partial COD, no PhonePe, no Pay Later.
 *   - Booking: by hand. No domestic courier path may book an international
 *     order (utils/booking-guard refuses them); the owner books with an
 *     international courier and enters the tracking number in admin.
 *
 * The order is marked two ways, so every path can tell:
 *   - the delivery address ends with the country's name ("…, United Arab Emirates");
 *   - cart_items[0]._ship_country carries the ISO code.
 * The checkout page keeps its own copy of COUNTRIES; keep the two in step.
 */

const SLAB_GRAMS = 500;          // what checkout charges for
const HANDLING_FEE = 500;        // owner's amount on top of India Post, never shown on its own
const ITPS_STEP_GRAMS = 50;

/**
 * India Post ITPS tariff, INR: first 50 g, each further 50 g, max kg.
 * DOP CF-71/38-2024 (w.e.f. 1 Apr 2025) and CF-71/17/2025 (w.e.f. 29 Oct 2025),
 * read from third-party copies of the OMs. GB is not in either OM: its figure
 * is from a shipping guide (Nov 2026) -- confirm at the counter.
 */
const ITPS = {
  AE: { first: 185, step: 15, maxKg: 5 }, SA: { first: 280, step: 25, maxKg: 2 },
  QA: { first: 385, step: 25, maxKg: 2 }, KW: { first: 230, step: 25, maxKg: 2 },
  OM: { first: 200, step: 15, maxKg: 5 }, BH: { first: 290, step: 20, maxKg: 2 },
  US: { first: 400, step: 35, maxKg: 2 }, GB: { first: 200, step: 25, maxKg: 5 },
  CA: { first: 360, step: 40, maxKg: 2 }, AU: { first: 370, step: 40, maxKg: 2 },
  SG: { first: 185, step: 15, maxKg: 5 }, NP: { first: 220, step: 15, maxKg: 2 },
};

/** India Post's own charge for this weight, or null for a country without a rate. */
function itpsCost(code, grams) {
  const r = ITPS[String(code || '').trim().toUpperCase()];
  if (!r) return null;
  const steps = Math.max(1, Math.ceil((Number(grams) || 0) / ITPS_STEP_GRAMS));
  return r.first + r.step * (steps - 1);
}

const COUNTRIES = [
  { code: 'AE', name: 'United Arab Emirates', dial: '971' },
  { code: 'SA', name: 'Saudi Arabia', dial: '966' },
  { code: 'QA', name: 'Qatar', dial: '974' },
  { code: 'KW', name: 'Kuwait', dial: '965' },
  { code: 'OM', name: 'Oman', dial: '968' },
  { code: 'BH', name: 'Bahrain', dial: '973' },
  { code: 'US', name: 'United States', dial: '1' },
  { code: 'GB', name: 'United Kingdom', dial: '44' },
  { code: 'CA', name: 'Canada', dial: '1' },
  { code: 'AU', name: 'Australia', dial: '61' },
  { code: 'SG', name: 'Singapore', dial: '65' },
  { code: 'NP', name: 'Nepal', dial: '977' },
];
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

/** Shipping a parcel of this weight costs the customer: India Post + ₹500. */
function feeForWeight(grams, code) {
  const cost = itpsCost(code, Math.max(1, Number(grams) || 0));
  if (cost == null) throw new Error(`No international rate for ${code || '(no country)'}`);
  return cost + HANDLING_FEE;
}

/** Shipping charged at checkout for an international order: the 500 g figure. */
function internationalShipping(code) { return feeForWeight(SLAB_GRAMS, code); }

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
  else if (n.length > 12 && n.startsWith(d)) n = n.slice(d.length);
  n = n.replace(/^0+/, '');
  if (n.length < 6 || n.length > 12) return '';
  return '+' + d + n;
}

module.exports = {
  COUNTRIES, SLAB_GRAMS, HANDLING_FEE, ITPS,
  countryByCode, countryFromAddress, shipCountry, isInternational,
  internationalShipping, feeForWeight, itpsCost, checkoutShippingTable, intlPhone,
};

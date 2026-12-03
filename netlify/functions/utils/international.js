'use strict';
/**
 * International delivery (owner, 4 Dec 2026).
 *
 *   - Countries: the main diaspora list below. Checkout offers only these.
 *   - Shipping: ₹1,500 per 500 g. Checkout charges one slab (₹1,500); if the
 *     parcel weighs more, the owner asks the customer for the difference after
 *     the order is placed.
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

const PER_500G_FEE = 1500;
const SLAB_GRAMS = 500;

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

/** Shipping charged at checkout for an international order: one 500 g slab. */
function internationalShipping() { return PER_500G_FEE; }

/** Shipping owed for a real parcel weight, ₹1,500 per started 500 g. */
function feeForWeight(grams) {
  const g = Math.max(1, Number(grams) || 0);
  return Math.ceil(g / SLAB_GRAMS) * PER_500G_FEE;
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
  COUNTRIES, PER_500G_FEE, SLAB_GRAMS,
  countryByCode, countryFromAddress, shipCountry, isInternational,
  internationalShipping, feeForWeight, intlPhone,
};

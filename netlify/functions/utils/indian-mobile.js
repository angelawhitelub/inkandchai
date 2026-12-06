'use strict';

/**
 * An Indian mobile number, as couriers and WhatsApp need it: exactly 10 digits
 * starting 6-9.
 *
 * Checkout used to accept "at least 10 digits", so 98113265855 (11 digits, a
 * typo) was saved and booked, and the courier could not reach the customer
 * (IC-20261202-JUM7N, delivery failed; owner, 6 Dec 2026). The country code and
 * a trunk 0 are what people legitimately add, so those are stripped; anything
 * else that is not 10 digits is refused with a message that says why.
 */

function indianMobile(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 13 && d.startsWith('091')) d = d.slice(3);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

/** Why a number was refused, for the customer. '' when it is fine. */
function mobileProblem(raw) {
  if (indianMobile(raw)) return '';
  const d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (!d) return 'Please enter your 10-digit mobile number.';
  if (d.length !== 10) return `Your mobile number has ${d.length} digits (${d}). It must be exactly 10 digits — please check it.`;
  return 'Indian mobile numbers start with 6, 7, 8 or 9 — please check your number.';
}

module.exports = { indianMobile, mobileProblem };

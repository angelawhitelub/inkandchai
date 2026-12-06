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

// Browser autofill on a type=tel field puts the PHONE'S OWN region code in
// front: a US/UK-region Chrome turned 93101 13879 into 1 919310113879 and
// 44 918329691829 (39 shipped orders, Nov-Dec 2026). No Indian mobile starts
// with these digits, so a foreign code is dropped when what is left is a clean
// Indian number (with or without 91).
const FOREIGN_CODES = ['1', '44', '234', '971', '966', '974', '965', '968', '973', '977', '61', '65', '92', '880', '94', '27', '49', '33'];
const MOBILE = /^[6-9]\d{9}$/;

function indianMobile(raw) {
  const all = String(raw == null ? '' : raw).replace(/\D/g, '');
  const local = (d) => {
    if (MOBILE.test(d)) return d;
    if (d.length === 12 && d.startsWith('91') && MOBILE.test(d.slice(2))) return d.slice(2);
    if (d.length === 13 && d.startsWith('091') && MOBILE.test(d.slice(3))) return d.slice(3);
    if (d.length === 11 && d.startsWith('0') && MOBILE.test(d.slice(1))) return d.slice(1);
    return null;
  };
  const direct = local(all);
  if (direct) return direct;
  for (const code of FOREIGN_CODES) {
    if (!all.startsWith(code)) continue;
    const rest = all.slice(code.length);
    if (MOBILE.test(rest)) return rest;
    if (rest.length === 12 && rest.startsWith('91') && MOBILE.test(rest.slice(2))) return rest.slice(2);
  }
  return null;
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

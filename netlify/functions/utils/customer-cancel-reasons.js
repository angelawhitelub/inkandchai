'use strict';

/**
 * Why a CUSTOMER cancels their order: the fixed list behind every customer
 * cancel button (owner, 28 Dec 2026). My Orders (public/js/auth.js) and the
 * order help page show the same list; customer-cancel-reasons.test.js fails if
 * the page's copy drifts from this one.
 *
 * Not utils/cancel-reasons.js: that is why the STORE cancelled, and it picks
 * which message the customer gets.
 *
 * Saved in orders.cancellation_reason. Never use the word "stock" in a label:
 * utils/stock-health.js reads that column to count books we could not get.
 */

const REASONS = [
  { code: 'mistake',         label: 'I ordered by mistake' },
  { code: 'too_slow',        label: 'I was hoping for a shorter delivery time' },
  { code: 'price',           label: 'Price of the book has now decreased, or it is cheaper elsewhere' },
  { code: 'change_address',  label: 'I want to change the delivery address' },
  { code: 'change_date',     label: 'I want to change the delivery date' },
  { code: 'change_contact',  label: 'I want to change the contact details' },
  { code: 'change_payment',  label: 'I want to change the payment option' },
  { code: 'change_books',    label: 'I want to change the books or the quantity' },
  { code: 'not_needed',      label: 'I do not need it any more' },
  { code: 'reviews',         label: "I'm worried about the ratings or reviews" },
  { code: 'other',           label: 'My reason is not listed here', needsComment: true },
];
const BY_CODE = new Map(REASONS.map((r) => [r.code, r]));
const NOT_GIVEN = 'No reason given';
const MAX_COMMENT = 250;

const flat = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Read { cancel_reason, cancel_comment } of a customer's request.
 * @returns {{ code, label, comment, text }} or { error }
 * A page opened before this list existed sends nothing: that cancel still goes
 * through, recorded as "No reason given".
 */
function readCustomerReason(body) {
  const code = String((body && body.cancel_reason) || '').trim().toLowerCase();
  const comment = flat(body && body.cancel_comment, MAX_COMMENT);
  if (!code) return { code: '', label: NOT_GIVEN, comment, text: comment ? `${NOT_GIVEN}: ${comment}` : NOT_GIVEN };
  const r = BY_CODE.get(code);
  if (!r) return { error: 'Please choose a reason from the list.' };
  if (r.needsComment && comment.length < 3) return { error: 'Please write your reason in the comments box.' };
  return { code, label: r.label, comment, text: comment ? `${r.label}: ${comment}` : r.label };
}

/** The same list for the WhatsApp bot, which fills it in from what the customer wrote. */
const BOT_REASON_PARAMS = {
  reason: { type: 'string', enum: [...REASONS.map((r) => r.code), 'not_said'],
    description: `Why the customer is cancelling. Ask it in the SAME message as the YES question. Pick the closest: ${REASONS.map((r) => `${r.code} = "${r.label}"`).join('; ')}. If they confirm without saying why, use not_said; never ask twice and never guess.` },
  reason_text: { type: 'string', description: "The customer's own words about why, short. Always fill it when reason is other." },
};
function botReasonText(args) {
  const code = String((args && args.reason) || '').toLowerCase();
  const comment = flat(args && args.reason_text, MAX_COMMENT);
  const r = BY_CODE.get(code);
  const label = r ? r.label : NOT_GIVEN;
  return comment ? `${label}: ${comment}` : label;
}

module.exports = { BOT_REASON_PARAMS, botReasonText, REASONS, NOT_GIVEN, MAX_COMMENT, readCustomerReason };

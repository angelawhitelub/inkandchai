/**
 * Keep the other shop's rows out of this one.
 *
 * inkandchai.in and paperbound.in share one database. paperbound's orders carry
 * source = 'paperbound' and PB- order numbers. Some queries here always skipped
 * them, but most jobs written since (auto-ship, unpicked cancel, RTO refund,
 * NDR, ticket cancel...) did not, and would have acted on paperbound customers.
 *
 * worker/index.js passes every outgoing database call through scope(), so every
 * read, update and delete of these tables is limited to this shop, including
 * queries written later. Inserts are untouched.
 *
 * Left alone:
 *  - a query that already filters on `source`;
 *  - a lookup by exact Razorpay payment id, which asks "is this payment already
 *    saved, by either shop?". Hiding a row there would save the payment twice.
 */
const FILTERS = {
  orders: {
    already: /[?&,(](source=|source\.(is|eq|neq|not|in)\.)/,
    add: 'and=(or(source.is.null,source.neq.paperbound))',
  },
  return_requests: {
    already: /order_display_id(=|\.)(not\.)?like\./,
    add: 'and=(or(order_display_id.is.null,order_display_id.not.like.PB-*))',
  },
};
const PAYMENT_LOOKUP = /[?&]razorpay_payment_id=(eq|in)\./;

function scope(href, method = 'GET') {
  const m = /^https:\/\/[^/?#]+\.supabase\.co\/rest\/v1\/([a-z_]+)(\?|$)/.exec(href);
  const rule = m && Object.prototype.hasOwnProperty.call(FILTERS, m[1]) ? FILTERS[m[1]] : null;
  if (!rule || !/^(GET|HEAD|PATCH|DELETE)$/i.test(method)) return href;
  let plain = href;
  try { plain = decodeURIComponent(href); } catch { /* test it as it is */ }
  if (rule.already.test(plain) || PAYMENT_LOOKUP.test(plain)) return href;
  return href + (m[2] ? '&' : '?') + rule.add;
}

module.exports = { scope };

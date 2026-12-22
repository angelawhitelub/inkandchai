/**
 * Netlify Function: cashfree-verify-status   GET ?id=<order id>
 * The customer returning from Cashfree. Asks Cashfree, marks the order, then
 * goes back to checkout: all of it is phonepe-verify-status's own code.
 */
exports.handler = (event, context) => require('./phonepe-verify-status').verify(event, context, 'cashfree');

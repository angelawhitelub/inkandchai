/**
 * Is this order a free/goodwill reshipment rather than a sale?
 *
 * Matters because every courier push decides COD by "is there money still to
 * collect", and a replacement's `amount_paise` is authoritative: 0 means the
 * customer owes nothing. Without this test the pushes fell back to the item
 * subtotal (the price the customer ALREADY paid on the original order) and the
 * courier turned up asking them to pay a second time for our own mistake.
 *
 * A replacement can still be COD on purpose — admin-create-replacement lets the
 * owner set amount_rs for a reship the customer agreed to pay for. That case is
 * `amount_paise > 0` and is unaffected by this helper.
 *
 * Checks four independent markers because rows reach the push from several
 * routes (customer report, admin creation, bulk import) and older rows predate
 * some of the columns.
 */
function isReplacementOrder(order, items) {
  if (!order) return false;
  const source = String(order.source || '').toLowerCase();
  if (source === 'replacement') return true;
  // A split shipment (admin-split-order.js) carries books the customer already
  // paid for on the original order: same money rules as a free reshipment.
  if (source === 'split') return true;
  // A free copy (admin-clone-order.js, payment 'free'): nothing to collect. A
  // COD copy has amount_paise > 0 and is an ordinary COD sale.
  if (source === 'clone' && !(Number(order.amount_paise) > 0)) return true;
  if (String(order.status || '').toLowerCase() === 'replacement_pending') return true;
  if (/^IC-R-/i.test(String(order.razorpay_order_id || ''))) return true;

  let cart = Array.isArray(items) ? items : order.cart_items;
  if (typeof cart === 'string') {
    try { cart = JSON.parse(cart); } catch { cart = []; }
  }
  return Array.isArray(cart) && (cart.some(item => item && item._replacement) || !!(cart[0] && cart[0]._split && cart[0]._split.of));
}

/**
 * Books sent again (replacement, clone, split parcel) with nothing to collect.
 * Such an order has no payment id of its own, so "no payment id = COD" is wrong
 * for it: on 25 Dec 2026 a customer who had paid saw his clone as "COD order"
 * with a Cancel button, and the shipped email would have asked him for the
 * price in cash. Everything that words the payment for a customer asks this.
 */
function isFreeReship(order) {
  return isReplacementOrder(order) && !(Number(order.amount_paise) > 0);
}

module.exports = { isReplacementOrder, isFreeReship };

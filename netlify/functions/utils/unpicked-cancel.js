/**
 * Customer cancel for a paid order the courier has not picked up 7+ days
 * after it was placed (owner's rule, 11 Oct 2026 at 10 days; 7 days since
 * 3 Nov 2026): full refund, sent as soon as the cancel goes through. Used by
 * cancel-unpicked-order.js (My Orders button, from get-my-orders →
 * order.unpicked_cancel) and the WhatsApp bot's cancel_order.
 *
 * Covers what the other customer cancels do not:
 *   - prepaid, booked or not  late cancel (utils/prepaid-late-cancel) refuses
 *                             anything not yet picked up (15 Oct rule)
 *   - partial COD             otherwise only cancellable in its first 30 min;
 *                             here the advance comes back
 *   - unpaid COD              on WhatsApp at any time until the courier has it
 *                             (codNow; owner, 2 Jan 2027)
 * Untouched: cancel-order.js (30-minute prepaid, COD before pickup) and the
 * automatic 10-day cancel of unshipped orders (utils/cancellation-guard).
 *
 * "Not picked up" is never taken from what we stored. The admin's Not Picked
 * Up cancel (admin-not-picked-up-cancel.handleOne) asks the courier live,
 * voids the AWB, and only then cancels through update-order-status, whose
 * refund and double-refund guards every other cancel uses. Whatever it will
 * not do on its own (no courier answer, courier refused) stays a request for
 * the owner instead of moving money.
 */
'use strict';

const { classify } = require('./not-picked-up');
const { isReplacementOrder } = require('./missing-books');
const { isDefinitelyCod } = require('./order-payment-kind');
const { isPayLater } = require('./pay-later-kind');

const UNPICKED_DAYS = 7;
const OPEN = ['paid', 'confirmed', 'processing', 'shipped', 'partial_cod_pending'];

function cartOf(order) {
  let cart = order?.cart_items;
  if (typeof cart === 'string') { try { cart = JSON.parse(cart); } catch { cart = []; } }
  return Array.isArray(cart) ? cart : [];
}

function isPartialCod(order) {
  if (String(order?.status || '').toLowerCase() === 'partial_cod_pending') return true;
  if (Number(order?.advance_paid_paise || 0) > 0) return true;
  if (String(order?.shipment_payment_type || '').toLowerCase() === 'partial_cod') return true;
  return cartOf(order).some((i) => {
    const m = i?._payment || i?.__payment || {};
    return String(m.mode || m.payment_type || '').toLowerCase() === 'partial_cod';
  });
}

/** Cash on Delivery with nothing paid: no advance, no online payment, not Pay Later, not a free copy of a paid order. */
function isUnpaidCod(order) {
  if (!order || isReplacementOrder(order) || require('./replacement-order').isFreeReship(order)) return false;
  return !String(order.razorpay_payment_id || '').trim() && isDefinitelyCod(order) && !isPartialCod(order) && !isPayLater(order);
}

/**
 * Can the customer cancel this order under the unpicked rule (UNPICKED_DAYS)? Pure: no I/O.
 * @returns {{eligible:true, refundPaise:number, partialCod:boolean, hasAwb:boolean}
 *          | {eligible:false, reason:string}}
 */
function quoteUnpickedCancel(order, now = Date.now(), { untilShipped = false, pickupPending = false, stockNotice = false, anyPayment = false, codNow = false } = {}) {
  const no = (reason) => ({ eligible: false, reason });
  if (!order) return no('not_found');
  if (isReplacementOrder(order) || require('./replacement-order').isFreeReship(order) || /^IC-R-/i.test(String(order.razorpay_order_id || ''))) return no('replacement');
  if (require('./order-split').splitChildren(order).length) return no('split');
  // Booked by hand with an international courier that sends us no scans, so
  // "not picked up" means nothing here (utils/international).
  if (require('./international').isInternational(order)) return no('international');
  const amount = Number(order.amount_paise) || 0;
  // Owner, 12 Nov 2026: booked but not picked up yet = the customer may cancel
  // on WhatsApp, COD included (nothing to refund), without the 7-day wait.
  // The courier is still asked live before anything moves (handleOne).
  const pickupWait = pickupPending && !!String(order.tracking_id || '').trim();
  // Owner, 2 Jan 2027: "cod orders shall be cancelled if customer says on
  // whatsapp (provided order is not in transit)". Nothing was paid, so there is
  // nothing to wait for: booked or not, from the first day.
  const cod = codNow && isUnpaidCod(order);
  // Owner, 25 Nov 2026: a customer we told "your book is out of stock, cancel
  // any time from My Orders" (utils/stock-notice) may cancel at once -- no
  // 7-day wait, and a booked COD order too (nothing to refund).
  const noticeCod = stockNotice && !!String(order.tracking_id || '').trim();
  const paid = !!String(order.razorpay_payment_id || '').trim() && amount > 0;
  // Owner, 28 Nov 2026 (WhatsApp bot): 7 days not picked up = cancellable
  // whatever the payment; COD simply has nothing to refund.
  if (!paid && !pickupWait && !noticeCod && !anyPayment && !cod) return no('nothing_paid');
  if (order.wrong_cod_paise) return no('wrong_cod');
  if (order.late_cancel_at || order.cancellation_requested_at) return no('already_requested');
  // Some books already refunded: the rest is settled by a person (utils/prior-refund).
  if (paid && require('./prior-refund').hasPriorRefund(order)) return no('prior_refund');
  const status = String(order.status || '').toLowerCase();
  if (!OPEN.includes(status) && !((anyPayment || cod) && status === 'cod_pending')) return no('closed');

  const created = Date.parse(order.created_at || '');
  const hasAwbNow = !!String(order.tracking_id || '').trim();
  // The owner's "cancel until shipped" switch (utils/cancel-window): while it
  // is on, an order with no AWB yet need not wait the 7 days.
  const early = untilShipped && !hasAwbNow && status !== 'shipped';
  if (!Number.isFinite(created) || (!early && !pickupWait && !stockNotice && !cod && now - created < UNPICKED_DAYS * 86400e3)) return no('too_soon');

  // Moved, delivered, RTO or terminal by what we know: classify() is the Not
  // Picked Up tab's own rule. The courier is asked again before anything moves.
  if (!classify(order, now, 0)) return no('moved');

  const partialCod = isPartialCod(order);
  const hasAwb = !!String(order.tracking_id || '').trim();
  const q = { eligible: true, refundPaise: paid ? amount : 0, partialCod, hasAwb };
  if (early && now - created < UNPICKED_DAYS * 86400e3) q.early = true;
  if (pickupWait) q.pickupPending = true;
  if (stockNotice) q.stockNotice = true;
  if (cod) q.cod = true;
  return q;
}

/** When the order becomes cancellable under this rule (ms), for a "from <date>" answer. */
function unpickedCancelFrom(order) {
  const created = Date.parse(order?.created_at || '');
  return Number.isFinite(created) ? created + UNPICKED_DAYS * 86400e3 : null;
}

module.exports = { quoteUnpickedCancel, unpickedCancelFrom, isPartialCod, isUnpaidCod, UNPICKED_DAYS };

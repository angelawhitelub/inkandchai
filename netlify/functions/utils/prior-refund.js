/**
 * Part refunds on orders that still have to ship (owner, 28 Nov 2026).
 *
 * The admin can refund some books of a multi-book order (out of stock, say)
 * from Orders or Not Picked Up, and the rest still ship. Such a partial no
 * longer flips the order to 'partially_refunded' (which took it out of Not
 * Picked Up, labels and the warehouse app): the shipping status stays and the
 * refund is recorded in refund_id / refund_state / refund_items.
 *
 * A refunded book is not sent: booksToShip is the list for couriers, labels,
 * picking and the shipped email. The gateway's own callback must keep the
 * status too (phonepe-webhook refundDecision), or the order never gets booked
 * (IC-CW-20261224-NPV6S, 24 Dec 2026).
 *
 * Because the status no longer says "refunded", every automatic full refund
 * (cancel, unpicked cancel, late cancel) checks hasPriorRefund first and
 * leaves the rest to a person, so the same money is never sent twice.
 */
'use strict';

// Still on its way to the customer: a part refund keeps this status.
const SHIPPING_OPEN = ['paid', 'confirmed', 'processing', 'shipped', 'partial_cod_pending', 'in_transit', 'out_for_delivery'];

function keepStatusOnPartial(order) {
  return SHIPPING_OPEN.includes(String(order?.status || '').toLowerCase());
}

/** A refund was already sent (or is on its way) on this order's payment. */
function hasPriorRefund(order) {
  if (!order || !String(order.refund_id || '').trim()) return false;
  return String(order.refund_state || '').toUpperCase() !== 'FAILED';
}

/** ₹ already refunded, from the ticked books (0 when it was typed by hand). */
function priorRefundRs(order) {
  const items = Array.isArray(order?.refund_items) ? order.refund_items : [];
  return Math.round(items.reduce((s, i) => s + (Number(i?.amount) || 0), 0) * 100) / 100;
}

const linesOf = (v) => {
  if (Array.isArray(v)) return v;
  try { const p = JSON.parse(v || '[]'); return Array.isArray(p) ? p : []; } catch { return []; }
};
const copies = (i) => Math.max(1, Number(i?.qty || i?.quantity) || 1);
// The refund window drops < > " from a title and the record keeps 120 characters.
const titleKey = (t) => String(t || '').replace(/[<>"]/g, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120).trim();

/** cart_items without the copies in `refunded`. Money notes (_payment …) stay on the first line. */
function withoutRefunded(cart, refunded) {
  const gone = new Map();
  for (const r of refunded || []) {
    const k = titleKey(r?.title);
    if (k) gone.set(k, (gone.get(k) || 0) + copies(r));
  }
  const left = [];
  for (const line of cart) {
    const k = titleKey(line?.title || line?.name);
    const take = Math.min(copies(line), gone.get(k) || 0);
    if (take) gone.set(k, gone.get(k) - take);
    if (copies(line) > take) left.push(take ? { ...line, qty: copies(line) - take } : line);
  }
  if (left.length && left[0] !== cart[0]) {
    const notes = Object.fromEntries(Object.entries(cart[0] || {}).filter(([k]) => k.startsWith('_')));
    left[0] = { ...notes, ...left[0] };
  }
  return left;
}

/**
 * The books that still go in the parcel: a book whose money went back is not
 * packed or printed on the label. Everything refunded -> the full list, because
 * such an order no longer ships (closedByRefund) and a label is never blank.
 */
function booksToShip(order) {
  const cart = linesOf(order?.cart_items);
  if (!hasPriorRefund(order) || !Array.isArray(order.refund_items)) return cart;
  const left = withoutRefunded(cart, order.refund_items);
  return left.length ? left : cart;
}

/**
 * Does this order end with these refund lines (all of them, the new ones too)?
 * 'refunded' = all the money is back, 'partially_refunded' = every book was
 * refunded (delivery kept), '' = there is still something to send.
 */
function closedByRefund(order, refunded) {
  const lines = refunded || [];
  const back = lines.reduce((s, i) => s + (Number(i?.amount) || 0), 0);
  // Ticked books are stored in whole rupees, so allow half a rupee each.
  if (lines.length && back >= (Number(order?.amount_paise) || 0) / 100 - 0.5 * lines.length) return 'refunded';
  const cart = linesOf(order?.cart_items);
  return cart.length && !withoutRefunded(cart, lines).length ? 'partially_refunded' : '';
}

/** The refund record after one more part refund; `ref` lets a failed one be taken out again. */
function refundLines(order, ticked, amountPaise, ref) {
  const prev = (hasPriorRefund(order) && Array.isArray(order.refund_items) ? order.refund_items : [])
    .map((i) => (i?.ref ? i : { ...i, ref: order.refund_id }));
  const tickedRs = ticked.reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const typed = Math.round((amountPaise / 100 - tickedRs) * 100) / 100;
  // Books ticked but a smaller amount typed (a discounted order): record the
  // money that really went back, shared over those books.
  const share = typed < -0.5 * ticked.length ? amountPaise / 100 / tickedRs : 1;
  const books = share < 1 ? ticked.map((i) => ({ ...i, amount: Math.round((Number(i.amount) || 0) * share * 100) / 100 })) : ticked;
  const add = [...books, ...(typed >= 0.01 ? [{ title: 'Part refund', qty: 1, amount: typed }] : [])];
  return [...prev, ...add.map((i) => (ref ? { ...i, ref } : i))];
}

/** More than is left on the payment? Says so in words, or '' when it is fine. */
function overRefund(order, amountPaise) {
  const prior = hasPriorRefund(order) ? priorRefundRs(order) : 0;
  if (!prior) return '';
  const left = Math.max(0, Math.round(((Number(order.amount_paise) || 0) / 100 - prior) * 100) / 100);
  if (amountPaise / 100 <= left + 0.5 * order.refund_items.length) return '';
  return `₹${prior} of this order was already refunded, so at most ₹${left} is left. Choose Partial and enter that amount.`;
}

/**
 * A part refund failed on an order still to ship: the order carries on, and the
 * retry job never sees it (that job would send the whole order amount). An
 * earlier refund on the order keeps its record.
 */
function failedPartRefund(order, ref, message) {
  const lines = (Array.isArray(order.refund_items) ? order.refund_items : []).filter((i) => !ref || i?.ref !== ref);
  const note = {
    refund_last_error: String(message || 'The gateway refused the refund').slice(0, 300),
    refund_updated_at: new Date().toISOString(),
  };
  // The row still names the earlier refund: nothing of it to change.
  if (hasPriorRefund(order) && order.refund_id !== ref) return note;
  const was = lines.map((i) => i?.ref).filter(Boolean).pop();
  if (was) return { ...note, refund_id: was, refund_state: 'COMPLETED', refund_items: lines };
  return { ...note, refund_id: ref || null, refund_state: 'FAILED', refund_items: null };
}

/** Money went back for part of an order that shipped, or still will. */
function isPartRefunded(order) {
  const status = String(order?.status || '').toLowerCase();
  if (status === 'partially_refunded') return true;
  if (!hasPriorRefund(order) || !['COMPLETED', 'PROCESSED'].includes(String(order.refund_state || '').toUpperCase())) return false;
  const back = priorRefundRs(order);
  return (keepStatusOnPartial(order) || status === 'delivered')
    && back > 0 && back < (Number(order.amount_paise) || 0) / 100;
}

module.exports = {
  SHIPPING_OPEN, keepStatusOnPartial, hasPriorRefund, priorRefundRs,
  booksToShip, closedByRefund, refundLines, overRefund, failedPartRefund, isPartRefunded,
};

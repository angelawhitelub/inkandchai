/**
 * Ticket asks to cancel an unshipped Cash on Delivery order → cancel it and
 * close the ticket (owner, 8 Dec 2026: "in such cases tickets shall be auto
 * closed with order getting cancelled", on TKT-NR2AGA: "By mistake the order
 * got placed. Please cancel the order", COD, not shipped).
 *
 * Runs from support-ticket-ai-scheduled under the owner's auto-close switch
 * (KV ticket-ai/settings close). ALL must hold, or a person handles it:
 *   - the AI read the customer's message as a cancel request, the customer's
 *     own words say "cancel" and say nothing about an address / pincode
 *     (the topic is "Change address or cancel order");
 *   - the ticket's email or phone is the order's (order tickets are only
 *     created when the contact matches, this re-checks it);
 *   - plain cash on delivery: nothing captured (no payment id, no 10% advance,
 *     not partial COD), so there is no refund to get wrong;
 *   - not shipped in any sense: status cod_pending / confirmed /
 *     cod_awaiting_confirmation, no AWB, no courier movement, not split, not a
 *     replacement.
 * The same thing the customer could do themselves from My Orders
 * (cancel-order COD branch, no-AWB case): atomic status change, NimbusPost
 * order cancelled for good, the usual "cancelled as requested" email/WhatsApp.
 * Prepaid and partial COD stay with a person (refunds need the owner).
 */
'use strict';

const CANCEL_STATUSES = ['cod_pending', 'confirmed', 'cod_awaiting_confirmation'];
const ADDRESS_TALK = /address|pin\s?code|\bpin\b|location|landmark|house\s*no|flat\s*no/i;
const CANCEL_TALK = /cancel/i;
const ELIGIBLE_TOPICS = new Set(['change_cancel', 'general', 'other', 'not_received']);

const last10 = (s) => String(s || '').replace(/\D/g, '').slice(-10);

/** The customer's own words on the ticket (opening message + replies). */
function customerText(ticket, events) {
  const parts = [ticket && ticket.message];
  for (const e of events || []) {
    if (e && e.actor === 'customer' && (e.kind === 'message' || e.kind === 'created') && e.body) parts.push(e.body);
  }
  return parts.filter(Boolean).join('\n');
}

function moneyCaptured(o) {
  if (o.razorpay_payment_id) return true;
  if (Number(o.advance_paid_paise || 0) > 0) return true;
  if (String(o.shipment_payment_type || '').toLowerCase() === 'partial_cod') return true;
  const items = Array.isArray(o.cart_items) ? o.cart_items : [];
  return items.some((i) => {
    const m = (i && (i._payment || i.__payment)) || {};
    return String(m.mode || m.payment_type || '').toLowerCase() === 'partial_cod';
  });
}

/** Pure. { ok } or { ok:false, why } */
function eligible({ ticket, order, intent, text }) {
  if (intent !== 'cancel_request') return { ok: false, why: 'not a cancel request' };
  if (!ticket || !ELIGIBLE_TOPICS.has(ticket.category)) return { ok: false, why: 'topic needs a person' };
  if (!CANCEL_TALK.test(text || '')) return { ok: false, why: 'the customer did not write "cancel"' };
  if (ADDRESS_TALK.test(text || '')) return { ok: false, why: 'the customer also mentions the address' };
  if (!order) return { ok: false, why: 'no order' };
  const id = String(order.razorpay_order_id || '');
  if (/^IC-R-/i.test(id)) return { ok: false, why: 'replacement order' };
  if (require('./replacement-order').isFreeReship(order)) return { ok: false, why: 'books sent again for free, not a COD order: needs a person' };
  const sameEmail = ticket.customer_email && order.customer_email
    && String(ticket.customer_email).trim().toLowerCase() === String(order.customer_email).trim().toLowerCase();
  const samePhone = last10(ticket.customer_phone).length === 10 && last10(ticket.customer_phone) === last10(order.customer_phone);
  if (!sameEmail && !samePhone) return { ok: false, why: 'ticket contact is not the order\'s' };
  if (!CANCEL_STATUSES.includes(String(order.status || '').toLowerCase())) return { ok: false, why: `order is ${order.status}` };
  if (moneyCaptured(order)) return { ok: false, why: 'money was paid (prepaid / partial COD): needs a person' };
  if (order.tracking_id) return { ok: false, why: 'an AWB is already booked' };
  if (order.shipment_moved_at || order.delivered_at) return { ok: false, why: 'the courier has it' };
  try {
    if (require('./order-split').splitCancelBlock(order)) return { ok: false, why: 'split order' };
  } catch (e) { /* no split helper: not split */ }
  return { ok: true };
}

/**
 * Cancel it. deps: { db, cancelNimbusOrder?, notifyOrderCancelled?, now? }.
 * Returns { ok, np } or { ok:false, why }.
 */
async function cancelCod(deps, order) {
  const db = deps.db;
  const now = deps.now ? deps.now() : Date.now();
  const upd = await db.from('orders').update({ status: 'cancelled' })
    .eq('id', order.id).in('status', CANCEL_STATUSES).is('tracking_id', null).is('shipment_moved_at', null)
    .select('id').maybeSingle();
  if (upd.error) return { ok: false, why: upd.error.message };
  if (!upd.data) return { ok: false, why: 'the order changed meanwhile (booked or status moved)' };
  await db.from('orders')
    .update({ cancelled_at: new Date(now).toISOString(), cancellation_source: 'customer', cancellation_reason: 'Asked to cancel in a support ticket' })
    .eq('id', order.id).is('cancelled_at', null)
    .then((r) => { if (r && r.error) console.warn('[ticket-cod-cancel] cancel time not saved:', r.error.message); }, () => {});

  const displayId = order.razorpay_order_id || order.id;
  let np;
  try {
    np = await (deps.cancelNimbusOrder || require('./nimbuspost-cancel').cancelNimbusOrder)(displayId);
  } catch (e) { np = { ok: false, error: e.message }; }
  try {
    await (deps.notifyOrderCancelled || require('./order-cancelled-notification').notifyOrderCancelled)({ ...order, status: 'cancelled' }, {
      kind: 'customer',
      reason: 'Your order has been cancelled as requested.'
        + (np && !np.ok ? ` (⚠️ NimbusPost auto-cancel failed: ${np.error} — please cancel order ${displayId} in the NimbusPost panel manually so it isn't shipped.)` : ''),
    });
  } catch (e) { console.warn('[ticket-cod-cancel] notify:', e.message); }
  return { ok: true, np: np && np.ok ? 'cancelled' : `failed: ${(np && np.error) || 'unknown'}` };
}

function closeText(order) {
  const id = order.razorpay_order_id || order.id;
  return `Your order ${id} has been cancelled as you asked. As it was cash on delivery, nothing was charged, so there is nothing to pay or refund. If you would still like the books later, you are welcome to place a new order.`;
}

module.exports = { eligible, cancelCod, customerText, closeText, CANCEL_STATUSES };

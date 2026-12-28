/**
 * Netlify Function: razorpay-refund
 * POST /.netlify/functions/razorpay-refund
 *
 * Admin endpoint — issues a refund (full or partial) against a captured RAZORPAY
 * payment (id starts with "pay_"). Mirrors phonepe-refund.js so the admin refund
 * modal can call either endpoint with the same request/response contract.
 *
 * Body: { order_id: "IC-…", amount_rupees? , amount_paise? }
 *   - no amount        → full refund
 *   - amount_rupees/paise → partial refund (Razorpay allows multiple partials)
 *
 * Money-safety: a Razorpay refund is committed the moment the API returns 2xx
 * (unlike PhonePe, it does not silently fail later on a merchant-balance policy).
 * So on success we mark the order refunded/partially_refunded and notify the
 * customer — matching the existing cancel-order.js Razorpay behaviour. A response
 * that comes back status='failed' is treated as a failure (no status change,
 * no notification).
 */

const { createClient } = require('@supabase/supabase-js');
const refundLog = require('./utils/refund-log');
const { issueRazorpayRefund } = require('./utils/razorpay-refund');
const { sendRefundInitiated, cleanRefundItems, rupees } = require('./utils/refund-notifications');
const { requireAdmin } = require('./utils/admin-auth');
const { keepStatusOnPartial, hasPriorRefund, closedByRefund, refundLines, overRefund, failedPartRefund } = require('./utils/prior-refund');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
  'Content-Type': 'application/json',
};

// Same eligibility set as phonepe-refund.js.
const REFUNDABLE = ['paid', 'confirmed', 'shipped', 'out_for_delivery',
  'delivered', 'refund_pending', 'refund_failed', 'partially_refunded',
  'cancelled', 'rto', 'undelivered', 'lost'];

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  const _adminBlock = requireAdmin(event, CORS);
  if (_adminBlock) return _adminBlock;

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const displayId = String(body.order_id || '').trim();
  if (!displayId) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Provide order_id' }) };

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    const { data: order } = await supabase
      .from('orders').select('*').eq('razorpay_order_id', displayId).maybeSingle();

    if (!order) return { statusCode: 404, headers: CORS, body: JSON.stringify({ error: `Order not found: ${displayId}` }) };
    if (order.status === 'refunded') {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Order is already fully refunded.' }) };
    }
    // The automatic RTO refund (rto-auto-refund-scheduled) claims an order before
    // calling this endpoint. A Refund click landing in that window would pay it
    // twice -- Razorpay accepts several partials -- so only the job may proceed.
    if (order.refund_state === 'AUTO_CLAIMED' && body.auto_rto !== true) {
      return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: 'The automatic RTO refund is issuing this refund right now. Rescan in a minute.' }) };
    }
    if (!REFUNDABLE.includes(order.status)) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Order status is '${order.status}' — not eligible for refund.` }) };
    }

    const paymentId = order.razorpay_payment_id || '';
    if (!paymentId.startsWith('pay_')) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'This order is not a Razorpay payment — use the PhonePe refund tool instead.' }) };
    }

    const orderAmount = order.amount_paise;
    if (!orderAmount || orderAmount <= 0) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Order has no captured amount to refund.' }) };
    }

    // Resolve refund amount (default = full).
    // Default to what the order is actually owed: a customer who cancelled after
    // dispatch gets the total minus shipping (utils/prepaid-late-cancel.js).
    const owedPaise = Number(order.refund_amount_paise) || 0;
    let amountPaise = owedPaise > 0 && owedPaise < orderAmount ? owedPaise : orderAmount;
    if (body.amount_paise != null) amountPaise = Math.round(Number(body.amount_paise));
    else if (body.amount_rupees != null) amountPaise = Math.round(Number(body.amount_rupees) * 100);
    if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid refund amount.' }) };
    }
    if (amountPaise > orderAmount) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Refund ₹${amountPaise / 100} exceeds order amount ₹${orderAmount / 100}.` }) };
    }
    const tooMuch = overRefund(order, amountPaise);
    if (tooMuch) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: tooMuch }) };
    const isFullRefund = amountPaise >= orderAmount;
    // Which books the admin ticked; only meaningful on a partial.
    const refundItems = isFullRefund ? [] : cleanRefundItems(body.refund_items);
    refundLog.tag({ how: refundLog.paidBack({ full: isFullRefund, items: refundItems, amountPaise, totalPaise: orderAmount, rto: body.auto_rto === true || String(order.status || '').toLowerCase().startsWith('rto') }) });

    const stillShips = !isFullRefund && keepStatusOnPartial(order);
    // Refused: an order still to ship carries on (utils/prior-refund).
    const failure = (ref, message) => ({
      ...(stillShips ? failedPartRefund(order, ref, message) : {
        status: 'refund_failed',
        ...(ref ? { refund_id: ref, refund_state: 'FAILED' } : {}),
        refund_last_error: String(message).slice(0, 300),
        refund_updated_at: new Date().toISOString(),
      }),
      refund_attempts: (Number(order.refund_attempts) || 0) + 1,
    });

    // Create the refund. issueRazorpayRefund throws on any non-2xx (e.g. amount
    // exceeds the remaining refundable balance — Razorpay validates that for us,
    // so we never over-refund even across multiple partials).
    let refund;
    try {
      refund = await issueRazorpayRefund(paymentId, isFullRefund ? 0 : amountPaise, {
        notes: { reason: 'Admin-issued refund', order_id: displayId },
        supabase,
      });
    } catch (err) {
      // A non-refundable payment (an eBook) is not a failed refund — nothing was
      // attempted and nothing is worth retrying, so leave the order's status alone.
      if (err.nonRefundable) throw err;
      // Record the failure so it's visible; do NOT mark the order refunded.
      await supabase.from('orders').update(failure(null, err.message)).eq('id', order.id).then(() => {}, () => {});
      throw err;
    }

    const rzpStatus = String(refund.status || '').toLowerCase(); // created | pending | processed | failed
    if (rzpStatus === 'failed') {
      await supabase.from('orders').update(failure(refund.id || null, 'Razorpay returned status=failed')).eq('id', order.id).then(() => {}, () => {});
      throw new Error('Razorpay rejected the refund (status=failed). Try again from the Razorpay dashboard.');
    }

    // 2xx + not-failed ⇒ committed. Mark refunded / partially_refunded.
    // A part refund on an order still to ship keeps its status, so the rest of
    // its books stay in Not Picked Up / labels (utils/prior-refund). Unless
    // nothing is left to send.
    const allLines = isFullRefund ? [] : refundLines(order, refundItems, amountPaise, refund.id || '');
    const closes = stillShips ? closedByRefund(order, allLines) : '';
    const keepOpen = stillShips && !closes;
    const nextStatus = isFullRefund ? 'refunded' : keepOpen ? order.status : (closes || 'partially_refunded');
    // The bank rail reference. Razorpay usually has none at creation time (the
    // refund is still 'pending' on the rail) and fills acquirer_data in later —
    // so this is best-effort here, and rfnd_… remains the reference until a
    // reconcile picks the UTR up.
    const rzpUtr = refund?.acquirer_data?.utr || refund?.acquirer_data?.rrn
                || refund?.acquirer_data?.arn || null;
    const refundUpdate = {
      ...(keepOpen ? {} : { status: nextStatus }),
      refund_id: refund.id || null,
      refund_state: (refund.status || 'processed').toUpperCase(),
      refund_updated_at: new Date().toISOString(),
    };
    if (rzpUtr) refundUpdate.refund_utr = String(rzpUtr);
    if (refundItems.length) refundUpdate.refund_items = refundItems;
    // Order still shipping, or refunded once before: keep a running list (with a
    // line for a typed amount), so the admin and the cancel paths know how much
    // went back.
    const again = !isFullRefund && hasPriorRefund(order);
    if (stillShips || again) refundUpdate.refund_items = allLines;
    {
      const { error } = await supabase.from('orders').update(refundUpdate).eq('id', order.id);
      // sql/refund_partial_notifications.sql may not have been run yet — the
      // refund itself is already committed at Razorpay, so never let a missing
      // column lose the status write.
      if (error && /refund_items|refund_utr/i.test(error.message || '')) {
        const { refund_items, refund_utr, ...withoutOptional } = refundUpdate;
        await supabase.from('orders').update(withoutOptional).eq('id', order.id);
        console.warn('[razorpay-refund] optional refund column missing — run sql/refund_partial_notifications.sql and sql/orders_refund_utr.sql');
      }
    }

    // Notify the customer (+ owner) that the refund was issued. Razorpay callers
    // omit `state` — the refund is committed on creation, so this is the correct
    // "refund issued" moment (see utils/refund-notifications). Dedup-guarded by
    // refund_notified_at so a later re-run never double-notifies.
    // refundRef is Razorpay's own rfnd_… — the reference the customer quotes to
    // their bank. It was already being written to the row but never handed to
    // the notifier, so `order` (read before the refund existed) had no way to
    // supply it and every Razorpay refund message went out without a reference.
    await sendRefundInitiated(again ? { ...order, refund_notified_at: null } : order, amountPaise, {
      supabase, items: refundItems, refundRef: rzpUtr || refund.id || null,
    }).catch(e => console.error('refund-initiated notify:', e.message));

    const amtLabel = `₹${rupees(amountPaise)}`;
    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify({
        success: true,
        refund_id: refund.id || null,
        // Report COMPLETED so the shared admin modal marks the row refunded; the
        // money is committed at Razorpay even while the bank settlement is pending.
        state: 'COMPLETED',
        razorpay_status: rzpStatus || 'processed',
        amount: amtLabel,
        is_full: isFullRefund,
        message: `${isFullRefund ? 'Full refund' : 'Partial refund'} of ${amtLabel} issued via Razorpay. The customer has been notified; it settles in 5–7 business days.`,
      }),
    };
  } catch (err) {
    console.error('razorpay-refund error:', err.message);
    return {
      statusCode: err.nonRefundable ? 400 : 500,
      headers: CORS,
      body: JSON.stringify({ error: err.message }),
    };
  }
};

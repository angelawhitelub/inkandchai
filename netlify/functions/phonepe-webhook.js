/**
 * Netlify Function: phonepe-webhook
 * POST /.netlify/functions/phonepe-webhook
 *
 * Receives payment-status callbacks from PhonePe Business and updates
 * the matching order in Supabase. Sends customer + owner confirmation
 * emails on successful payment.
 *
 * AUTH: PhonePe sends an "Authorization: Basic base64(user:pass)" header
 * matching whatever you typed in the dashboard. We require both
 * PHONEPE_WEBHOOK_USER and PHONEPE_WEBHOOK_PASS to be set in Netlify
 * env vars and reject mismatches with 401 — that prevents random
 * actors from posting fake payment events to this endpoint.
 *
 * EVENTS HANDLED:
 *   - checkout.order.completed  → mark order paid + email customer
 *   - checkout.order.failed     → mark order cancelled (no email)
 *   - pg.refund.completed       → mark order refunded
 *
 * PhonePe expects a 200 within 5 seconds; we do the DB write + email
 * synchronously but never throw — bad payloads return 200 with an
 * "ignored" reason so PhonePe doesn't keep retrying.
 */

const { shortCodeHtml } = require('./utils/order-ref');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { sendOrderConfirmed, coverAndTitleHtml } = require('./utils/order-cover');

const { sendEmail } = require('./utils/email');
const { claimPaidNotify } = require('./utils/paid-notify-once');
const { generateCardForOrder } = require('./utils/scratch-cards');
const { notifyOrderCancelled } = require('./utils/order-cancelled-notification');
const { sendRefundInitiated } = require('./utils/refund-notifications');
const { settleReturnRefundEvent } = require('./utils/return-auto-refund');
const { pushToNimbusOnce } = require('./utils/nimbus-push-once');
const { PAYMENT_FAILED_REASON, notifyPaymentFailed } = require('./utils/payment-failed');
const { keepStatusOnPartial, closedByRefund, failedPartRefund } = require('./utils/prior-refund');
const { isLinkPayment, baseOrderId, settleByPage } = require('./utils/phonepe-link');
const { gatewayLabel } = require('./utils/cashfree');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

function valueAt(payload, names) {
  for (const name of names) {
    const value = payload?.[name];
    if (value !== null && value !== undefined && String(value).trim()) return String(value).trim();
  }
  return '';
}

function refundMerchantIdFromPayload(payload) {
  return valueAt(payload, [
    'merchantRefundId', 'merchant_refund_id', 'merchantOrderId',
    'merchant_order_id', 'refundMerchantId', 'refund_merchant_id',
  ]);
}

function orderIdFromRefundMerchantId(refundId) {
  // IDs created by phonepe-refund / the retry worker are:
  // REFUND-<original Ink & Chai order id>-<13 digit Date.now()>
  const match = String(refundId || '').match(/^REFUND-(.+)-(\d{13})$/);
  return match ? match[1] : '';
}

function originalOrderIdFromRefundPayload(payload) {
  const explicit = valueAt(payload, [
    'originalMerchantOrderId', 'original_merchant_order_id',
    'originalOrderId', 'original_order_id', 'merchantOriginalOrderId',
  ]);
  return explicit || orderIdFromRefundMerchantId(refundMerchantIdFromPayload(payload));
}

function refundDecision(existing, state, amount) {
  const normalized = String(state || '').toUpperCase();
  const completed = ['COMPLETED', 'SUCCESS', 'CONFIRMED'].includes(normalized);
  const failed = ['FAILED', 'DECLINED'].includes(normalized);
  if (failed && (existing?.refund_state === 'COMPLETED' ||
      ['refunded', 'partially_refunded'].includes(existing?.status))) {
    return { ignore: 'stale-refund-failure' };
  }
  const refundAmount = Number(amount) || 0;
  const orderAmount = Number(existing?.amount_paise) || 0;
  const part = refundAmount > 0 && orderAmount > 0 && refundAmount < orderAmount;
  // Some books of an order still to ship: it stays paid / shipped, whatever the
  // refund does, so the rest is booked and sent (utils/prior-refund).
  if (part && keepStatusOnPartial(existing)) {
    return { status: existing.status, keep: true, refundState: completed ? 'COMPLETED' : failed ? 'FAILED' : 'PENDING' };
  }
  if (completed) {
    return {
      status: !part || closedByRefund(existing, existing?.refund_items) === 'refunded' ? 'refunded' : 'partially_refunded',
      refundState: 'COMPLETED',
    };
  }
  if (failed) return { status: 'refund_failed', refundState: 'FAILED' };
  return { status: 'refund_pending', refundState: 'PENDING' };
}

// ── Email via Resend (same fallback pattern as other functions) ────────────

// ── Verify Basic auth header matches our secrets (constant-time) ───────────
// Constant-time string compare (equal-length only; length itself isn't secret).
function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

/**
 * Verify a PhonePe webhook callback.
 *
 * PhonePe registers webhooks with auth Type "SHA" (visible in the dashboard's
 * webhook list) and sends:
 *     Authorization: <hex sha256("username:password")>
 * — NOT HTTP Basic. We previously only accepted `Basic base64(user:pass)`, so
 * EVERY callback was rejected with 401 (118 of them in one day). That silently
 * killed real-time payment AND refund updates: a refund PhonePe had already
 * COMPLETED kept showing "refund pending" until a scheduled reconcile ran.
 *
 * We accept the SHA-256 forms (bare hex, or prefixed) and still accept Basic, so
 * this works regardless of which auth type the webhook is configured with.
 */
function verifyAuth(event) {
  const u = process.env.PHONEPE_WEBHOOK_USER;
  const p = process.env.PHONEPE_WEBHOOK_PASS;
  if (!u || !p) {
    console.error('PHONEPE_WEBHOOK_USER / PHONEPE_WEBHOOK_PASS not set in Netlify env');
    return false;
  }
  const got = String(event.headers['authorization'] || event.headers['Authorization'] || '').trim();
  if (!got) return false;

  const creds = `${u}:${p}`;
  const sha = crypto.createHash('sha256').update(creds).digest('hex');
  // Hex is case-insensitive — normalise before comparing the SHA variants.
  const gotLower = got.toLowerCase();
  if (safeEq(gotLower, sha)) return true;
  if (safeEq(gotLower, `sha256 ${sha}`)) return true;
  if (safeEq(gotLower, `sha256=${sha}`)) return true;

  // Legacy / alternate config: HTTP Basic.
  return safeEq(got, 'Basic ' + Buffer.from(creds).toString('base64'));
}

// ── Admin/owner notification (shows order + customer info, not addressed to customer) ──
function ownerNotifHtml(order) {
  const items = Array.isArray(order.cart_items) ? order.cart_items : [];
  const meta = items[0]?._payment || {};
  const isPartial = meta.mode === 'partial_cod' || order.status === 'partial_cod_pending';
  const paid = order.amount_paise ? (order.amount_paise / 100) : 0;
  const balance = isPartial ? Math.max(0, Number(meta.balance) || 0) : 0;
  const rows = items.map(i => `
    <tr>
      <td style="padding:6px 10px;border-bottom:1px solid #2a2a2a;">${i.title}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #2a2a2a;text-align:center;">${i.qty}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #2a2a2a;text-align:right;color:#c9a84c;">₹${(i.price*i.qty).toLocaleString('en-IN')}</td>
    </tr>`).join('');
  return `
    <div style="background:#0d0b08;color:#f0e8d8;font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:32px;">
      <h1 style="color:#c9a84c;font-size:22px;font-weight:400;">Ink &amp; Chai — ${isPartial ? `💰 New Partial COD (${gatewayLabel(order)})` : `💳 New ${gatewayLabel(order)} Payment`}</h1>
      <p style="color:#a09080;font-size:12px;margin-bottom:20px;">Order ID: <strong style="color:#c9a84c;">${order.razorpay_order_id || order.id}</strong></p>
      <table style="font-size:14px;line-height:2;color:#f0e8d8;margin-bottom:18px;">
        <tr><td style="color:#a09080;padding-right:18px;">Name</td><td>${order.customer_name || '—'}</td></tr>
        <tr><td style="color:#a09080;padding-right:18px;">Phone</td><td>${order.customer_phone || '—'}</td></tr>
        <tr><td style="color:#a09080;padding-right:18px;">Email</td><td>${order.customer_email || '—'}</td></tr>
        <tr><td style="color:#a09080;padding-right:18px;">Address</td><td>${order.customer_address || '—'}</td></tr>
      </table>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <thead><tr style="background:#1c1916;">
          <th style="padding:8px 10px;text-align:left;color:#c9a84c;font-weight:500;">Book</th>
          <th style="padding:8px 10px;text-align:center;color:#c9a84c;font-weight:500;">Qty</th>
          <th style="padding:8px 10px;text-align:right;color:#c9a84c;font-weight:500;">Amount</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${isPartial
        ? `<p style="margin-top:16px;background:#1c1916;padding:12px 14px;color:#c9a84c;font-size:13px;">Paid now: ₹${paid.toLocaleString('en-IN')} · Collect on delivery: ₹${balance.toLocaleString('en-IN')}</p>`
        : `<p style="margin-top:16px;color:#6dbf6d;font-size:13px;">✅ Full payment received — ₹${paid.toLocaleString('en-IN')}. Ready to ship!</p>`}
    </div>`;
}

function paidEmailHtml(order) {
  const items = Array.isArray(order.cart_items) ? order.cart_items : [];
  const meta = items[0]?._payment || {};
  const isPartial = meta.mode === 'partial_cod' || order.status === 'partial_cod_pending';
  const total = order.amount_paise ? (order.amount_paise / 100) : 0;
  const balance = isPartial ? Math.max(0, Number(meta.balance) || 0) : 0;
  const rows = items.map(i => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;">${coverAndTitleHtml(i)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;text-align:center;">${i.qty}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;text-align:right;color:#c9a84c;">₹${(i.price*i.qty).toLocaleString('en-IN')}</td>
    </tr>`).join('');

  return `
    <div style="background:#0d0b08;color:#f0e8d8;font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:32px;">
      <h1 style="color:#c9a84c;font-size:24px;font-weight:400;margin-bottom:4px;">Ink &amp; Chai</h1>
      <p style="color:#a09080;font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-bottom:32px;">inkandchai.in</p>
      <h2 style="color:#f0e8d8;font-size:20px;font-weight:400;">${isPartial ? '✅ Booking payment received' : '✅ Payment received'}</h2>
      <p style="color:#a09080;line-height:1.8;margin:14px 0;">
        Hi ${order.customer_name?.split(' ')[0] || 'there'}, ${isPartial
          ? `we received your 10% booking payment of <strong style="color:#c9a84c;">₹${total.toLocaleString('en-IN')}</strong> via ${gatewayLabel(order)}. Please pay the remaining <strong style="color:#c9a84c;">₹${balance.toLocaleString('en-IN')}</strong> on delivery.`
          : `we received your payment of <strong style="color:#c9a84c;">₹${total.toLocaleString('en-IN')}</strong> via ${gatewayLabel(order)}. Your books are being packed and we'll email a tracking link as soon as the courier picks them up.`}
      </p>
      <table style="width:100%;border-collapse:collapse;margin:18px 0;font-size:14px;">
        <thead><tr style="background:#1c1916;">
          <th style="padding:8px 12px;text-align:left;color:#c9a84c;font-weight:500;">Book</th>
          <th style="padding:8px 12px;text-align:center;color:#c9a84c;font-weight:500;">Qty</th>
          <th style="padding:8px 12px;text-align:right;color:#c9a84c;font-weight:500;">Amount</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="color:#a09080;font-size:13px;line-height:1.8;">
        <strong style="color:#f0e8d8;">Delivery to:</strong><br/>${order.customer_address || '—'}
      </p>
      <p style="margin-top:18px;color:#7a6330;font-size:12px;">Order ID: <strong style="color:#c9a84c;">${order.razorpay_order_id || order.id}</strong></p>${shortCodeHtml(order.razorpay_order_id || order.id)}
      <div style="margin-top:20px;padding:14px 16px;background:#1c1916;border-left:3px solid #c9a84c;">
        <a href="https://inkandchai.in/track/?id=${encodeURIComponent(order.razorpay_order_id || order.id)}&q=${encodeURIComponent(order.customer_email || order.customer_phone || '')}"
           style="display:inline-block;background:#c9a84c;color:#0d0b08;padding:10px 22px;text-decoration:none;font-size:11px;letter-spacing:2px;text-transform:uppercase;font-weight:600;">Track Order →</a>
      </div>
      <hr style="border:none;border-top:1px solid #2a2a2a;margin:32px 0;"/>
      <p style="color:#7a6330;font-size:11px;">Ink &amp; Chai · Reply to this email or message us on WhatsApp for support.</p>
    </div>`;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  // Health-check / dashboard "test webhook" support
  if (event.httpMethod === 'GET') {
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ status: 'ok', endpoint: 'phonepe-webhook' }) };
  }
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  if (!verifyAuth(event)) {
    return { statusCode: 401, headers: CORS, body: JSON.stringify({ error: 'Unauthorized' }) };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 200, headers: CORS, body: JSON.stringify({ ignored: 'bad-json' }) }; }
  return processEvent(body);
};
exports.processEvent = processEvent;

/** An event already proved genuine. cashfree-webhook sends its own here too. */
async function processEvent(body) {
  const eventType = body.event || body.type || '';
  const payload   = body.payload || body.data || body;
  const isRefundEvent = String(eventType).toLowerCase().includes('refund');
  const refundMerchantId = isRefundEvent ? refundMerchantIdFromPayload(payload) : '';
  const orderId = isRefundEvent
    ? baseOrderId(originalOrderIdFromRefundPayload(payload))   // <id>_L1 = paid by link
    : (payload.merchantOrderId || payload.merchant_order_id || payload.orderId || payload.order_id);
  // PhonePe v2 nests the payment reference under paymentDetails[], exactly as
  // the status API does — the flat transactionId/paymentId keys are legacy and
  // are simply absent on current webhooks. Reading only those left
  // razorpay_payment_id NULL on every PhonePe order from the moment this
  // webhook started being accepted (the SHA auth fix): before that it 401'd, so
  // phonepe-verify-status.js did the write and the id landed correctly. The
  // working webhook then won the race and wrote nothing. Mirrors the fallback
  // chain in phonepe-verify-status.js so both paths store the same reference.
  const txnId   = payload.paymentDetails?.[0]?.transactionId
               || payload.paymentDetails?.[0]?.paymentId
               || payload.transactionId   || payload.transaction_id   || payload.paymentId
               || payload.orderId         || null;
  const state   = (payload.state || payload.status || '').toUpperCase();
  const amount  = payload.amount || payload.amount_paise || null;

  if (!orderId && !refundMerchantId) {
    console.warn('PhonePe webhook had no orderId:', JSON.stringify(body).slice(0, 400));
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ignored: 'no-order-id' }) };
  }

  // Source guard: PhonePe account is shared between stores. PB- order IDs belong
  // to paperbound — skip them so only inkandchai's own orders are handled here.
  if (String(orderId).startsWith('PB-')) {
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ignored: 'other-store', orderId }) };
  }

  // A payment link's page (WhatsApp order, Pay Later): its own rules. An expired
  // page must never cancel the order, so nothing below may see it.
  if (!isRefundEvent && isLinkPayment(orderId)) {
    try {
      const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
      const r = await settleByPage(db, orderId);
      console.log(`[PHONEPE] link payment ${orderId}:`, JSON.stringify(r));
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ link: orderId, ...r }) };
    } catch (e) {
      // The 2-minute poll / hourly Pay Later job asks PhonePe again.
      console.error(`[PHONEPE] link payment ${orderId}:`, e.message);
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ ignored: 'link-error', message: e.message }) };
    }
  }

  let dbStatus = null;
  // Refund events FIRST — otherwise a refund.completed (state COMPLETED) would
  // wrongly hit the payment branch and mark the order 'paid', and a
  // refund.failed would wrongly mark it 'cancelled'.
  if (isRefundEvent) {
    if (state === 'COMPLETED' || state === 'SUCCESS' || state === 'CONFIRMED') dbStatus = 'refunded';
    else if (state === 'FAILED' || state === 'DECLINED') dbStatus = 'refund_failed';
    else dbStatus = 'refund_pending';
  } else if (eventType.includes('completed') || state === 'COMPLETED' || state === 'PAID' || state === 'SUCCESS') {
    dbStatus = 'paid';
  } else if (eventType.includes('failed') || state === 'FAILED' || state === 'DECLINED') {
    dbStatus = 'cancelled';
  } else {
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ignored: 'event-not-handled', eventType, state }) };
  }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    let { data: existing, error: lookupError } = await supabase
      .from('orders')
      .select('*')
      .eq('razorpay_order_id', orderId)
      .maybeSingle();
    if (lookupError) throw lookupError;
    // Some PhonePe refund callbacks omit originalMerchantOrderId. If parsing
    // the REFUND-... id ever fails, the stored refund id is a second safe key.
    if (!existing && refundMerchantId) {
      const fallback = await supabase.from('orders').select('*').eq('refund_id', refundMerchantId).maybeSingle();
      if (fallback.error) throw fallback.error;
      existing = fallback.data;
    }
    if (!existing) {
      console.warn(`PhonePe: order not found in DB: ${orderId || refundMerchantId}`);
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ ignored: 'order-not-found', orderId, refundMerchantId }) };
    }

    // A refund for a returned book (utils/return-auto-refund) belongs to the
    // return, not the order: settle it there and leave the order as it is.
    if (isRefundEvent && refundMerchantId) {
      const ret = await settleReturnRefundEvent(supabase, refundMerchantId, state, {}, payload);
      if (ret) return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, ...ret }) };
    }

    // Refund completion is monotonic. A delayed FAILED callback from an older
    // attempt must never downgrade an order whose money has already gone back.
    let refundResult = null;
    if (isRefundEvent) {
      refundResult = refundDecision(existing, state, amount);
      if (refundResult.ignore) {
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ ignored: refundResult.ignore, orderId }) };
      }
      dbStatus = refundResult.status;

      // A wrong-COD refund returns a DUPLICATE payment, not the sale. The
      // customer was charged twice, kept the book, and is getting the second
      // charge back — so the order is still delivered and still revenue, and
      // flipping it to `refunded` would say we sold nothing. It also reads as
      // a cancelled order to the customer on their own tracking page, and
      // hides the order from anything that skips refunded rows.
      //
      // Recognised by the refund id we recorded when we issued it, which is
      // the only thing that distinguishes these from an ordinary refund.
      if (existing?.wrong_cod_refund_ref
          && refundMerchantId
          && String(existing.wrong_cod_refund_ref) === String(refundMerchantId)) {
        console.log(`[PHONEPE] ${orderId} wrong-COD refund ${refundMerchantId} — keeping status ${existing.status}`);
        dbStatus = existing.status;
      }
    }

    const meta = Array.isArray(existing?.cart_items) ? existing.cart_items[0]?._payment : null;
    if (dbStatus === 'paid' && (existing?.status === 'pending_partial_phonepe' || meta?.mode === 'partial_cod')) {
      dbStatus = 'partial_cod_pending';
    }

    const update = { status: dbStatus };
    if (refundResult?.keep) delete update.status;   // a courier may have moved it meanwhile
    if (refundResult?.keep && refundResult.refundState === 'FAILED') {
      Object.assign(update, failedPartRefund(existing, refundMerchantId, payload.errorCode || payload.detailedErrorCode || 'The gateway could not complete the part refund'));
    } else if (isRefundEvent) {
      update.refund_state = refundResult.refundState;
      update.refund_updated_at = new Date().toISOString();
      if (refundMerchantId) update.refund_id = refundMerchantId;
      if (update.refund_state === 'COMPLETED') update.refund_last_error = null;
    } else if (dbStatus === 'cancelled') {
      // FAILED/DECLINED payment. A failed attempt still carries a txn id, but
      // writing it into razorpay_payment_id made the order indistinguishable
      // from a paid one: the refund cron treats 'cancelled' + a non-'pay_' id as
      // money owed, tried to refund it, and PhonePe answered "Order not in
      // completed state" — 89 orders ended up stuck in that loop. Leave the
      // payment id null (nothing was captured) and record why it was cancelled.
      update.cancellation_reason = PAYMENT_FAILED_REASON;
      if (!existing?.cancelled_at) update.cancelled_at = new Date().toISOString();
      if (txnId) console.log(`[PHONEPE] ${orderId} payment failed, txn ${txnId} (not stored as a payment id)`);
    } else {
      // A refund transaction id is not the original payment id, and a partial
      // refund amount is not the order total. Preserve both on refund events.
      if (txnId)  update.razorpay_payment_id = txnId;
      if (amount) update.amount_paise = amount;
    }

    // Payment-success events race phonepe-verify-status, which confirms the
    // same payment from the customer's returning browser. Claim the right to
    // notify before touching the row: one conditional UPDATE, one winner.
    // A refund that leaves the order 'paid' is not a payment.
    const isPaymentSuccess = !isRefundEvent && (dbStatus === 'paid' || dbStatus === 'partial_cod_pending');
    const paidClaim = isPaymentSuccess
      ? await claimPaidNotify(supabase, existing.id, dbStatus)
      : { won: false, via: 'not-a-payment' };

    const { data: rows, error } = await supabase
      .from('orders')
      .update(update)
      .eq('id', existing.id)
      .select('*');

    if (error) throw error;
    if (!rows?.length) throw new Error(`PhonePe order update matched no row: ${orderId}`);

    const order = rows[0];

    // A failed part refund is not retried by itself and the order ships on, so
    // the owner has to know to press Refund again.
    if (refundResult?.keep && refundResult.refundState === 'FAILED') {
      const oid = order.razorpay_order_id || order.id;
      await sendEmail({
        to: process.env.ADMIN_EMAIL || 'support@inkandchai.in',
        subject: `⚠️ Part refund failed: ${oid} (₹${Number(amount) / 100})`,
        html: `<p>The part refund of <strong>₹${Number(amount) / 100}</strong> on <strong>${oid}</strong> did not go through at the payment company. The customer has not been paid back.</p><p>The order is still ${order.status} and will ship. Open it in the admin and press Refund again.</p>`,
      }).catch(e => console.error('part-refund-failed alert:', e.message));
    }

    // Refund COMPLETED via the authoritative gateway callback → notify the
    // customer now (email + WhatsApp) and the owner. Only fires on a genuine
    // COMPLETED transition (not PENDING, not FAILED), and is dedup-guarded by
    // refund_notified_at so the reconcile job never re-notifies. This is the
    // core fix: customers are told about a refund ONLY once it actually lands.
    if (isRefundEvent && refundResult?.refundState === 'COMPLETED'
        && existing?.refund_state !== 'COMPLETED'
        && !['refunded', 'partially_refunded'].includes(existing?.status)) {
      const refundPaise = Number(amount) > 0 ? Number(amount) : (Number(order.amount_paise) || 0);
      await sendRefundInitiated(order, refundPaise, {
        supabase, state: 'COMPLETED',
        items: (Array.isArray(order.refund_items) ? order.refund_items : []).filter(i => i?.ref && i.ref === refundMerchantId),
      }).catch(e => console.error('webhook refund-completed notify:', e.message));
    }

    // Everything below is for payments. A part refund leaves the order 'paid',
    // which would read as a new payment there: a second "order confirmed", a
    // second scratch card and another courier push.
    if (isRefundEvent) {
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, orderId, status: order.status, refund_state: order.refund_state }) };
    }

    if (dbStatus === 'cancelled' && existing?.status !== 'cancelled') {
      await notifyPaymentFailed(supabase, order, () => notifyOrderCancelled(order, {
        reason: 'PhonePe reported that the payment failed. Your order has been cancelled.',
        skipRefund: true,     // FAILED/DECLINED payment — nothing was captured
        paymentFailed: true,  // don't email the owner about a failed checkout
      }));
    }

    // Send notifications for both full payment and partial COD booking payment,
    // but only when this call is the one that claimed them.
    const isNotified = isPaymentSuccess && paidClaim.won;
    if (isPaymentSuccess && !paidClaim.won) {
      console.log(`[PHONEPE] ${orderId}: notifications already claimed (${paidClaim.via}) — staying quiet`);
    }
    const isPartialNotif = dbStatus === 'partial_cod_pending';
    const paidAmt = order.amount_paise ? (order.amount_paise / 100) : 0;
    const items   = Array.isArray(order.cart_items) ? order.cart_items : [];
    const metaNotif = items[0]?._payment || {};
    const balanceNotif = isPartialNotif ? Math.max(0, Number(metaNotif.balance) || 0) : 0;

    // ── Auto-push to NimbusPost panel (no AWB) ───────────────────────────
    // This webhook used to push nothing, leaving phonepe-verify-status — the
    // customer's browser coming back from PhonePe — as the only trigger. When
    // that return went missing, and it often does for a customer handed off
    // from an in-app browser, the paid order reached no panel until someone
    // pushed it by hand hours later. Claim-guarded, so whichever of the two
    // arrives first pushes and the other stands down.
    //
    // Gated on the payment, NOT on the notification claim: pushToNimbusOnce has
    // its own claim, and losing the race to send an email is no reason to leave
    // a paid order out of the courier panel.
    if (isPaymentSuccess) {
      await pushToNimbusOnce(supabase, order)
        .catch(e => console.error('[NimbusPost] auto-push failed (non-fatal):', e.message));
    }

    // ── Scratch card reward — only for full prepaid (not partial COD) ────
    if (dbStatus === 'paid') {
      await generateCardForOrder(supabase, { ...order, status: 'paid' }).catch(
        e => console.error('[ScratchCard] generate failed (non-fatal):', e.message)
      );
    }

    if (isNotified) {
      // Customer email
      if (order.customer_email) {
        await sendEmail({
          to: order.customer_email,
          subject: isPartialNotif
            ? `✅ Booking confirmed — Ink & Chai order ${order.razorpay_order_id || order.id}`
            : `✅ Payment received — Ink & Chai order ${order.razorpay_order_id || order.id}`,
          html: paidEmailHtml(order),
        });
      }

      // Owner email (admin-style — shows customer info, not "Hi customer")
      const ownerEmail = process.env.STORE_OWNER_EMAIL;
      if (ownerEmail) {
        await sendEmail({
          to: ownerEmail,
          subject: isPartialNotif
            ? `💰 Partial COD ${gatewayLabel(order)} — ₹${paidAmt.toLocaleString('en-IN')} paid · collect ₹${balanceNotif.toLocaleString('en-IN')} — ${order.razorpay_order_id}`
            : `💳 ${gatewayLabel(order)} payment received — ${order.razorpay_order_id} · ₹${paidAmt.toLocaleString('en-IN')}`,
          html: ownerNotifHtml(order),
        });
      }

      // WhatsApp confirmation to customer
      if (order.customer_phone) {
        const firstName  = String(order.customer_name || 'there').split(' ')[0];
        const amtDisplay = isPartialNotif
          ? `₹${paidAmt.toLocaleString('en-IN')} (10% advance) + ₹${balanceNotif.toLocaleString('en-IN')} COD`
          : `₹${paidAmt.toLocaleString('en-IN')}`;
        const addrShort = (order.customer_address || '').slice(0, 80);
        const cartItems = Array.isArray(order.cart_items) ? order.cart_items : [];
        const bookList = cartItems.length
          ? cartItems.map(i => i.title || i.name || '').filter(Boolean).join(', ').slice(0, 200)
          : 'your books';
        try {
          await sendOrderConfirmed({
            to:       order.customer_phone,
            cart: cartItems,
            params:   [firstName, order.razorpay_order_id || order.id, amtDisplay, addrShort, bookList],
          });
        } catch (waErr) {
          console.error('WhatsApp failed for PhonePe order:', waErr.message);
        }
      }
    }

    return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, orderId, status: dbStatus, txnId }) };

  } catch (err) {
    console.error('phonepe-webhook error:', err);
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ignored: 'internal-error', message: err.message }) };
  }
}

exports._test = {
  refundMerchantIdFromPayload,
  orderIdFromRefundMerchantId,
  originalOrderIdFromRefundPayload,
  refundDecision,
};

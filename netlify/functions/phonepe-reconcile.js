/**
 * Netlify Function: phonepe-reconcile
 * POST /.netlify/functions/phonepe-reconcile
 *
 * Admin endpoint — manually re-check the PhonePe status of one or more
 * orders stuck on 'pending_phonepe'. Useful when the webhook was missed
 * or arrived after the customer left.
 *
 * Auth: signed admin token/cookie, with X-Admin-Key as a legacy fallback.
 *
 * Body (one of):
 *   { id: "IC-..." }              → re-check one order
 *   { ids: ["IC-...", ...] }      → re-check a specific list
 *   { all_pending: true }         → re-check every order with
 *                                   status='pending_phonepe' from the
 *                                   last 30 days
 *
 * For each order: calls PhonePe's GET /pg/checkout/v2/order/{id}/status
 * and, on state=COMPLETED, updates the DB row to status='paid' +
 * fires confirmation emails (deduped against the webhook).
 */

const { shortCodeHtml } = require('./utils/order-ref');
const { createClient } = require('@supabase/supabase-js');

const { sendEmail } = require('./utils/email');
const { coverAndTitleHtml } = require('./utils/order-cover');
const { requireAdmin } = require('./utils/admin-auth');
const { notifyOrderCancelled } = require('./utils/order-cancelled-notification');
const { notifyPaymentFailed } = require('./utils/payment-failed');
const cashfree = require('./utils/cashfree');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};

let _tokenCache = { token: null, expiresAt: 0 };

async function getAccessToken(host) {
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt - 60_000) {
    return _tokenCache.token;
  }
  const body = new URLSearchParams({
    client_id:      process.env.PHONEPE_CLIENT_ID,
    client_secret:  process.env.PHONEPE_CLIENT_SECRET,
    client_version: process.env.PHONEPE_CLIENT_VERSION || '1',
    grant_type:     'client_credentials',
  });
  const res = await fetch(`${host}/identity-manager/v1/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error('PhonePe OAuth failed: ' + (data.message || data.error || ('HTTP ' + res.status)));
  }
  _tokenCache = {
    token: data.access_token,
    expiresAt: data.expires_at ? data.expires_at * 1000 : Date.now() + (data.expires_in || 3300) * 1000,
  };
  return _tokenCache.token;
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
          ? `we received your 10% booking payment of <strong style="color:#c9a84c;">₹${total.toLocaleString('en-IN')}</strong> via ${cashfree.gatewayLabel(order)}. Please pay the remaining <strong style="color:#c9a84c;">₹${balance.toLocaleString('en-IN')}</strong> on delivery.`
          : `we received your payment of <strong style="color:#c9a84c;">₹${total.toLocaleString('en-IN')}</strong> via ${cashfree.gatewayLabel(order)}.`}
      </p>
      <table style="width:100%;border-collapse:collapse;margin:18px 0;font-size:14px;">
        <thead><tr style="background:#1c1916;">
          <th style="padding:8px 12px;text-align:left;color:#c9a84c;font-weight:500;">Book</th>
          <th style="padding:8px 12px;text-align:center;color:#c9a84c;font-weight:500;">Qty</th>
          <th style="padding:8px 12px;text-align:right;color:#c9a84c;font-weight:500;">Amount</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="color:#a09080;font-size:13px;"><strong style="color:#f0e8d8;">Delivery to:</strong><br/>${order.customer_address || '—'}</p>
      <p style="margin-top:18px;color:#7a6330;font-size:12px;">Order ID: <strong style="color:#c9a84c;">${order.razorpay_order_id || order.id}</strong></p>${shortCodeHtml(order.razorpay_order_id || order.id)}
      <hr style="border:none;border-top:1px solid #2a2a2a;margin:32px 0;"/>
      <p style="color:#7a6330;font-size:11px;">Ink &amp; Chai</p>
    </div>`;
}

async function reconcileOne(supabase, host, token, orderId) {
  // Check current state in DB
  const { data: existing } = await supabase
    .from('orders')
    .select('*')
    .eq('razorpay_order_id', orderId)
    .limit(1)
    .maybeSingle();

  if (!existing) return { orderId, result: 'not_in_db' };

  // Never touch orders that are already fulfilled
  const SAFE_STATUSES = new Set(['paid', 'confirmed', 'shipped', 'out_for_delivery', 'delivered', 'refunded']);
  if (SAFE_STATUSES.has(existing.status)) return { orderId, result: 'already_processed' };
  if (existing.status === 'cancelled') return { orderId, result: 'already_cancelled' };
  // Partial deposit already confirmed — nothing left to reconcile
  if (existing.status === 'partial_cod_pending') return { orderId, result: 'already_paid' };

  // pending_partial_phonepe = 10% deposit not yet confirmed by PhonePe — MUST reconcile.
  // On COMPLETED → mark partial_cod_pending. On FAILED/CANCELLED → cancel the order.

  // Hit PhonePe v2 status endpoint
  // (or Cashfree, for an order started there; its answer has the same shape)
  let res, data;
  if (cashfree.gatewayOf(existing) === 'cashfree') {
    res = await cashfree.getOrderStatus(orderId);
    data = res.data || {};
  } else {
    res = await fetch(`${host}/pg/checkout/v2/order/${encodeURIComponent(orderId)}/status`, {
      headers: { 'Authorization': 'O-Bearer ' + token },
    });
    data = await res.json().catch(() => ({}));
  }
  const state = (data.state || '').toUpperCase();

  // A lookup that FAILED is not an order that is pending. Without this, a 404
  // (the checkout was abandoned before PhonePe ever created the order), a 401
  // (bad credentials) and a real PENDING all arrive at the same fallthrough and
  // report "still_pending" — so the order looks like it is waiting on the
  // customer when in fact nothing was ever asked. The sweep already treats 404
  // as "no PhonePe order"; this endpoint did not.
  if (!res.ok || !state) {
    const detail = String(data.message || data.code || data.error || '').slice(0, 200);

    // PhonePe positively denies knowing this order. The row is inserted BEFORE
    // the pay request is made, so a customer who closes the tab at the payment
    // screen leaves a pending_phonepe order PhonePe never heard of. Nothing can
    // ever move it: the sweep only carries orders forward when money landed,
    // and auto-cancel-stale-cod only covers cod_pending. They accumulate.
    //
    // Narrow on purpose. A 401 or a 5xx also arrives here, and cancelling live
    // orders because our own credentials broke would be far worse than leaving
    // them — so only an explicit 404 or "no entry found" counts.
    const noEntry = res.status === 404 || (res.status === 400 && /no entry found/i.test(detail));
    if (!noEntry) return { orderId, result: 'lookup_failed', http: res.status, detail };

    // A brand-new order looks identical for the seconds between the insert and
    // the pay request, so age is what separates abandoned from in-progress.
    const ageHours = (Date.now() - new Date(existing.created_at).getTime()) / 3_600_000;
    const minAge = Number(process.env.PHONEPE_ABANDON_HOURS || 6);
    if (!(ageHours >= minAge)) {
      return { orderId, result: 'awaiting_phonepe', http: res.status, age_hours: Math.round(ageHours * 10) / 10 };
    }

    // Cancel SILENTLY. The FAILED branch below tells the customer they were not
    // charged, which makes sense when they watched a payment fail. Here they
    // never completed a checkout at all, so a mail days later announcing the
    // cancellation of an order they never placed only creates doubt about
    // whether they were charged.
    await supabase.from('orders')
      .update({ status: 'cancelled' })
      .eq('razorpay_order_id', orderId)
      .in('status', ['pending', 'pending_phonepe', 'pending_partial_phonepe']);
    return { orderId, result: 'cancelled_abandoned', http: res.status, detail,
             age_hours: Math.round(ageHours * 10) / 10 };
  }

  if (state === 'COMPLETED') {
    const txnId = data.paymentDetails?.[0]?.transactionId
               || data.paymentDetails?.[0]?.paymentId
               || data.orderId
               || null;
    const meta = Array.isArray(existing.cart_items) ? existing.cart_items[0]?._payment : null;
    const update = { status: (existing.status === 'pending_partial_phonepe' || meta?.mode === 'partial_cod') ? 'partial_cod_pending' : 'paid' };
    if (txnId) update.razorpay_payment_id = txnId;
    if (data.amount) update.amount_paise = data.amount;

    const { data: rows, error } = await supabase
      .from('orders').update(update).eq('razorpay_order_id', orderId).select('*');
    if (error) return { orderId, result: 'db_update_failed', error: error.message };
    const order = rows?.[0];
    const finalStatus = update.status; // 'paid' or 'partial_cod_pending'

    // Fire emails — webhook will skip when it sees status=paid/partial_cod_pending
    if (order?.customer_email) {
      await sendEmail({
        to: order.customer_email,
        subject: `✅ Payment received — Ink & Chai order ${order.razorpay_order_id}`,
        html: paidEmailHtml(order),
      });
    }
    const ownerEmail = process.env.STORE_OWNER_EMAIL;
    if (ownerEmail && order) {
      await sendEmail({
        to: ownerEmail,
        subject: `💳 ${cashfree.gatewayLabel(order)} payment received — ${order.razorpay_order_id} · ₹${((order.amount_paise||0)/100).toLocaleString('en-IN')}`,
        html: paidEmailHtml(order),
      });
    }
    return { orderId, result: finalStatus === 'partial_cod_pending' ? 'partial_cod_confirmed' : 'paid', txnId };
  }
  if (state === 'FAILED' || state === 'DECLINED' || state === 'CANCELLED') {
    // Cancel both full-PhonePe AND partial-COD deposit orders when PhonePe
    // reports failure. If the customer hasn't paid the 10% deposit, the
    // order is not committed — cancel it so the admin doesn't ship unpaid stock.
    const CANCELABLE = new Set(['pending', 'pending_phonepe', 'pending_partial_phonepe']);
    if (CANCELABLE.has(existing.status)) {
      await supabase.from('orders').update({ status: 'cancelled' }).eq('razorpay_order_id', orderId);
      await notifyPaymentFailed(supabase, existing, () => notifyOrderCancelled({ ...existing, status: 'cancelled' }, {
        reason: `${cashfree.gatewayLabel(existing)} reported the payment as ${state}. Your order has been cancelled.`,
        skipRefund: true,     // unpaid/pending order — nothing was captured
        paymentFailed: true,  // don't email the owner about a failed checkout
      }));
      return { orderId, result: 'cancelled', state };
    }
    return { orderId, result: 'already_cancelled', state };
  }
  return { orderId, result: 'still_pending', state };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST')    return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  const _adminBlock = requireAdmin(event, CORS); if (_adminBlock) return _adminBlock;

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const host = process.env.PHONEPE_HOST || 'https://api.phonepe.com/apis';

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // Resolve list of order IDs to reconcile
    let ids = [];
    if (body.id)             ids = [body.id];
    else if (Array.isArray(body.ids)) ids = body.ids;
    else if (body.all_pending) {
      // Last 30 days of PhonePe pending orders
      const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const { data } = await supabase
        .from('orders')
        .select('razorpay_order_id')
        .in('status', ['pending_phonepe', 'pending_partial_phonepe'])
        .gte('created_at', since)
        .limit(200);
      ids = (data || []).map(o => o.razorpay_order_id).filter(Boolean);
    }

    if (!ids.length) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'No order ids supplied (use {id} | {ids} | {all_pending:true})' }) };
    }

    const token = await getAccessToken(host);

    // Sequentially to avoid hitting PhonePe rate limits and to keep
    // memory predictable on Netlify.
    const results = [];
    for (const id of ids) {
      try {
        results.push(await reconcileOne(supabase, host, token, id));
      } catch (err) {
        results.push({ orderId: id, result: 'error', error: err.message });
      }
    }

    const summary = results.reduce((s, r) => ((s[r.result] = (s[r.result] || 0) + 1), s), {});
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, summary, results }) };

  } catch (err) {
    console.error('phonepe-reconcile error:', err);
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: err.message }) };
  }
};

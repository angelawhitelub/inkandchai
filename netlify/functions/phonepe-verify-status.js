/**
 * Netlify Function: phonepe-verify-status
 * GET /.netlify/functions/phonepe-verify-status?id=<orderId>
 *
 * PhonePe redirects the customer here after payment. We hit the v2
 * status endpoint with an OAuth token, then:
 *
 *   1. If COMPLETED — IDEMPOTENTLY update Supabase row to status='paid'
 *      AND send confirmation emails to customer + owner *if* the row
 *      wasn't already paid. This is a safety net for when PhonePe's
 *      webhook is delayed, blocked, or arrives out of order — the
 *      customer-redirect path always reconciles the order itself.
 *   2. Redirect the customer to /checkout/?paid=1 or ?failed=1.
 *
 * The phonepe-webhook function still runs in parallel; either path
 * may run first, and the de-dupe check (existing status='paid') prevents
 * double-emailing.
 */

const { shortCodeHtml } = require('./utils/order-ref');
const { createClient } = require('@supabase/supabase-js');
const { sendOrderConfirmed, coverAndTitleHtml } = require('./utils/order-cover');
const { sendEmail }     = require('./utils/email');
const { handlingNoticeHtml } = require('./utils/handling-notice');
const { claimPaidNotify } = require('./utils/paid-notify-once');
const { afterResponse } = require('./utils/after-response');
const { autoPushOrderToShiprocket } = require('./utils/shiprocket');
const { pushToNimbusOnce } = require('./utils/nimbus-push-once');
const { generateCardForOrder, redeemScratchCardForOrder } = require('./utils/scratch-cards');
const { notifyOrderCancelled } = require('./utils/order-cancelled-notification');
const { notifyPaymentFailed } = require('./utils/payment-failed');
const { gatewayLabel } = require('./utils/cashfree');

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

// ── Email via Resend (with onboarding fallback) ────────────────────────────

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
  const fullTotal = isPartial ? Math.max(total + balance, Number(meta.full_total) || 0) : total;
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
          ? `we received your 10% booking payment of <strong style="color:#c9a84c;">₹${total.toLocaleString('en-IN')}</strong> via ${gatewayLabel(order)}. Please pay the remaining <strong style="color:#c9a84c;">₹${balance.toLocaleString('en-IN')}</strong> on delivery. Full order value: ₹${fullTotal.toLocaleString('en-IN')}.`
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
      ${handlingNoticeHtml(items, order.created_at)}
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

// ── Reconcile a confirmed-paid order in Supabase (idempotent) ──────────────
/**
 * What this order is worth for ad-conversion reporting, in rupees.
 *
 * NOT the captured amount. On a partial-COD order PhonePe captures only the 10%
 * deposit, so reporting that as the conversion value tells Smart Bidding a ₹950
 * basket was worth ₹95 and it optimises away from the customers who spend most.
 * The basket is the number ROAS has to be measured against.
 */
async function conversionValue(orderId, capturedPaise) {
  const fallback = Math.round(Number(capturedPaise) || 0) / 100;
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const { data } = await supabase.from('orders')
      .select('amount_paise, cart_items')
      .eq('razorpay_order_id', orderId)
      .maybeSingle();
    if (!data) return fallback;
    const meta = (Array.isArray(data.cart_items) ? data.cart_items : [])
      .map(i => i?._payment).find(Boolean) || {};
    const fullTotal = Number(meta.full_total) || 0;
    if (fullTotal > 0) return Math.round(fullTotal * 100) / 100;
    const paise = Number(data.amount_paise) || Number(capturedPaise) || 0;
    return Math.round(paise) / 100;
  } catch (e) {
    console.warn('[phonepe-verify-status] conversion value lookup failed:', e.message);
    return fallback;
  }
}

async function reconcilePaidOrder(orderId, phonepeTxnId, amount, context) {
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // Fetch current row to dedupe
    const { data: existing } = await supabase
      .from('orders')
      .select('*')
      .eq('razorpay_order_id', orderId)
      .limit(1)
      .maybeSingle();

    if (!existing) {
      console.warn(`reconcile: order not in DB: ${orderId}`);
      return;
    }
    if (existing.status === 'paid' || existing.status === 'partial_cod_pending') {
      // Webhook already handled it — nothing to do
      return;
    }
    // Already paid and moved on (shipped, refunded…): opening the return link
    // again must not set it back to "paid".
    if (existing.razorpay_payment_id && !['pending', 'pending_phonepe', 'pending_partial_phonepe'].includes(existing.status)) return;

    const existingMeta = Array.isArray(existing.cart_items) ? existing.cart_items[0]?._payment : null;
    const isPartial = existingMeta?.mode === 'partial_cod' || existing.status === 'pending_partial_phonepe';
    const update = { status: isPartial ? 'partial_cod_pending' : 'paid' };
    if (phonepeTxnId) update.razorpay_payment_id = phonepeTxnId;
    if (amount) update.amount_paise = amount;

    // Claim the notification BEFORE writing the status. The webhook is doing
    // the same thing at the same moment; whichever wins this single conditional
    // UPDATE is the one that emails. The status check above is only a cheap
    // short-circuit — it cannot decide a race.
    const claim = await claimPaidNotify(supabase, existing.id, update.status);

    const { data: rows, error } = await supabase
      .from('orders')
      .update(update)
      .eq('razorpay_order_id', orderId)
      .select('*');

    if (error) { console.error('reconcile update error:', error); return; }
    const order = rows?.[0];
    if (!order) return;
    if (!claim.won) {
      console.log(`[phonepe-verify-status] ${orderId}: notifications already claimed (${claim.via}) — staying quiet`);
    }

    // ── Auto-push to Shiprocket panel ─────────────────────────────────────
    autoPushOrderToShiprocket({
      inkOrderId:      order.razorpay_order_id,
      customerName:    order.customer_name    || '',
      customerEmail:   order.customer_email   || '',
      customerPhone:   order.customer_phone   || '',
      customerAddress: order.customer_address || '',
      cartItems:       order.cart_items,
      amountPaise:     order.amount_paise,
      status:          update.status,
      createdAt:       order.created_at,
    }).catch(e => console.error('[Shiprocket] push failed (non-fatal):', e.message));

    // ── Auto-push to NimbusPost panel (no AWB) ─────────────────────────────
    // Claim-guarded: the webhook pushes too, and either may arrive first or
    // not at all. Whichever wins the claim does the push.
    afterResponse(context, pushToNimbusOnce(supabase, { ...order, status: update.status }),
      'NimbusPost phonepe-verify-status auto-push');

    // ── Scratch card reward — only for full prepaid orders (not partial COD) ─
    if (update.status === 'paid') {
      // `order` is the row read before this update (status not 'paid' yet),
      // which made the reward skip itself on this path.
      afterResponse(context, generateCardForOrder(supabase, { ...order, status: 'paid' }).catch(
        e => console.error('[ScratchCard] generate failed (non-fatal):', e.message)
      ), 'cashback phonepe-verify-status');
    }
    // Redeem any scratch-card coupon used on this order
    {
      const items = Array.isArray(order.cart_items) ? order.cart_items : [];
      const usedCoupon = items[0]?._coupon?.code;
      if (usedCoupon) {
        redeemScratchCardForOrder(supabase, usedCoupon, order.razorpay_order_id)
          .catch(e => console.error('[ScratchCard] redeem failed (non-fatal):', e.message));
      }
    }

    // Send customer + owner confirmations — only if we won the claim above.
    if (!claim.won) return;
    const isPartialFinal = order.status === 'partial_cod_pending';
    const paidAmt   = order.amount_paise ? (order.amount_paise / 100) : 0;
    const itemsFinal = Array.isArray(order.cart_items) ? order.cart_items : [];
    const metaFinal  = itemsFinal[0]?._payment || {};
    const balanceFinal = isPartialFinal ? Math.max(0, Number(metaFinal.balance) || 0) : 0;

    // Customer email
    if (order.customer_email) {
      await sendEmail({
        to: order.customer_email,
        subject: isPartialFinal
          ? `✅ Booking confirmed — Ink & Chai order ${order.razorpay_order_id || order.id}`
          : `✅ Payment received — Ink & Chai order ${order.razorpay_order_id || order.id}`,
        html: paidEmailHtml(order),
      });
    }

    // Owner email (admin-style, not a "Hi customer" message)
    const ownerEmail = process.env.STORE_OWNER_EMAIL;
    if (ownerEmail) {
      await sendEmail({
        to: ownerEmail,
        subject: isPartialFinal
          ? `💰 Partial COD ${gatewayLabel(order)} — ₹${paidAmt.toLocaleString('en-IN')} paid · collect ₹${balanceFinal.toLocaleString('en-IN')} — ${order.razorpay_order_id}`
          : `💳 ${gatewayLabel(order)} payment received — ${order.razorpay_order_id} · ₹${paidAmt.toLocaleString('en-IN')}`,
        html: ownerNotifHtml(order),
      });
    }

    // WhatsApp confirmation to customer
    if (order.customer_phone) {
      const firstName  = String(order.customer_name || 'there').split(' ')[0];
      const amtDisplay = isPartialFinal
        ? `₹${paidAmt.toLocaleString('en-IN')} (10% advance) + ₹${balanceFinal.toLocaleString('en-IN')} COD`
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
        console.error('WhatsApp failed for PhonePe order (verify-status):', waErr.message);
      }
    }
  } catch (err) {
    console.error('reconcilePaidOrder exception:', err.message);
  }
}

/** The gateway's own answer: { state, amount, orderId, paymentDetails[] }. */
async function askGateway(gateway, id, host) {
  if (gateway === 'cashfree') {
    const r = await require('./utils/cashfree').getOrderStatus(id);
    if (!r.ok) console.warn(`[cashfree] status ${id}: HTTP ${r.status}`);
    return r.ok ? r.data : {};
  }
  const token = await getAccessToken(host);
  const res = await fetch(`${host}/pg/checkout/v2/order/${encodeURIComponent(id)}/status`, {
    headers: { 'Authorization': 'O-Bearer ' + token },
  });
  return res.json().catch(() => ({}));
}

exports.handler = (event, context) => verify(event, context, 'phonepe');
exports.verify = verify;

async function verify(event, context, gateway) {
  const id = event.queryStringParameters?.id;
  const siteUrl = process.env.SITE_URL || 'https://inkandchai.in';
  const host = process.env.PHONEPE_HOST || 'https://api.phonepe.com/apis';

  if (!id) {
    return { statusCode: 302, headers: { Location: siteUrl + '/checkout/?failed=1' }, body: '' };
  }

  try {
    const data = await askGateway(gateway, id, host);
    const state = (data.state || '').toUpperCase();
    // Pull PhonePe txn id + amount if available (used to enrich the row)
    const txnId = data.paymentDetails?.[0]?.transactionId
               || data.paymentDetails?.[0]?.paymentId
               || data.orderId
               || null;
    const amount = data.amount || null;

    if (state === 'COMPLETED') {
      // Safety net: update DB + email if the webhook hasn't arrived yet.
      await reconcilePaidOrder(id, txnId, amount, context);
      // Carry the order value back in the URL for the Google Ads conversion.
      // The success page used to read it from localStorage, which is empty
      // whenever the customer returns in a different browser context than the
      // one they left from — an in-app browser handing off to the default
      // browser is the common case. The conversion still fired, just with no
      // value, so Ads fell back to the conversion action's default value and
      // ROAS was computed from a made-up number.
      const convValue = await conversionValue(id, amount);
      const query = `paid=1&id=${encodeURIComponent(id)}` + (convValue > 0 ? `&v=${convValue}` : '');
      return {
        statusCode: 302,
        headers: { Location: `${siteUrl}/checkout/?${query}` },
        body: '',
      };
    }

    // ── Payment failed / declined / cancelled — mark order cancelled ──────
    // This covers both full PhonePe orders (pending_phonepe) and partial COD
    // 10% deposit orders (pending_partial_phonepe). If PhonePe says the
    // payment failed, the customer has not paid anything — cancel the order.
    if (['FAILED', 'DECLINED', 'CANCELLED'].includes(state)) {
      try {
        const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
        const { data: existing } = await supabase
          .from('orders')
          .select('*')
          .eq('razorpay_order_id', id)
          .maybeSingle();
        // Only cancel if still in a pending-payment state — never touch paid/shipped/etc.
        const CANCELABLE = new Set(['pending', 'pending_phonepe', 'pending_partial_phonepe']);
        if (existing && CANCELABLE.has(existing.status)) {
          await supabase
            .from('orders')
            .update({ status: 'cancelled' })
            .eq('razorpay_order_id', id);
          await notifyPaymentFailed(supabase, existing, () => notifyOrderCancelled({ ...existing, status: 'cancelled' }, {
            reason: `${gatewayLabel(existing)} reported the payment as ${state}. Your order has been cancelled.`,
            skipRefund: true,     // payment failed — nothing was captured, nothing to refund
            paymentFailed: true,  // don't email the owner about a failed checkout
          }));
          console.log(`Auto-cancelled order ${id} — ${gateway} state: ${state}`);
        }
      } catch (cancelErr) {
        console.error('Failed to auto-cancel order on payment failure:', cancelErr.message);
      }
    }

    return {
      statusCode: 302,
      headers: { Location: `${siteUrl}/checkout/?failed=1&id=${encodeURIComponent(id)}&code=${encodeURIComponent(data.detail || state || 'UNKNOWN')}` },
      body: '',
    };
  } catch (err) {
    console.error(`${gateway} status error:`, err);
    return {
      statusCode: 302,
      headers: { Location: `${siteUrl}/checkout/?failed=1&id=${encodeURIComponent(id)}` },
      body: '',
    };
  }
}

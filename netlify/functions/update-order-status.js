/**
 * Netlify Function: update-order-status
 * POST /.netlify/functions/update-order-status
 *
 * Admin endpoint — update order status, optionally attach tracking info.
 * When status flips to "shipped" (and tracking_id is provided), automatically
 * sends a shipment-confirmation email to the customer with the tracking link.
 *
 * Required Supabase columns (run once):
 *   alter table orders add column if not exists tracking_id   text;
 *   alter table orders add column if not exists courier_name  text;
 *   alter table orders add column if not exists tracking_url  text;
 *   alter table orders add column if not exists shipped_at    timestamptz;
 */

const { createClient } = require('@supabase/supabase-js');
const { isReplacementOrder } = require('./utils/replacement-order');
const { sendWhatsApp } = require('./utils/whatsapp');

const { sendEmail } = require('./utils/email');
const { requireAdmin, staffMay } = require('./utils/admin-auth');
const { cancelCourierShipment, recordCourierCancel } = require('./utils/courier-shipment-cancel');
const { cancelNimbusOrderForGood, withNimbus } = require('./utils/nimbuspost-order-cancel');
const { clearXbQueueRows } = require('./utils/xb-queue-clear');
const { buildTrackingUrl } = require('./utils/tracking-url');
const { notifyOrderCancelled } = require('./utils/order-cancelled-notification');
const { readCancelReason } = require('./utils/cancel-reasons');
const refundLog = require('./utils/refund-log');
const { issueRazorpayRefund } = require('./utils/razorpay-refund');
const { sendRefundInitiated } = require('./utils/refund-notifications');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
  'Content-Type': 'application/json',
};

const VALID_STATUSES = ['cod_pending', 'partial_cod_pending', 'confirmed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled', 'paid', 'refunded'];


// ── Send email via Resend (auto-fallback to onboarding@resend.dev) ────────

function shipmentEmailHtml(order) {
  const items = require('./utils/prior-refund').booksToShip(order);   // without refunded books
  const meta = items[0]?._payment || {};
  const isPartial = meta.mode === 'partial_cod' || order.status === 'partial_cod_pending';
  const total = order.amount_paise ? (order.amount_paise / 100) : items.reduce((s, i) => s + i.price * i.qty, 0);
  const balance = isPartial ? Math.max(0, Number(meta.balance) || 0) : 0;
  const isCOD = (isPartial || order.status === 'cod_pending' || !order.razorpay_payment_id) && !require('./utils/pay-later-kind').isPayLater(order)
    && !require('./utils/replacement-order').isFreeReship(order);
  const trackingUrl = buildTrackingUrl({
    courier: order.courier_name, awb: order.tracking_id,
    orderNumber: order.razorpay_order_id || order.id, stored: order.tracking_url,
  });
  const rows = items.map(i => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;">${i.title}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;text-align:center;">${i.qty}</td>
    </tr>`).join('');
  const trackBlock = order.tracking_id ? `
    <div style="margin:24px 0;padding:18px;background:#1c1916;border-left:3px solid #c9a84c;">
      <p style="color:#a09080;font-size:11px;letter-spacing:2px;text-transform:uppercase;margin:0 0 6px;">Courier &amp; Tracking</p>
      <p style="color:#f0e8d8;font-size:16px;margin:0 0 4px;"><strong>${order.courier_name || 'Courier'}</strong></p>
      <p style="color:#c9a84c;font-size:14px;font-family:Menlo,Consolas,monospace;margin:0 0 12px;">AWB: ${order.tracking_id}</p>
      ${trackingUrl ? `<a href="${trackingUrl}" style="display:inline-block;background:#c9a84c;color:#0d0b08;padding:10px 24px;text-decoration:none;font-size:12px;letter-spacing:2px;text-transform:uppercase;font-weight:600;">Track shipment →</a>
      <p style="margin:12px 0 0;color:#a09080;font-size:11px;line-height:1.6;word-break:break-all;">${trackingUrl}</p>` : ''}
    </div>` : '';

  return `
    <div style="background:#0d0b08;color:#f0e8d8;font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:32px;">
      <h1 style="color:#c9a84c;font-size:24px;font-weight:400;margin-bottom:4px;">Ink &amp; Chai</h1>
      <p style="color:#a09080;font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-bottom:32px;">inkandchai.in</p>
      <h2 style="color:#f0e8d8;font-size:20px;font-weight:400;">📦 Your order has shipped!</h2>
      <p style="color:#a09080;line-height:1.8;margin:14px 0;">
        Hi ${order.customer_name?.split(' ')[0] || 'there'}, great news — your books are on the way to you.
      </p>
      ${trackBlock}
      <p style="color:#a09080;font-size:13px;line-height:1.8;">Order ID: <strong style="color:#c9a84c;">${order.razorpay_order_id || order.id}</strong></p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
        <thead><tr style="background:#1c1916;">
          <th style="padding:8px 12px;text-align:left;color:#c9a84c;font-weight:500;">Book</th>
          <th style="padding:8px 12px;text-align:center;color:#c9a84c;font-weight:500;">Qty</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${isPartial ? `<p style="color:#6dbf6d;font-size:13px;background:rgba(109,191,109,0.1);padding:10px 14px;">💰 Partial COD — ₹${total.toLocaleString('en-IN')} paid. Please keep ₹${balance.toLocaleString('en-IN')} ready for delivery.</p>` : (isCOD ? `<p style="color:#6dbf6d;font-size:13px;background:rgba(109,191,109,0.1);padding:10px 14px;">💰 Cash on Delivery — please keep ₹${total.toLocaleString('en-IN')} ready when the delivery arrives.</p>` : '')}
      <p style="margin-top:18px;color:#a09080;font-size:13px;">
        You can also track this order anytime at
        <a href="https://inkandchai.in/track/?id=${encodeURIComponent(order.razorpay_order_id || order.id)}" style="color:#c9a84c;">inkandchai.in/track</a>
      </p>
      <hr style="border:none;border-top:1px solid #2a2a2a;margin:32px 0;"/>
      <p style="color:#7a6330;font-size:11px;">Ink &amp; Chai · For support, reply to this email or message us on WhatsApp.</p>
    </div>`;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  const _adminBlock = requireAdmin(event, CORS); if (_adminBlock) return _adminBlock;
  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { id, status, tracking_id, courier_name } = body;
  if (!id || !status) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Missing id or status' }) };
  if (!VALID_STATUSES.includes(status)) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid status' }) };
  // Why the store cancelled it (admin reason picker). Optional for callers that
  // predate it; they keep the old out-of-stock message.
  const cancelReason = status === 'cancelled' ? readCancelReason(body.cancel_reason, body.cancel_note) : null;
  if (cancelReason && cancelReason.error) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: cancelReason.error }) };
  const reasonOpts = cancelReason
    ? { kind: cancelReason.kind, note: cancelReason.note, reasonLabel: cancelReason.label }
    : {};

  const byCustomer = body.cancelled_by === 'customer';
  // A customer's own words stand alone; the admin's note follows the chosen reason.
  const reasonText = !cancelReason ? '' : !cancelReason.note ? cancelReason.label : byCustomer ? cancelReason.note : `${cancelReason.label}: ${cancelReason.note}`;
  // For the owner's refund and cancel record (utils/refund-log.js). Always set,
  // so one order's reason never carries over to the next in the same run.
  refundLog.tag({ reason: reasonText });

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const { data: previousOrder, error: fetchErr } = await supabase
      .from('orders')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!previousOrder) return { statusCode: 404, headers: CORS, body: JSON.stringify({ error: 'Order not found' }) };

    // Cancelling an order that was paid online pays the customer back, so an
    // employee without “Issue refunds” cannot reach the money this way either.
    if (status === 'cancelled' && previousOrder.razorpay_payment_id && !staffMay(event, 'refunds')) {
      return { statusCode: 403, headers: CORS, body: JSON.stringify({ error: 'This order was paid online, so cancelling it sends the money back. Your login cannot issue refunds: please ask the owner.' }) };
    }

    // Payment-state labels are not valid lifecycle states for replacements.
    // Keeping them out also prevents the admin UI from losing its edit/refund
    // actions, which correctly operate while the replacement is pending.
    if (isReplacementOrder(previousOrder)
      && ['paid', 'cod_pending', 'partial_cod_pending', 'confirmed'].includes(String(status).toLowerCase())) {
      return {
        statusCode: 409,
        headers: CORS,
        body: JSON.stringify({ error: 'Replacement orders are always prepaid. Use Replacement Pending, Shipped, Out for Delivery, Delivered, Cancelled, or Refunded.' }),
      };
    }

    // First update just the status (always works regardless of migration state)
    {
      const { error: updErr } = await supabase.from('orders').update({ status }).eq('id', id);
      if (updErr) throw updErr;
    }
    // Record the reason beside it; a missing column must not undo the cancel.
    if (cancelReason && previousOrder.status !== 'cancelled') {
      const { error: rErr } = await supabase.from('orders').update({
        cancelled_at: new Date().toISOString(),
        cancellation_reason: reasonText,
        cancellation_source: byCustomer ? 'customer' : 'admin',
      }).eq('id', id);
      if (rErr) console.warn('[update-order-status] cancellation reason not saved:', rErr.message);
    }

    // "Refunded" picked by hand sends no money, so nothing else would record it.
    if (status === 'refunded' && previousOrder.status !== 'refunded') {
      await refundLog.note({ kind: 'refund', order: previousOrder, gateway: 'By hand', state: 'marked',
        how: 'Marked as refunded by hand; the website sent no money' });
    }

    let trackingUrl = '';
    let trackingWarning = null;
    // Then, if shipped, try to attach tracking info — tolerate missing columns
    // gracefully so this works even before SQL_MIGRATIONS.md has been run.
    if (status === 'shipped' && tracking_id) {
      // previousOrder, NOT order: `order` is declared in the sibling block
      // below and does not exist here, so this threw "order is not defined" and
      // took the whole request down with it — after the status had already been
      // written. previousOrder is fetched above and is guaranteed non-null by
      // the 404 check.
      trackingUrl = buildTrackingUrl({
        courier: courier_name, awb: tracking_id,
        orderNumber: previousOrder.razorpay_order_id || previousOrder.id,
      });
      const trackingPayload = {
        tracking_id,
        courier_name,
        tracking_url: trackingUrl,
        shipped_at: new Date().toISOString(),
      };
      const { error: trkErr } = await supabase.from('orders').update(trackingPayload).eq('id', id);
      if (trkErr) {
        // Likely a missing-column error — log and continue. Do NOT return early
        // here: we still need to send the WhatsApp + email notifications below.
        console.warn('Tracking columns update failed (run SQL_MIGRATIONS.md):', trkErr.message);
        trackingWarning = 'Status updated, but tracking info was NOT saved. Run the SQL migration in SQL_MIGRATIONS.md to enable tracking storage.';
      }
    }

    // Fire shipment email + WhatsApp — always runs when shipped (non-fatal if tracking save failed)
    if (status === 'shipped') {
      const { data: order } = await supabase.from('orders').select('*').eq('id', id).maybeSingle();
      if (order) {
        // Inject tracking info (in case columns don't persist yet)
        order.tracking_id   = order.tracking_id   || tracking_id;
        order.courier_name  = order.courier_name  || courier_name;
        order.tracking_url  = order.tracking_url  || trackingUrl;

        if (order.customer_email) {
          await sendEmail({
            to: order.customer_email,
            subject: `📦 Your Ink & Chai order has shipped (${order.razorpay_order_id || order.id})`,
            html: shipmentEmailHtml(order),
          });
        }

        // WhatsApp shipment notification
        if (order.customer_phone) {
          const firstName = (order.customer_name || 'there').split(' ')[0];
          const trkUrl = order.tracking_url || `https://inkandchai.in/track/?id=${encodeURIComponent(order.razorpay_order_id || order.id)}`;
          await sendWhatsApp({
            to: order.customer_phone,
            template: 'order_shipped',
            params: [firstName, order.courier_name || 'Courier', order.tracking_id || '—', trkUrl],
          });
        }
      }
    }

    // Cancel the courier shipment too, while it can still be stopped. Reported
    // back rather than thrown: the order is already cancelled at this point.
    let courierCancel = null;
    if (status === 'cancelled' && previousOrder.status !== 'cancelled' && previousOrder.tracking_id) {
      courierCancel = await cancelCourierShipment(previousOrder);
    }
    // NimbusPost: cancel the ORDER for good (v2 scope "order"), every copy of
    // it, booked or still in New -- not just the AWB, which would leave it in
    // New to be booked again (owner, 15 Nov 2026). Looked up even when our row
    // has no NimbusPost AWB: a second booking there is exactly what slipped by.
    if (status === 'cancelled' && previousOrder.status !== 'cancelled') {
      const np = await cancelNimbusOrderForGood({
        orderNumber: previousOrder.razorpay_order_id || previousOrder.id,
        awb: /xpress|xbees/i.test(String(previousOrder.courier_name || '')) ? undefined : previousOrder.tracking_id,
        reason: (cancelReason && !cancelReason.error && cancelReason.label) || 'Order cancelled by the store',
      }).catch((e) => ({ handled: false, error: e.message }));
      courierCancel = withNimbus(courierCancel, np);
    }
    if (courierCancel) await recordCourierCancel(supabase, id, courierCancel);

    // And take it off the XpressBees panel's Pending list, where the channel
    // importer leaves it bookable (unbooked rows only; see utils/xb-queue-clear).
    let xbQueue = null;
    if (status === 'cancelled' && previousOrder.status !== 'cancelled' && previousOrder.razorpay_order_id) {
      xbQueue = await clearXbQueueRows([previousOrder.razorpay_order_id]);
    }

    let refundInfo = null;
    if (status === 'cancelled' && previousOrder.status !== 'cancelled') {
      const paymentId = previousOrder.razorpay_payment_id || '';
      const alreadyRefunded = ['refunded', 'refund_pending'].includes(String(previousOrder.status || '').toLowerCase());
      const amountPaise = Number(previousOrder.amount_paise) || 0;

      // Never auto-refund an order that was RTO (returned to origin) — the
      // customer often still wants it, so refunding is a manual decision, not
      // automatic on cancel. Admin can still refund it from the refund tool.
      const wasRto = String(previousOrder.status || '').toLowerCase() === 'rto';

      // Auto-refund Razorpay-paid orders on cancellation. COD orders (no
      // payment id) have no money to return; PhonePe (id starts with OM/T) uses
      // the dedicated PhonePe refund tool, so skip those here.
      if (paymentId.startsWith('pay_') && amountPaise > 0 && !alreadyRefunded && !wasRto) {
        try {
          const refund = await issueRazorpayRefund(paymentId, amountPaise, {
            notes: { reason: 'Order cancelled by admin', order_id: previousOrder.razorpay_order_id || previousOrder.id },
            supabase,
          });
          await supabase.from('orders').update({ status: 'refunded' }).eq('id', id);
          refundInfo = { provider: 'razorpay', status: 'refunded', refund_id: refund.id, amount: amountPaise / 100 };
          const note = `💳 Refund of ₹${(amountPaise / 100).toLocaleString('en-IN')} has been initiated to your original payment method — usually reflects within 2–3 business days. Refund ID: ${refund.id}.`;
          await notifyOrderCancelled({ ...previousOrder, status: 'refunded' }, { reason: note, ...reasonOpts });
          // Refund-initiated WhatsApp + email — shared with the PhonePe flow so
          // wording/timeline is consistent. Dedup-guarded by refund_notified_at.
          await sendRefundInitiated(previousOrder, amountPaise, { supabase })
            .catch(e => console.error('razorpay refund-initiated notify:', e.message));
        } catch (err) {
          console.error('[update-order-status] Razorpay auto-refund failed:', err.message);
          // Fall back to manual: mark refund_pending + alert admin.
          await supabase.from('orders').update({ status: 'refund_pending' }).eq('id', id);
          refundInfo = { provider: 'razorpay', status: 'refund_pending', error: err.message };
          const adminEmail = process.env.ADMIN_EMAIL || 'support@inkandchai.in';
          await sendEmail({
            to: adminEmail,
            subject: `⚠ Razorpay auto-refund failed — manual refund needed (${previousOrder.razorpay_order_id || previousOrder.id})`,
            html: `<p>Auto-refund on cancel failed for <strong>${previousOrder.razorpay_order_id || previousOrder.id}</strong> (payment ${paymentId}, ₹${(amountPaise/100).toLocaleString('en-IN')}).</p><p>Error: ${err.message}</p><p>Refund manually from the Razorpay dashboard.</p>`,
          }).catch(() => {});
          await notifyOrderCancelled({ ...previousOrder, status: 'refund_pending' }, {
            ...reasonOpts,
            reason: `⏳ Your refund of ₹${(amountPaise / 100).toLocaleString('en-IN')} is being processed and will reach you within 3–5 business days.`,
          });
        }
      } else {
        await notifyOrderCancelled({ ...previousOrder, status: 'cancelled' }, {
          reason: 'Your order status was updated to cancelled.',
          ...reasonOpts,
        });
      }
    }

    const result = { success: true, tracking_url: trackingUrl || null };
    if (refundInfo) result.refund = refundInfo;
    if (trackingWarning) result.warning = trackingWarning;
    if (courierCancel && courierCancel.action !== 'none') result.courier = courierCancel;
    if (xbQueue && xbQueue.message) result.xb_queue = xbQueue;
    return { statusCode: 200, headers: CORS, body: JSON.stringify(result) };
  } catch (err) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: err.message }) };
  }
};

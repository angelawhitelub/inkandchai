/**
 * Netlify Function: cancel-unpicked-order
 * POST /.netlify/functions/cancel-unpicked-order   { order_id: <orders.id> }
 *
 * A customer cancelling a paid order (prepaid, or partial COD's advance) that
 * the courier has not picked up 7+ days after it was placed. Full refund, no
 * shipping kept. Rules: utils/unpicked-cancel.js. Steps 2-4 are
 * cancelUnpickedOrder, which the WhatsApp bot's cancel_order also runs once
 * it has matched the order to the customer's number.
 *
 *   1. Ownership (Supabase JWT, matched by email -- as cancel-order.js).
 *   2. Claim the order: cancellation_requested_at, only if still empty, so a
 *      double tap is one cancel.
 *   3. admin-not-picked-up-cancel.handleOne: courier asked live, AWB voided,
 *      order cancelled through update-order-status, which refunds.
 *   4. Outcome:
 *        cancelled          -> done; refund on its way
 *        courier says moved -> claim released; "already picked up"
 *        no courier answer / courier refused / anything else
 *                           -> left as a request; the owner is alerted and
 *                              finishes it from Not Picked Up. No money moves
 *                              on a parcel we could not stop.
 */

const { createClient } = require('@supabase/supabase-js');
const { signAdminToken } = require('./utils/admin-auth');
const { quoteUnpickedCancel, UNPICKED_DAYS } = require('./utils/unpicked-cancel');
const { readCustomerReason } = require('./utils/customer-cancel-reasons');
const refundLog = require('./utils/refund-log');
const { handleOne } = require('./admin-not-picked-up-cancel');
const { sendEmail } = require('./utils/email');
const { sendText } = require('./utils/whatsapp');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const rs = (paise) => `₹${Math.round(Number(paise || 0) / 100).toLocaleString('en-IN')}`;

// public/js/auth.js matches the start of this note to show "Cancellation received".
const NOTE = `Customer cancel: not picked up ${UNPICKED_DAYS}+ days after ordering (full refund).`;
const EARLY_NOTE = 'Customer cancel: not picked up — before shipping, while the cancellation window was open (full refund).';
const STOCK_NOTE = 'Customer cancel: not picked up — book out of stock (we sent the stock notice), cancelled from My Orders (full refund).';
const PICKUP_NOTE = 'Customer cancel: not picked up yet (booked, waiting for pickup) — cancelled on WhatsApp.';
const COD_NOTE = 'Customer cancel: not picked up yet (Cash on Delivery, nothing paid) — cancelled on WhatsApp.';
const cancelWindow = require('./utils/cancel-window');
const { xbPanelIndex, baseOrderNumber } = require('./utils/booking-guard');

async function alertOwner(order, line, { early = false, pickupPending = false, stockNotice = false, cod = false } = {}) {
  const id = order.razorpay_order_id || order.id;
  const why = cod ? 'Cash on Delivery, not picked up yet' : stockNotice ? 'book out of stock, stock notice sent' : pickupPending ? 'booked, pickup not done yet' : early ? 'before shipping, cancellation window open' : `not picked up in ${UNPICKED_DAYS}+ days`;
  const text = `⏳ ${id}: customer cancelled (${why})\n${line}\n`
    + `${order.customer_name || ''} ${order.customer_phone || ''}\n`
    + `${order.tracking_id ? `AWB ${order.courier_name || ''} ${order.tracking_id}\n` : ''}`
    + `Admin → Not Picked Up: cancel ${cod ? '' : '& refund '}it there once the courier panel is sorted.`;
  const jobs = [];
  if (process.env.STORE_OWNER_PHONE) jobs.push(sendText(process.env.STORE_OWNER_PHONE, text).catch(() => {}));
  if (process.env.STORE_OWNER_EMAIL) {
    jobs.push(sendEmail({
      to: process.env.STORE_OWNER_EMAIL,
      subject: `⏳ ${id} — customer cancel needs you (${why})`,
      html: `<pre style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap;">${text.replace(/</g, '&lt;')}</pre>`,
    }).catch(() => {}));
  }
  await Promise.all(jobs);
}

const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300);

/** How the customer could cancel, for the owner's record (utils/refund-log.js). */
function howText(order, q, where = 'WhatsApp') {
  const age = refundLog.ageText(order, new Date()) || 'after ordering';
  if (q.cod) return `Customer cancelled their Cash on Delivery order on ${where} before the courier picked it up, ${age}`;
  if (q.stockNotice) return `Customer cancelled after our out-of-stock message, ${age}`;
  if (q.pickupPending) return `Customer cancelled before the courier picked it up, ${age}`;
  if (q.early) return `Customer cancelled before it was shipped, ${age}`;
  return `Customer cancelled because the courier had still not picked it up ${age} (allowed after ${UNPICKED_DAYS} days)`;
}

/** Runs handleOne with owner rights for this one call (it cancels through update-order-status). */
function internalEvent() {
  const token = signAdminToken({ sub: 'system:customer-unpicked-cancel', role: 'owner', ttlMs: 5 * 60 * 1000 });
  return { headers: { 'x-admin-token': token } };
}

/**
 * Quote, claim, stop the parcel, cancel and refund, for an order whose owner
 * is already established (My Orders: JWT email; bot: the WhatsApp number).
 * @returns {Promise<{status:number, body:object}>}
 */
async function cancelUnpickedOrder(supabase, order, deps = {}) {
  const out = (status, body) => ({ status, body });
  // Split into several parcels (admin-split-order): a person settles it.
  const splitBlock = require('./utils/order-split').splitCancelBlock(order);
  if (splitBlock) return out(409, { error: splitBlock, reason: 'split_order' });
  let untilShipped = false;
  if (deps.untilShipped !== undefined) untilShipped = !!deps.untilShipped;
  else { try { untilShipped = await cancelWindow.untilShippedOpen(); } catch { untilShipped = false; } }
  // Told "out of stock, cancel any time" (utils/stock-notice): no waiting.
  let stockNotice = false;
  if (deps.stockNotice !== undefined) stockNotice = !!deps.stockNotice;
  else { const sn = require('./utils/stock-notice'); stockNotice = sn.told(await sn.ledgerOrEmpty(), order); }
  const q = quoteUnpickedCancel(order, Date.now(), { untilShipped, pickupPending: !!deps.pickupPending, stockNotice, anyPayment: !!deps.anyPayment, codNow: !!deps.codNow });
  if (!q.eligible) {
    return out(422, { error: q.reason === 'already_requested'
      ? 'We already have a cancellation for this order and are working on it.'
      : 'This order can no longer be cancelled here. Please refresh your orders.', reason: q.reason });
  }

  // No AWB yet (window open, stock notice, or unpaid COD): the XpressBees panel
  // may have booked it with the AWB not back yet. Ask it first; a booked row
  // means it is shipping.
  // A queued row is safe to leave: if it is booked after we cancel,
  // woo-channel cancels that AWB at once. Panel unreadable: the order still
  // carries its feed stamp, so handleOne leaves it to the owner.
  let target = order;
  if ((q.early || ((q.stockNotice || q.cod) && !String(order.tracking_id || '').trim())) && order.xpressbees_feed_at) {
    try {
      const row = (await (deps.xbPanelIndex || xbPanelIndex)()).get(baseOrderNumber(order.razorpay_order_id || order.id));
      if (row && row.state === 'booked') {
        return out(422, {
          error: 'This order has just been booked with the courier, so it can no longer be cancelled here. Please WhatsApp us and we will help.',
          reason: 'booked',
        });
      }
      target = { ...order, xpressbees_feed_at: null };
    } catch (e) {
      console.warn('[cancel-unpicked-order] XpressBees panel unreadable:', e.message);
    }
  }

  // Claim: one cancel per order, whatever happens next.
  // The reason goes AFTER the fixed words: My Orders recognises this cancel by
  // how the note starts.
  const at = new Date().toISOString();
  const why = flat(deps.reason);
  const base = q.cod ? COD_NOTE : q.pickupPending ? PICKUP_NOTE : q.stockNotice ? STOCK_NOTE : q.early ? EARLY_NOTE : NOTE;
  const { data: claimed, error: claimErr } = await supabase.from('orders')
    .update({ cancellation_requested_at: at, cancellation_request_note: (why ? `${base} Reason: ${why}` : base).slice(0, 500) })
    .eq('id', order.id).is('cancellation_requested_at', null).select('id');
  if (claimErr) {
    console.error('[cancel-unpicked-order] claim:', claimErr.message);
    return out(503, { error: 'Could not cancel this order right now. Please try again.' });
  }
  if (!claimed || !claimed.length) {
    return out(409, { error: 'We already have a cancellation for this order and are working on it.' });
  }

  const id = order.razorpay_order_id || order.id;
  let r;
  try {
    r = await refundLog.scope({ customer: true, how: howText(order, q, deps.where), reason: why }, () => (deps.handleOne || handleOne)(internalEvent(), supabase, { ...target, cancellation_requested_at: at },
      { dryRun: false, confirmManual: false, cancelReason: 'customer_request', cancelNote: why, byCustomer: true }));
  } catch (e) {
    console.error('[cancel-unpicked-order]', id, e);
    r = { outcome: 'failed', reason: e.message };
  }
  console.log('[cancel-unpicked-order]', id, r.outcome, r.reason || '');

  if (r.outcome === 'cancelled') {
    return out(200, {
      success: true, outcome: 'cancelled',
      message: q.refundPaise > 0
        ? `Order cancelled. Your full refund of ${rs(q.refundPaise)} has been started to your original payment method — banks usually take 3–7 working days to show it.`
        : 'Order cancelled. As it was Cash on Delivery, there is nothing to refund.',
    });
  }

  // The courier has it after all: not cancellable, and nothing was changed.
  if (r.outcome === 'skipped' && /courier says|moved/i.test(String(r.reason || ''))) {
    await supabase.from('orders').update({ cancellation_requested_at: null, cancellation_request_note: null })
      .eq('id', order.id).eq('cancellation_requested_at', at);
    return out(422, {
      error: 'Good news — the courier has just picked up your parcel, so it is on its way and can no longer be cancelled.',
      reason: 'moved',
    });
  }

  // Could not stop the parcel on our own: the owner finishes it.
  await (deps.alertOwner || alertOwner)(order, `${r.outcome}: ${r.reason || 'no reason given'}${why ? `\nCustomer's reason: ${why}` : ''}`, { early: !!q.early, pickupPending: !!q.pickupPending, stockNotice: !!q.stockNotice, cod: !!q.cod });
  return out(202, {
    success: true, outcome: 'requested',
    message: q.refundPaise > 0
      ? `We've received your cancellation. We couldn't confirm with the courier just now, so our team will stop the parcel and send your full refund of ${rs(q.refundPaise)} within 24 hours. You don't need to do anything else.`
      : "We've received your cancellation. We couldn't confirm with the courier just now, so our team will stop the parcel within 24 hours. As it was Cash on Delivery, there is nothing to pay or refund.",
  });
}

exports.handler = async (event = {}, context, deps = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

  const supabase = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const token = String(event.headers?.authorization || event.headers?.Authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json(401, { error: 'Not authenticated' });
  let userEmail;
  try {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user?.email) throw new Error('Invalid token');
    userEmail = user.email.toLowerCase();
  } catch {
    return json(401, { error: 'Invalid or expired session. Please sign in again.' });
  }

  let body;
  try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  if (!body.order_id) return json(400, { error: 'Missing order_id' });
  const why = readCustomerReason(body);
  if (why.error) return json(400, { error: why.error });

  const { data: order, error } = await supabase.from('orders').select('*').eq('id', body.order_id).maybeSingle();
  if (error || !order) return json(404, { error: 'Order not found' });
  if (String(order.customer_email || '').toLowerCase() !== userEmail) {
    return json(403, { error: 'You do not have permission to cancel this order' });
  }

  // anyPayment: a booked COD order not picked up 7+ days is cancellable too (28 Nov 2026).
  const out = await cancelUnpickedOrder(supabase, order, { anyPayment: true, reason: why.text, ...deps });
  return json(out.status, out.body);
};

exports.cancelUnpickedOrder = cancelUnpickedOrder;

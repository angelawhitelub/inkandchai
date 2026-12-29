/**
 * Netlify Function: process-return
 * POST /.netlify/functions/process-return
 *
 * Admin endpoint — create a NimbusPost reverse pickup for a return request, or
 * an XpressBees one with { action: 'xpressbees' } (utils/xpressbees-reverse).
 *
 * Pickup:      customer's delivery address
 * Destination: 2969, Kucha Mai Dass, Sitaram Bazar, Delhi - 110006
 *
 * Required env vars:
 *   NIMBUSPOST_EMAIL
 *   NIMBUSPOST_PASSWORD
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_KEY
 *   ADMIN_SECRET
 *
 * Body: { return_request_id: "uuid" }
 *       OR { order_display_id: "IC-..." } to look up by order ID
 */

const { createClient } = require('@supabase/supabase-js');
const refundLog = require('./utils/refund-log');
const { sendWhatsApp } = require('./utils/whatsapp');
const { sendEmail } = require('./utils/email');
const { requireAdmin } = require('./utils/admin-auth');
const { cancelReturn, notifyReturnCancelled } = require('./utils/return-cancel');
const { sanitizeOrderId, orderIdFilter } = require('./utils/order-id-filter');
const { bookReverseForReturn } = require('./utils/xpressbees-reverse');

const NP_BASE = 'https://api.nimbuspost.com/v1';
const STORE_NAME = 'Ink and Chai';

// ── Our warehouse / return destination ────────────────────────────────────
const RETURN_ADDRESS = {
  name:    'Ink and Chai',
  address: '2969, Kucha Mai Dass, Sitaram Bazar',
  city:    'Delhi',
  state:   'Delhi',
  pincode: '110006',
  phone:   '9999999999', // fallback — NimbusPost requires a phone
};

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
  'Content-Type': 'application/json',
};

// ── Address parser ─────────────────────────────────────────────────────────
const { pickPincode } = require('./utils/np-normalize');
function parseAddress(addr) {
  if (!addr) return { addr1: '', city: '', state: '', pincode: '' };
  const parts = addr.split(',').map(p => p.trim()).filter(Boolean);

  // Same pincode rule as every other courier path (utils/np-normalize
  // pickPincode): two different codes in one address are resolved by the state
  // it names, or left blank so the booking fails instead of misrouting.
  const pincode = pickPincode(addr).pincode;
  for (let i = parts.length - 1; pincode && i >= 0; i--) {
    const m = parts[i].match(new RegExp('\\b' + pincode + '\\b'));
    if (m) {
      const cleaned = parts[i].replace(m[0], '').replace(/[-–\s]+$/, '').trim();
      if (cleaned) parts[i] = cleaned; else parts.splice(i, 1);
      break;
    }
  }

  const n = parts.length;
  const state = n >= 1 ? parts[n - 1] : '';
  const city  = n >= 2 ? parts[n - 2] : state;
  const addr1 = n >= 3 ? parts.slice(0, n - 2).join(', ') : (parts[0] || '');
  // "14, Clock Tower Pune, ...": couriers refuse a street of "14", so the next part goes with it.
  const street = addr1.length < 5 && city && city !== addr1 ? [addr1, city].filter(Boolean).join(', ') : addr1;
  return { addr1: street || city, city, state, pincode };
}

// ── NimbusPost helpers ─────────────────────────────────────────────────────
async function npFetch(path, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${NP_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  try { data = await res.json(); } catch { data = {}; }
  return { ok: res.ok, status: res.status, data };
}

async function npAuthenticate() {
  const email = process.env.NIMBUSPOST_EMAIL;
  const password = process.env.NIMBUSPOST_PASSWORD;
  if (!email || !password) throw new Error('NIMBUSPOST_EMAIL / NIMBUSPOST_PASSWORD env vars not set');

  const { ok, data } = await npFetch('/users/login', {
    method: 'POST',
    body: { email, password },
  });
  const token = data.data || data.token;
  if (!ok || !token) throw new Error(`NimbusPost auth failed: ${JSON.stringify(data)}`);
  return token;
}

// ── Customer notifications ───────────────────────────────────────────────────
function firstName(name) {
  return (name || 'there').trim().split(/\s+/)[0] || 'there';
}

function approvedEmailHtml(ret) {
  const oid = ret.order_display_id || ret.order_id || '';
  return `<div style="font-family:Georgia,serif;color:#3a2f25;max-width:520px;margin:0 auto;">
    <h2 style="color:#8a6a1f;">Your return has been approved ✓</h2>
    <p>Hi ${firstName(ret.customer_name)},</p>
    <p>Good news — your return request for order <strong>${oid}</strong> has been approved.</p>
    <p>We're arranging a courier pickup from your address. You'll receive another message with the
       courier name and tracking ID once the pickup is scheduled. Please keep the books packed and ready.</p>
    <p style="color:#6f6255;font-size:13px;">Thank you,<br>${STORE_NAME}</p>
  </div>`;
}

function pickupEmailHtml(ret, awb, courier) {
  const oid = ret.order_display_id || ret.order_id || '';
  const courierLine = courier ? ` by <strong>${courier}</strong>` : '';
  return `<div style="font-family:Georgia,serif;color:#3a2f25;max-width:520px;margin:0 auto;">
    <h2 style="color:#8a6a1f;">Return pickup scheduled 🚚</h2>
    <p>Hi ${firstName(ret.customer_name)},</p>
    <p>Your return for order <strong>${oid}</strong> has been scheduled for pickup${courierLine}.</p>
    ${awb ? `<p><strong>Tracking ID:</strong> ${awb}</p>` : ''}
    <p>Please <strong>keep the books packed</strong> and hand them over to the courier partner when they
       arrive to collect the parcel.</p>
    <p style="color:#6f6255;font-size:13px;">Thank you,<br>${STORE_NAME}</p>
  </div>`;
}

// Best-effort: email + WhatsApp. Never throws (notifications must not block the flow).
async function notifyApproved(ret) {
  try {
    if (ret.customer_email) {
      await sendEmail({
        to: ret.customer_email,
        subject: `Your return has been approved (${ret.order_display_id || ret.order_id})`,
        html: approvedEmailHtml(ret),
      });
    }
    if (ret.customer_phone) {
      await sendWhatsApp({
        to: ret.customer_phone,
        template: 'return_approved',
        params: [firstName(ret.customer_name), String(ret.order_display_id || ret.order_id || '')],
      });
    }
  } catch (e) { console.error('notifyApproved failed:', e.message); }
}

async function notifyPickupScheduled(ret, awb, courier) {
  const oid = ret.order_display_id || ret.order_id || '';
  const result = { email: null, whatsapp: null };
  // Email and WhatsApp are attempted independently — a failure in one must not
  // suppress the other, and the outcome of each is returned so the caller can
  // surface it (instead of the previous silent try/catch that hid Meta errors).
  if (ret.customer_email) {
    try {
      await sendEmail({
        to: ret.customer_email,
        subject: `Return pickup scheduled (${oid})`,
        html: pickupEmailHtml(ret, awb, courier),
      });
      result.email = { ok: true, to: ret.customer_email };
    } catch (e) {
      console.error('notifyPickupScheduled email failed:', e.message);
      result.email = { ok: false, error: e.message };
    }
  } else {
    result.email = { ok: false, skipped: 'no email on record' };
  }

  if (ret.customer_phone) {
    const wa = await sendWhatsApp({
      to: ret.customer_phone,
      template: 'return_pickup_scheduled',
      params: [
        firstName(ret.customer_name),
        String(oid),
        courier || 'our courier partner',
        String(awb || ''),
      ],
    });
    result.whatsapp = wa?.ok
      ? { ok: true, to: ret.customer_phone }
      : { ok: false, to: ret.customer_phone, error: wa?.data?.error?.message || wa?.error || `status ${wa?.status || '?'}` };
  } else {
    result.whatsapp = { ok: false, skipped: 'no phone on record' };
  }

  console.log(`[process-return] notify ${oid}: email=${JSON.stringify(result.email)} whatsapp=${JSON.stringify(result.whatsapp)}`);
  return result;
}

/**
 * Update a return request without caring whether the optional bookkeeping
 * columns have been added yet. PostgREST names the offending column when it
 * does not exist, so drop that key and retry rather than losing the whole
 * write — a courier push that failed must still be recorded even on a database
 * that has not run sql/return_requests_push_error.sql.
 */
async function softUpdate(supabase, id, patch) {
  const fields = { ...patch };
  for (let attempt = 0; attempt < 6; attempt++) {
    const { error } = await supabase.from('return_requests').update(fields).eq('id', id);
    if (!error) return { ok: true, dropped: Object.keys(patch).filter(k => !(k in fields)) };
    // Longest match wins: "last_push_error" is a prefix of "last_push_error_at",
    // so a plain find() would drop the wrong column and never converge.
    const msg = error.message || '';
    const missing = Object.keys(fields)
      .filter(k => msg.includes(k))
      .sort((a, b) => b.length - a.length)[0];
    if (!missing) return { ok: false, error: error.message };
    delete fields[missing];
    if (!Object.keys(fields).length) return { ok: false, error: error.message };
  }
  return { ok: false, error: 'too many unknown columns' };
}

/**
 * Tell the customer their return is approved, at most once.
 *
 * The approved email/WhatsApp promises a follow-up with the courier and
 * tracking ID, which notifyPickupScheduled sends later — so this is honest even
 * when the courier push has just failed and a human has to retry it.
 */
async function notifyApprovedOnce(supabase, ret) {
  if (ret.approved_notified_at) return { sent: false, reason: 'already notified' };
  await notifyApproved(ret);
  const stamped = await softUpdate(supabase, ret.id, { approved_notified_at: new Date().toISOString() });
  // No column yet = we cannot remember, so say so rather than implying we can.
  return { sent: true, deduped: stamped.ok };
}

/**
 * NimbusPost would not take the reverse order — a low wallet balance, no
 * reverse-capable courier for the pincode, an API outage.
 *
 * This is NOT a failure of the return. The request is already in the Returns
 * panel as "approved"; the only thing missing is the courier booking, which a
 * human can retry once the cause is fixed. Previously this threw, the admin saw
 * "Could not create return", and nothing recorded why — while the customer, who
 * had asked for a return and been approved, heard nothing at all.
 *
 * So: keep the request, record why the push failed, tell the customer their
 * return is approved and a pickup is being arranged, and answer 200 with the
 * gateway's own words so the admin knows exactly what to fix.
 */
async function pushFailed(supabase, ret, reason, { quiet = false } = {}) {
  const detail = String(reason || 'unknown error').slice(0, 500);
  await softUpdate(supabase, ret.id, {
    last_push_error:    detail,
    last_push_error_at: new Date().toISOString(),
  });
  // quiet: the automatic pickup (auto-return-pickup-background) tries the next
  // courier and tells the customer itself. Without approved_notified_at each
  // refusal used to send another "return approved" with no pickup behind it.
  const notify = quiet ? { sent: false, reason: 'quiet' } : await notifyApprovedOnce(supabase, ret);
  console.error(`[process-return] push failed for ${ret.order_display_id || ret.id}: ${detail}`);
  return { statusCode: 200, headers: CORS, body: JSON.stringify({
    success:  true,
    pushed:   false,
    status:   ret.status || 'approved',
    return_request_id: ret.id,
    np_error: detail,
    notified: notify.sent,
    message:  'Return saved in the Returns panel as approved'
      + (notify.sent ? ' and the customer has been told a pickup is being arranged.' : '.')
      + ' The courier booking did NOT go through: ' + detail
      + ' Fix that, then push this return again from the Returns tab.',
  }) };
}

// ── Handler ────────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: 'POST only' }) };

  const _adminBlock = requireAdmin(event, CORS); if (_adminBlock) return _adminBlock;
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  let { return_request_id } = body;
  const { order_display_id, action } = body;
  if (!return_request_id && !order_display_id) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'return_request_id or order_display_id required' }) };
  }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    let ret;
    if (return_request_id) {
      // Customer-initiated flow: fetch the existing return request by id.
      const { data, error: retErr } = await supabase
        .from('return_requests').select('*').eq('id', return_request_id).maybeSingle();
      if (retErr) throw retErr;
      ret = data;
    } else {
      // ── Admin-initiated return for a specific order ─────────────────────────
      // No customer request needed. Look the order up, reuse an existing return
      // request if one exists, otherwise synthesize one (pre-approved) from the
      // order so the reverse-pickup logic below runs unchanged. displayId is
      // sanitized to [A-Za-z0-9-] before it goes into the PostgREST .or() filter.
      const displayId = sanitizeOrderId(order_display_id);
      if (!displayId) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid order id' }) };
      const { data: order, error: ordErr } = await supabase
        .from('orders').select('*')
        .or(orderIdFilter(displayId))
        .maybeSingle();
      if (ordErr) throw ordErr;
      if (!order) return { statusCode: 404, headers: CORS, body: JSON.stringify({ error: `Order not found: ${displayId}` }) };

      const { data: existing } = await supabase
        .from('return_requests').select('*').eq('order_id', order.id).maybeSingle();
      if (existing?.status === 'cancelled') {
        // Checked here because the pre-approve below would quietly reopen it,
        // with its refund already stopped.
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'The return on this order was cancelled, so it cannot be restarted from here.' }) };
      }
      if (existing) {
        ret = existing;
      } else {
        const { data: created, error: cErr } = await supabase.from('return_requests').insert({
          order_id:         order.id,
          order_display_id: order.razorpay_order_id || order.id,
          customer_name:    order.customer_name    || '',
          customer_email:   order.customer_email   || '',
          customer_phone:   order.customer_phone   || '',
          customer_address: order.customer_address || '',
          items:            order.cart_items       || [],
          amount_paise:     order.amount_paise      || 0,
          reason:           'Admin-initiated return',
          status:           'approved',   // admin-initiated = pre-approved
        }).select('*').single();
        if (cErr) throw cErr;
        ret = created;
      }
      return_request_id = ret.id;
      // Pre-approve so the reverse-pickup guard passes (unless already pushed).
      const alreadyPushed = ret.awb || ret.status === 'pushed_to_nimbus' || ret.status === 'pickup_scheduled';
      if (!alreadyPushed && ret.status !== 'approved') {
        await supabase.from('return_requests').update({ status: 'approved' }).eq('id', ret.id);
        ret.status = 'approved';
      }
    }

    if (!ret) return { statusCode: 404, headers: CORS, body: JSON.stringify({ error: 'Return request not found' }) };

    if (action === 'cancel') {
      const out = await cancelReturn(supabase, ret, { force: body.force === true });
      console.log(`[process-return] cancel ${ret.order_display_id || ret.id}: ${out.ok ? 'done' : 'refused'}: ${out.message}`);
      const { ok, http, message, ...rest } = out;
      if (!ok) return { statusCode: http, headers: CORS, body: JSON.stringify({ error: message, ...rest }) };
      const notify_detail = await notifyReturnCancelled(ret);
      return { statusCode: http, headers: CORS, body: JSON.stringify({ success: true, message, notify_detail, ...rest }) };
    }
    if (ret.status === 'cancelled') {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'This return was cancelled.' }) };
    }

    // "The product matches its description" (utils/return-description). A dry
    // run only says what the check finds; the real one closes the return, takes
    // a booked pickup off the courier first, and tells the customer why.
    if (action === 'reject_description') {
      const RD = require('./utils/return-description');
      if (ret.status === 'rejected') return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: 'This return is already rejected.' }) };
      if (ret.return_delivered_at || ret.refunded_at || ['refunding', 'refunded', 'completed', 'wallet_issued', 'manual_refund_pending'].includes(ret.refund_status)) {
        return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: 'The books are already back or the refund has been made, so this return cannot be rejected.' }) };
      }
      const { data: ord } = await supabase.from('orders').select('*').eq('id', ret.order_id).maybeSingle();
      const found = ord ? await RD.check(supabase, { order: ord, items: ret.items, reason: ret.reason }, { anyDate: true }) : null;
      // Language lines were wrong on some pages until 30 Dec 2026: never quote
      // one to a customer who bought before that.
      const old = !(Date.parse(ord && ord.created_at) >= Date.parse(RD.SINCE));
      const says = (found ? found.says : []).filter((s) => !(old && /^Language:/.test(s)));
      if (body.dry_run !== false) {
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, dry_run: true, fits: !!found, page_says: found ? found.says : [], quoted: says, bought_before_rule: old, message: RD.refusalText(says) }) };
      }
      if (ret.awb || ['pickup_scheduled', 'pushed_to_nimbus'].includes(ret.status)) {
        const out = await cancelReturn(supabase, ret, { force: body.force === true });
        if (!out.ok) return { statusCode: out.http, headers: CORS, body: JSON.stringify({ error: out.message, can_force: out.can_force }) };
      }
      const { error: rejErr } = await supabase.from('return_requests').update({ status: 'rejected', reason: RD.noteFor(ret.reason, says) }).eq('id', ret.id);
      if (rejErr) throw rejErr;
      const mail = await RD.notifyRefused(ret, says);
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, status: 'rejected', message: RD.refusalText(says), emailed: mail.ok }) };
    }

    // Handle status updates (approve/reject without creating pickup)
    if (action === 'reject') {
      await supabase.from('return_requests').update({ status: 'rejected' }).eq('id', return_request_id);
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, status: 'rejected' }) };
    }

    if (action === 'approve') {
      await supabase.from('return_requests').update({ status: 'approved' }).eq('id', return_request_id);
      const n = await notifyApprovedOnce(supabase, ret);
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, status: 'approved', notified: n.sent }) };
    }

    refundLog.tag({ how: 'Refund for a returned order', reason: ret.reason });   // utils/refund-log.js

    // Owner marks a MANUAL refund (COD-UPI payout, or a PhonePe/other refund done
    // by hand) as paid — closes out the return. Only valid for a manual state.
    if (action === 'mark_refunded') {
      const manualStates = ['manual_payout_pending', 'manual_refund_pending'];
      if (!manualStates.includes(ret.refund_status)) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Refund is "${ret.refund_status || 'not set'}", not a manual payout — nothing to mark.` }) };
      }
      await supabase.from('return_requests').update({
        refund_status: 'refunded',
        refunded_at:   new Date().toISOString(),
      }).eq('id', return_request_id);
      await refundLog.note({ kind: 'refund', order: { id: ret.order_id, razorpay_order_id: ret.order_display_id }, amount: ret.refund_amount_paise,
        gateway: ret.refund_status === 'manual_payout_pending' ? 'UPI, by hand' : 'By hand', state: 'marked', how: 'Refund for a returned order, marked as paid by hand' });
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, refund_status: 'refunded' }) };
    }

    // Owner pays a received prepaid return back through PhonePe (the same
    // helper the return-received job now uses). For rows parked on
    // manual_refund_pending: the backlog from before 20 Nov 2026, and any
    // automatic attempt PhonePe refused.
    if (action === 'refund_phonepe') {
      if (ret.refund_status !== 'manual_refund_pending') {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Refund is "${ret.refund_status || 'not set'}", not waiting for a manual refund.` }) };
      }
      if (!(ret.refund_method === 'original' && ret.payment_type === 'prepaid')) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Only a prepaid return refunded to the original payment can be paid here.' }) };
      }
      if (!ret.return_delivered_at) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'The returned parcel has not been tracked back to us yet.' }) };
      }
      // "Refund all received" pays many at once, so it takes the same
      // double-payment checks as the automatic refund.
      if (body.checked === true) {
        const { data: o } = await supabase.from('orders').select('*').eq('id', ret.order_id).maybeSingle();
        const blocker = await require('./utils/return-auto-refund').autoPayBlocker(supabase, ret, o);
        if (blocker) return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: `Left for you to check: ${blocker}.` }) };
      }
      const claim = await supabase.from('return_requests').update({ refund_status: 'refunding' })
        .eq('id', ret.id).eq('refund_status', 'manual_refund_pending').select('id');
      if (claim.error || !claim.data || !claim.data.length) {
        return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: 'This refund is already being handled.' }) };
      }
      const { data: order } = await supabase.from('orders').select('*').eq('id', ret.order_id).maybeSingle();
      // Razorpay payment: same button, paid through Razorpay (owner OK, 5 Dec 2026).
      const payId = String(order?.razorpay_payment_id || '');
      if (payId.startsWith('pay_')) {
        const amountPaise = Number(ret.refund_amount_paise) || Number(order?.amount_paise) || 0;
        try {
          const { issueRazorpayRefund } = require('./utils/razorpay-refund');
          const r = await issueRazorpayRefund(payId, amountPaise, { notes: { reason: 'customer_return', return_request_id: String(ret.id), order: String(ret.order_display_id || ret.order_id) }, supabase });
          await supabase.from('return_requests').update({ refund_status: 'refunded', refunded_at: new Date().toISOString(), refund_ref: r?.id || null }).eq('id', ret.id);
          console.log(`[process-return] refund_razorpay ${ret.order_display_id || ret.id}: paid ${r?.id}`);
          return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, refund_status: 'refunded', refund_ref: r?.id || null, state: r?.status || null }) };
        } catch (e) {
          await supabase.from('return_requests').update({ refund_status: 'manual_refund_pending' }).eq('id', ret.id).eq('refund_status', 'refunding');
          return { statusCode: 502, headers: CORS, body: JSON.stringify({ error: e.message }) };
        }
      }
      const { payReturnByPhonePe } = require('./utils/return-auto-refund');
      const out = await payReturnByPhonePe(supabase, ret, order);
      console.log(`[process-return] refund_phonepe ${ret.order_display_id || ret.id}: ${out.ok ? 'paid ' + out.refundRef : 'refused: ' + out.error}`);
      if (!out.ok) return { statusCode: 502, headers: CORS, body: JSON.stringify({ error: out.error }) };
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, refund_status: 'refunded', refund_ref: out.refundRef, state: out.state }) };
    }

    // The books of an online-paid return are here, but no courier scan will ever
    // say so (India Post, or the customer posted them): the same automatic refund
    // as a scan gives, with the same double-payment checks. Owner, 29 Dec 2026.
    if (action === 'mark_received') {
      if (!(ret.refund_method === 'original' && ret.payment_type === 'prepaid')) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Only an online-paid return refunded to the original payment can be marked received here.' }) };
      }
      if (!['approved', 'pushed_to_nimbus', 'pickup_scheduled'].includes(String(ret.status || '').toLowerCase())) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `This return is "${ret.status}". Approve it first.` }) };
      }
      if (ret.refund_status !== 'awaiting_return_delivery') {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Refund is "${ret.refund_status || 'not set'}", not waiting for the return.` }) };
      }
      const out = await require('./utils/return-auto-refund').settleReceivedReturn(supabase, ret);
      if (out.claimed === false) return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: 'This refund is already being handled.' }) };
      console.log(`[process-return] mark_received ${ret.order_display_id || ret.id}: ${out.refunded ? 'paid ' + out.refundId : out.reason || out.error || 'held'}`);
      if (out.error) return { statusCode: 502, headers: CORS, body: JSON.stringify({ error: `Marked received, but the refund did not go through: ${out.error}` }) };
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, refunded: !!out.refunded, refund_status: out.refunded ? 'refunded' : 'manual_refund_pending', refund_ref: out.refundId || null, reason: out.reason || null }) };
    }

    // Owner confirms a store-credit return has reached us and issues the credit.
    // For returns with no courier tracking (India Post, customer posts), where
    // the hourly scan job can never fire. Same minting + email as the scans
    // (utils/return-auto-refund issueReturnWallet). Owner, 27 Nov 2026.
    if (action === 'issue_wallet') {
      if (ret.refund_method !== 'wallet') {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'This return is not refunded as store credit.' }) };
      }
      if (['rejected', 'cancelled'].includes(String(ret.status || '').toLowerCase())) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `This return is ${ret.status}; no credit is due.` }) };
      }
      if (ret.refund_status !== 'awaiting_return_delivery') {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Refund is "${ret.refund_status || 'not set'}", not waiting for the return.` }) };
      }
      const claim = await supabase.from('return_requests').update({ refund_status: 'refunding' })
        .eq('id', ret.id).eq('refund_status', 'awaiting_return_delivery').select('id');
      if (claim.error || !claim.data || !claim.data.length) {
        return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: 'This return is already being credited.' }) };
      }
      const { data: order } = await supabase.from('orders').select('*').eq('id', ret.order_id).maybeSingle();
      const { issueReturnWallet } = require('./utils/return-auto-refund');
      const out = await issueReturnWallet(supabase, ret, order, { atPickup: false });
      console.log(`[process-return] issue_wallet ${ret.order_display_id || ret.id}: ${out.refunded ? out.code : 'failed: ' + out.error}`);
      if (!out.refunded) return { statusCode: 502, headers: CORS, body: JSON.stringify({ error: out.error || 'Store credit failed' }) };
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, refund_status: 'wallet_issued', wallet_code: out.code, value_paise: out.value_paise }) };
    }

    // Manually attach a tracking ID + courier (when you ship the return yourself,
    // outside NimbusPost) and notify the customer to hand over the books.
    if (action === 'add_tracking') {
      const awb = String(body.awb || body.tracking_id || '').trim();
      const courierName = String(body.courier_name || '').trim();
      if (!awb) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Tracking ID (awb) required' }) };
      }
      await supabase.from('return_requests').update({
        status:       'pickup_scheduled',
        awb,
        courier_name: courierName || null,
        processed_at: new Date().toISOString(),
      }).eq('id', return_request_id);
      // Tracking saved for the previous AWB is not this parcel's.
      if (ret.awb && String(ret.awb).trim() !== awb) {
        await softUpdate(supabase, return_request_id, {
          tracking_status: null, tracking_last_scan: null, tracking_last_scan_at: null,
          tracking_checked_at: null, tracking_events: null, return_delivered_at: null, delivered_alerted_at: null,
        });
      }
      await notifyPickupScheduled(ret, awb, courierName);
      return { statusCode: 200, headers: CORS, body: JSON.stringify({
        success: true, status: 'pickup_scheduled', awb, courier_name: courierName, notified: true,
      }) };
    }

    // Reverse pickups MUST go through the Partners /v1/shipments API. The seller-
    // panel Orders API (ship.nimbuspost.com/api/orders/create) silently ignores
    // every reverse-marker field and always creates a FORWARD order (confirmed
    // in the NP panel — the pushed order showed a "Ship" button, not reverse).
    // /v1/shipments with payment_type='reverse' is the only endpoint that
    // produces a true reverse order. We first query serviceability to pick a
    // reverse-capable courier for the customer's pincode, then create the
    // shipment with that courier so it doesn't auto-cancel.
    if (ret.status !== 'approved') {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Approve this return before booking a reverse pickup.' }) };
    }
    if (ret.awb || ret.status === 'pushed_to_nimbus' || ret.status === 'pickup_scheduled') {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: ret.awb ? `Already pushed. AWB: ${ret.awb}` : 'This return has already been pushed to NimbusPost.' }) };
    }

    // Parse customer address (pickup location)
    const { addr1, city, state, pincode } = parseAddress(ret.customer_address || '');
    if (!pincode) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Cannot parse pincode from customer address: "${ret.customer_address}"` }) };
    }

    // ── XpressBees reverse pickup ("Auto Pickup (XpressBees)") ────────────────
    // Same guards as NimbusPost above (approved, not already booked), same
    // record and the same customer notice; only the courier differs. A
    // rejection goes through pushFailed, so the return stays approved with the
    // reason recorded, exactly like a failed NimbusPost push.
    if (action === 'xpressbees') {
      let booked;
      try {
        booked = await bookReverseForReturn(ret, { addr1, city, state, pincode });
      } catch (e) {
        return pushFailed(supabase, ret, `XpressBees rejected the reverse pickup — ${e.message}`, { quiet: !!body.quiet_on_fail });
      }
      const shipment = booked.shipment || {};
      const awb = String(shipment.awb_number);
      const courierName = 'XpressBees';
      await supabase.from('return_requests').update({
        status:       'pickup_scheduled',
        awb,
        courier_name: courierName,
        processed_at: new Date().toISOString(),
      }).eq('id', return_request_id);
      console.log(`[process-return] XpressBees reverse ${awb} for ${ret.order_display_id || ret.id} (category ${booked.category})`);
      const notify = await notifyPickupScheduled(ret, awb, courierName);
      return { statusCode: 200, headers: CORS, body: JSON.stringify({
        success: true,
        pushed: true,
        awb,
        courier_name: courierName,
        xb_courier: shipment.courier_name || 'Express Reverse',
        label: shipment.label || null,
        category: booked.category,
        status: 'pickup_scheduled',
        message: `XpressBees reverse pickup booked (AWB ${awb}) from pincode ${pincode}.`,
        notified: !!(notify && (notify.email?.ok || notify.whatsapp?.ok)),
        notify_detail: notify,
        pickup_from: `${ret.customer_name} — ${ret.customer_address}`,
        pickup_to: '2969, Kucha Mai Dass, Sitaram Bazar, Delhi - 110006',
      }) };
    }

    // Reverse order number shown in the NimbusPost panel.
    const orderNumber = `R-RET-${String(ret.order_display_id || ret.order_id).replace(/^IC-/, '')}`.slice(0, 20);

    // ── Reverse SHIPMENT with auto-pickup (assigns an AWB now) ────────────────
    const token = await npAuthenticate();
    const cartItems = Array.isArray(ret.items) ? ret.items : [];
    const products  = cartItems.length
      ? cartItems.map(i => ({ name: i.title || 'Book', sku: i.sku || '', qty: i.qty || 1, price: i.price || 0 }))
      : [{ name: 'Book', sku: '', qty: 1, price: ret.amount_paise ? Math.round(ret.amount_paise / 100) : 0 }];
    const phone = (ret.customer_phone || '9999999999').replace(/\D/g, '').slice(-10);

    // ── Create the reverse order (lands as "New", no AWB) ─────────────────────
    // Why the "pickup pincode not available" errors kept happening:
    //   /v1/shipments ALWAYS validates courier serviceability at create time,
    //   even with request_auto_pickup:'no'. With NO courier_id, NimbusPost
    //   auto-picks its default *forward* couriers (Delhivery 218/370, Amazon
    //   387, Xpressbees 14) — none of which do reverse pickup — so every one
    //   reports "Pickup pincode not available" (the customer's pincode).
    //
    // Fix: query serviceability with payment_type:'reverse' (origin = customer,
    //   destination = warehouse) to get a REVERSE-CAPABLE courier (the "Delhivery
    //   Reverse QC" style service the panel's Ship modal offers), and pass its
    //   courier_id. Keep request_auto_pickup:'no' so it lands as "New" without
    //   scheduling a pickup (which is what auto-cancelled orders before). Single
    //   create — no retry loop (the loop only spawned duplicates because
    //   auto-pickup made NP create-then-cancel each attempt).
    const orderAmountRs = ret.amount_paise ? Math.round(ret.amount_paise / 100) : 0;

    const svcBody = {
      origin: pincode,                       // customer's pincode (reverse pickup point)
      destination: RETURN_ADDRESS.pincode,   // our warehouse (reverse delivery point)
      payment_type: 'reverse',
      order_amount: orderAmountRs,
      weight: 400,                           // grams, integer
    };
    const { ok: svcOk, data: svcData } = await npFetch('/courier/serviceability', {
      method: 'POST', token, body: svcBody,
    });
    const svcList = Array.isArray(svcData?.data) ? svcData.data
                  : Array.isArray(svcData) ? svcData : [];
    // Prefer couriers explicitly flagged reverse-capable; otherwise trust the
    // list (the serviceability query already asked for payment_type:reverse).
    const reverseCouriers = svcList.filter(c => {
      const rev = c.reverse === true || c.reverse_serviceable === true
               || c.reverse === 1 || c.reverse_serviceable === 1
               || /reverse/i.test(String(c.courier_name || c.name || c.type || ''));
      return rev && c.is_serviceable !== false;
    });
    const chosen = reverseCouriers[0] || svcList[0] || null;
    const reverseCourierId = chosen ? (chosen.courier_id ?? chosen.id ?? null) : null;

    if (!svcOk || !reverseCourierId) {
      return pushFailed(supabase, ret,
        `no reverse-capable courier services pickup from pincode ${pincode} `
        + `(NimbusPost offers only forward couriers there, which decline reverse pickup). `
        + `Clone the original order as reverse in the NimbusPost panel, then add the AWB here. `
        + `NP serviceability: ${JSON.stringify(svcData).slice(0, 300)}`, { quiet: !!body.quiet_on_fail });
    }
    console.log(`[process-return] pincode=${pincode} → reverse courier ${chosen.courier_name || chosen.name} (id=${reverseCourierId})`);

    const payload = {
      order_number: orderNumber,
      payment_type: 'reverse',
      order_amount: orderAmountRs,
      package_weight: 300, package_length: 20, package_height: 3, package_breadth: 15,
      request_auto_pickup: 'no',      // ← land as "New"; ship (assign AWB) later
      courier_id: reverseCourierId,   // ← reverse-capable courier (not a forward default)
      consignee: { name: ret.customer_name || 'Customer', address: addr1, address_2: '', city, state, pincode, phone },
      pickup: {
        warehouse_name: process.env.NIMBUSPOST_WAREHOUSE_NAME || 'Office',
        name: RETURN_ADDRESS.name, address: RETURN_ADDRESS.address, address_2: '',
        city: RETURN_ADDRESS.city, state: RETURN_ADDRESS.state, pincode: RETURN_ADDRESS.pincode,
        phone: process.env.RETURN_PHONE || process.env.BUSINESS_PHONE || RETURN_ADDRESS.phone,
      },
      order_items: products,
      tags: `return, ${String(ret.reason || 'customer return').slice(0, 150)}`,
    };

    const { ok, data: npData } = await npFetch('/shipments', { method: 'POST', token, body: payload });
    if (!ok || npData.status === false) {
      return pushFailed(supabase, ret, `NimbusPost rejected the reverse order — ${npData && npData.message ? npData.message : JSON.stringify(npData)}`, { quiet: !!body.quiet_on_fail });
    }

    const shipment = npData.data && typeof npData.data === 'object' ? npData.data : npData;
    const awb = shipment.awb_number || shipment.awb || shipment.tracking_number || null;
    const courierId = shipment.courier_id || reverseCourierId || null;
    let courierName = shipment.courier_name || chosen.courier_name || chosen.name || 'NimbusPost';

    await supabase.from('return_requests').update({
      status:       awb ? 'pickup_scheduled' : 'pushed_to_nimbus',
      awb,
      courier_name: courierName,
      processed_at: new Date().toISOString(),
    }).eq('id', return_request_id);

    const notify = awb ? await notifyPickupScheduled(ret, awb, courierName) : null;

    return { statusCode: 200, headers: CORS, body: JSON.stringify({
      success: true,
      awb,
      courier_name: courierName,
      courier_id: courierId,
      status: awb ? 'pickup_scheduled' : 'pushed_to_nimbus',
      message: awb
        ? `Reverse pickup scheduled with ${courierName} (services pincode ${pincode}).`
        : `Reverse order created in NimbusPost as "New" (order ${orderNumber}). Open it in the panel and hit Ship to assign the reverse courier & AWB.`,
      notified: !!(notify && (notify.email?.ok || notify.whatsapp?.ok)),
      notify_detail: notify,
      pickup_from:  `${ret.customer_name} — ${ret.customer_address}`,
      pickup_to:    '2969, Kucha Mai Dass, Sitaram Bazar, Delhi - 110006',
    }) };

  } catch (err) {
    console.error('process-return error:', err);
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: err.message }) };
  }
};

// Exposed for tests: the two behaviours that keep a failed courier push from
// losing the return request or spamming the customer.
exports._test = { softUpdate, notifyApprovedOnce };

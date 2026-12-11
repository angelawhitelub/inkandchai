/**
 * Netlify Function: admin-wrong-tracking  (ADMIN)
 * POST { order_id: "IC-...", wrong_awb: "LP...IN", dry_run: true }
 *
 * Owner, 12 Dec 2026: one UK customer was sent another UK customer's India
 * Post number. Takes the wrong number off a hand-booked international order,
 * puts it back to paid (admin-intl-ship refuses an order that still has a
 * number, or was already notified) and emails the customer to ignore the
 * earlier message; the right number is then saved and sent the usual way.
 *
 * Only when the SAME number is also on another order: otherwise the email's
 * "it belongs to another customer" would be untrue. Email only: WhatsApp
 * delivers free text only within 24 h of the customer's own message, and no
 * approved template says this. dry_run defaults to TRUE.
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { sendEmail } = require('./utils/email');
const { shipCountry } = require('./utils/international');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function message(order, awb) {
  const id = order.razorpay_order_id || order.id;
  const raw = String(order.customer_name || '').trim().split(/\s+/)[0] || 'there';
  const first = raw.charAt(0).toUpperCase() + raw.slice(1);
  const lines = [
    `Hi ${first},`,
    `Please ignore our previous WhatsApp message and email saying that your order ${id} has shipped. The tracking number in them, ${awb}, belongs to another customer's parcel and was sent to you by mistake. We are sorry for the confusion.`,
    'Your order is safe and has not been shipped yet. We will message you again with the correct tracking number once it is shipped to your address.',
    'You do not need to do anything. If you have any questions, just reply to this email.',
  ];
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#222;max-width:560px">${
    lines.map((t) => `<p style="margin:0 0 14px;line-height:1.55">${esc(t)}</p>`).join('')
  }<p style="margin:0;line-height:1.55">Thank you,<br>Team Ink &amp; Chai</p></div>`;
  return { subject: `Please ignore the tracking number we sent – Ink & Chai order ${id}`, text: lines.join('\n\n'), html };
}

exports.handler = async (event, context, deps = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  const block = (deps.requireAdmin || requireAdmin)(event, CORS);
  if (block) return block;
  let body;
  try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  const id = String(body.order_id || '').trim();
  const awb = String(body.wrong_awb || '').trim();
  if (!id || !awb) return json(400, { error: 'order_id and wrong_awb are required' });

  const db = deps.supabase || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data: rows, error } = await db.from('orders').select('*').eq('razorpay_order_id', id).limit(1);
  if (error) return json(500, { error: error.message });
  const order = rows && rows[0];
  if (!order) return json(404, { error: `Order ${id} not found.` });
  if (!shipCountry(order)) return json(400, { error: 'Only for international orders booked by hand.' });
  if (String(order.tracking_id || '').trim() !== awb) return json(409, { error: `The order's tracking number is ${order.tracking_id || 'empty'}, not ${awb}.` });
  if (order.status !== 'shipped') return json(409, { error: `Order is ${order.status}, not shipped.` });
  if (!order.razorpay_payment_id) return json(409, { error: 'Order is not paid online.' });
  if (!order.customer_email) return json(409, { error: 'No email address on the order.' });
  const { data: same, error: e2 } = await db.from('orders').select('razorpay_order_id').eq('tracking_id', awb).limit(5);
  if (e2) return json(500, { error: e2.message });
  const owner = (same || []).map((o) => o.razorpay_order_id).filter((x) => x && x !== id);
  if (!owner.length) return json(409, { error: `No other order has ${awb}.` });

  const msg = message(order, awb);
  if (body.dry_run !== false) return json(200, { dry_run: true, order_id: id, number_also_on: owner, subject: msg.subject, text: msg.text });

  // Reset first, conditional on the wrong number still being there: pressed
  // twice, the second call finds no row and sends nothing.
  const { data: saved, error: upErr } = await db.from('orders').update({
    status: 'paid', tracking_id: null, courier_name: null, tracking_url: null, shipped_at: null, shipped_notified_at: null,
  }).eq('id', order.id).eq('tracking_id', awb).select('id');
  if (upErr) return json(500, { error: upErr.message });
  if (!saved || !saved.length) return json(409, { error: 'The order changed just now; nothing sent.' });

  const r = await (deps.sendEmail || sendEmail)({ to: order.customer_email, subject: msg.subject, html: msg.html }).catch((e) => ({ ok: false, error: e.message }));
  const ok = !!(r && r.ok);
  console.log(`[admin-wrong-tracking] ${id}: ${awb} removed, email ${ok ? 'sent' : 'FAILED'}`);
  return json(200, { ok: true, order_id: id, status: 'paid', tracking_removed: awb, email_sent: ok, ...(ok ? { provider: r.provider } : { email_error: String((r && r.error) || 'failed').slice(0, 200) }) });
};

exports._lib = { message };

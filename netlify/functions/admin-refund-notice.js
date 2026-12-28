/**
 * Netlify Function: admin-refund-notice  (owner)
 * POST { order_id, dry_run = true, amount? }
 *
 * Sends the standard "refund initiated" email + WhatsApp
 * (utils/refund-notifications sendRefundInitiated) for an order the owner
 * refunded BY HAND, e.g. straight from the Razorpay dashboard. Those refunds
 * never pass through our code, so the customer heard nothing (owner, 2 Dec
 * 2026: IC-CW-20261119-46C99, cancelled for no stock, refunded manually).
 *
 * SAFETY, because this tells a real customer money is coming:
 *   - One order per call, dry run by default (reports what would be said).
 *   - Only for status refunded / partially_refunded.
 *   - Razorpay payments (pay_…): the amount and reference come from Razorpay
 *     itself (GET /payments/:id/refunds, failed refunds ignored). No refund
 *     there = refused; a typed amount is never used for these.
 *   - Other payments (PhonePe, UPI by hand): the owner must type the amount.
 *   - Fire-once on orders.refund_notified_at (sendRefundInitiated stamps it).
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { sendRefundInitiated } = require('./utils/refund-notifications');
const refundLog = require('./utils/refund-log');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

/** Every non-failed refund Razorpay holds for this payment. */
async function razorpayRefunds(paymentId, deps = {}) {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) throw new Error('Razorpay keys are not set');
  const f = deps.fetch || fetch;
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const res = await f(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refunds?count=100`, { headers: { Authorization: `Basic ${auth}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data && data.error && data.error.description) || `Razorpay HTTP ${res.status}`);
  const items = (Array.isArray(data.items) ? data.items : []).filter((r) => String(r.status || '').toLowerCase() !== 'failed');
  return {
    amountPaise: items.reduce((s, r) => s + (Number(r.amount) || 0), 0),
    refundId: items.length ? String(items[0].id || '') : '',
    statuses: items.map((r) => r.status),
    count: items.length,
  };
}

const mask = (p) => { const d = String(p || '').replace(/\D/g, '').slice(-10); return d ? `xxxxxx${d.slice(-4)}` : ''; };

async function handle(event, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  const block = (deps.requireAdmin || requireAdmin)(event, CORS);
  if (block) return block;

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const want = String(body.order_id || '').trim();
  if (!want) return json(400, { error: 'order_id required' });
  const dryRun = body.dry_run !== false;

  const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const col = /^\d+$/.test(want) ? 'id' : 'razorpay_order_id';
  const { data: rows, error } = await db.from('orders').select('*').eq(col, col === 'id' ? Number(want) : want).limit(1);
  if (error) return json(500, { error: error.message });
  const order = rows && rows[0];
  if (!order) return json(404, { error: `No order ${want}` });
  const oid = order.razorpay_order_id || String(order.id);

  const status = String(order.status || '').toLowerCase();
  if (!['refunded', 'partially_refunded'].includes(status)) {
    return json(409, { error: `${oid} is "${order.status}", not refunded. Mark it refunded first.` });
  }
  if (order.refund_notified_at) {
    return json(409, { error: `${oid}: the customer was already sent a refund notice (${order.refund_notified_at}).`, already: true });
  }

  const paymentId = String(order.razorpay_payment_id || '');
  let amountPaise = 0; let refundRef = ''; let source = '';
  if (paymentId.startsWith('pay_')) {
    let rz;
    try { rz = await (deps.razorpayRefunds || razorpayRefunds)(paymentId); } catch (e) { return json(502, { error: `Could not read the refund from Razorpay: ${e.message}` }); }
    if (!rz.count || rz.amountPaise <= 0) return json(409, { error: `Razorpay shows no refund for ${oid} (payment ${paymentId}). Nothing sent.` });
    amountPaise = rz.amountPaise; refundRef = rz.refundId; source = `Razorpay (${rz.count} refund${rz.count > 1 ? 's' : ''}: ${rz.statuses.join(', ')})`;
  } else {
    const rupees = Number(body.amount);
    if (!(rupees > 0)) return json(400, { error: `${oid} was not paid through Razorpay, so the refunded amount cannot be read back. Pass amount (in rupees).`, need_amount: true });
    amountPaise = Math.round(rupees * 100); source = 'typed by owner';
  }
  const total = Number(order.amount_paise) || 0;
  if (total && amountPaise > total) return json(409, { error: `Refund ₹${amountPaise / 100} is more than the order total ₹${total / 100}. Nothing sent.` });

  const preview = {
    order_id: oid, amount: amountPaise / 100, order_total: total / 100, partial: !!(total && amountPaise < total),
    reference: refundRef || null, source,
    email: order.customer_email ? 'yes' : 'no email on order', whatsapp: mask(order.customer_phone) || 'no phone',
  };
  if (dryRun) return json(200, { ok: true, dry_run: true, would_send: preview });

  const res = await (deps.send || sendRefundInitiated)(order, amountPaise, { supabase: db, refundRef: refundRef || undefined });
  if (res && res.sent) {
    await refundLog.note({ kind: 'refund', order, amount: amountPaise, refund_id: refundRef, state: 'marked',
      gateway: refundRef ? 'Razorpay, on its own website' : 'By hand', how: 'Refunded outside this website; the customer was told from the admin' });
  }
  if (!res || !res.sent) return json(409, { error: `Not sent (${(res && res.skipped) || 'unknown'})` });
  // Keep the order's own refund record in step with what the customer was told.
  const fill = {};
  if (!order.refund_amount_paise) fill.refund_amount_paise = amountPaise;
  if (!order.refund_id && refundRef) fill.refund_id = refundRef;
  if (Object.keys(fill).length) await db.from('orders').update(fill).eq('id', order.id).then(() => {}, () => {});
  return json(200, { ok: true, sent: preview });
}

exports.handler = (event) => handle(event);
exports._handle = handle;
exports._razorpayRefunds = razorpayRefunds;

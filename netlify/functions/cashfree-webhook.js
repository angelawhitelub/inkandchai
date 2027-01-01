/**
 * Netlify Function: cashfree-webhook
 *
 * Cashfree calls this when a payment succeeds (notify_url on every order) or a
 * refund moves. Refund events come only from an endpoint added in its dashboard
 * (Payment Gateway > Developers > Webhooks, event "Refund"), never through
 * notify_url. Signature: x-webhook-signature, checked on the raw body. Then
 * the event is handled by phonepe-webhook's own code.
 *
 * Unlike PhonePe's, our failures answer 500 so Cashfree sends the event again.
 */
const { createClient } = require('@supabase/supabase-js');
const cf = require('./utils/cashfree');

const HEADERS = { 'Content-Type': 'application/json' };
const json = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });

exports.handler = async (event) => {
  if (event.httpMethod === 'GET') return json(200, { status: 'ok', endpoint: 'cashfree-webhook' });
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  const signed = cf.verifySignature(event.body || '', event.headers || {});
  let body = null;
  try { body = JSON.parse(event.body); } catch { body = null; }
  const ev = body && cf.toPhonePeEvent(body);
  const kind = String((body && body.type) || 'unknown');
  if (!signed) {
    await cf.noteHook('BAD_SIGNATURE', { result: kind });
    // The dashboard's Test message must get a 200 before the address can be
    // saved. It asks for nothing, so there is nothing to protect.
    if (body && body.type && !ev) return json(200, { ignored: kind });
    return json(401, { error: 'Bad signature' });
  }
  if (!body) return json(200, { ignored: 'bad-json' });
  const p = (ev && ev.payload) || {};
  const res = ev ? await handle(ev) : json(200, { ignored: kind });
  await cf.noteHook(kind, { order: p.merchantOrderId || p.originalMerchantOrderId, result: `${res.statusCode} ${res.body || ''}` });
  return res;
};

async function handle(ev) {
  try {
    // A payment link made in the admin has no order behind it, only its own rules.
    const link = await require('./utils/payment-links').onEvent(ev.payload);
    if (link) return json(200, link);
    if (ev.event === 'checkout.order.completed') {
      // Cashfree repeats events, sometimes hours later. Once an order has moved
      // on (shipped, cancelled after paying, refunded) a repeat must not make it
      // "paid" again and send it out twice.
      const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
      const { data, error } = await db.from('orders').select('status, razorpay_payment_id').eq('razorpay_order_id', ev.payload.merchantOrderId).limit(1);
      if (error) throw new Error(error.message);
      const row = data && data[0];
      if (!row) return json(200, { ignored: 'order-not-found', order: ev.payload.merchantOrderId });
      if (cf.isCashfreeId(row.razorpay_payment_id) && !['paid', 'partial_cod_pending', 'pending_phonepe', 'pending_partial_phonepe'].includes(row.status)) {
        return json(200, { ignored: 'already-handled', status: row.status });
      }
    }
    const res = await require('./phonepe-webhook').processEvent(ev);
    if (/"internal-error"/.test(res.body || '')) return { ...res, statusCode: 500 };
    return res;
  } catch (e) {
    console.error('[cashfree-webhook]', e.message);
    return json(500, { error: 'try again' });
  }
}

/**
 * Netlify Function: cashfree-webhook
 *
 * Cashfree calls this (notify_url on every order) when a payment succeeds or a
 * refund moves. Signature: x-webhook-signature, checked on the raw body. Then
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
  if (!cf.verifySignature(event.body || '', event.headers || {})) return json(401, { error: 'Bad signature' });
  let body;
  try { body = JSON.parse(event.body); } catch { return json(200, { ignored: 'bad-json' }); }

  const ev = cf.toPhonePeEvent(body);
  if (!ev) return json(200, { ignored: body.type || 'unknown' });

  try {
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
};

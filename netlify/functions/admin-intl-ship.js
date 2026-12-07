/**
 * Netlify Function: admin-intl-ship  (ADMIN)
 * POST /.netlify/functions/admin-intl-ship
 *   { order_id: "IC-...", awb: "...", courier: "DHL", tracking_url?: "https://..." }
 *
 * International orders are booked by hand with an international courier
 * (utils/international; no domestic path may book them). This records that
 * booking: tracking number, courier and link, status shipped. Then it sends
 * the customer the usual shipped WhatsApp and email, once (owner rule: every
 * booking notifies; fire-once claim on shipped_notified_at).
 *
 * Refuses anything that is not an unshipped international order with no
 * tracking number yet.
 */

'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { sendShippedNotification } = require('./utils/shipped-notification');
const { shipCountry } = require('./utils/international');
const { buildTrackingUrl } = require('./utils/tracking-url');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

// The unshipped statuses every booking path uses (woo-channel); an international
// order is always fully prepaid, so in practice 'paid' or 'confirmed'.
const SHIPPABLE = new Set(['paid', 'confirmed', 'replacement_pending']);
const one = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

function checkInput(body) {
  const orderId = one(body.order_id, 60);
  const awb = one(body.awb, 60);
  const courier = one(body.courier, 60);
  const url = one(body.tracking_url, 400);
  if (!orderId) return { error: 'Which order?' };
  if (!/^[A-Za-z0-9-]{5,60}$/.test(awb)) return { error: 'Enter the tracking number the courier gave you (letters and digits).' };
  if (!courier) return { error: 'Pick the courier (India Post, Delhivery, DHL) or type its name.' };
  if (url && !/^https:\/\/[^\s]+$/i.test(url)) return { error: 'The tracking link must start with https://' };
  return { orderId, awb, courier, url };
}

exports.handler = async (event, context, deps = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  const block = (deps.requireAdmin || requireAdmin)(event, CORS);
  if (block) return block;

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const input = checkInput(body);
  if (input.error) return json(400, input);

  const supabase = deps.supabase || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data: rows, error } = await supabase.from('orders').select('*')
    // orders.id is a uuid: comparing it with anything else (the old "0"
    // placeholder) makes Postgres refuse the whole query.
    .eq(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.orderId) ? 'id' : 'razorpay_order_id', input.orderId).limit(1);
  if (error) return json(500, { error: error.message });
  const order = rows && rows[0];
  if (!order) return json(404, { error: `Order ${input.orderId} not found.` });
  const country = shipCountry(order);
  if (!country) return json(400, { error: 'This is not an international order. Book it with the usual couriers.' });
  if (String(order.tracking_id || '').trim()) return json(409, { error: `Already has tracking ${order.tracking_id}.` });
  if (order.cancelled_at || order.cancellation_requested_at || !SHIPPABLE.has(String(order.status || ''))) {
    return json(409, { error: `Order is ${order.status}${order.cancellation_requested_at ? ' (cancel requested)' : ''}; not marking it shipped.` });
  }

  const now = new Date().toISOString();
  const update = { tracking_id: input.awb, courier_name: input.courier, status: 'shipped', shipped_at: now };
  // A bare number on an international order (sales-channel orders) is stored
  // with the country's calling code, so every later WhatsApp goes abroad, not to +91.
  if (order.customer_phone && country.dial && !String(order.customer_phone).trim().startsWith('+')) {
    const full = require('./utils/international').intlPhone(country.dial, order.customer_phone);
    if (full) update.customer_phone = full;
  }
  // India Post, Delhivery and DHL (the admin's courier list) get their own
  // tracking page when no link was typed; an unknown courier gets ours.
  const url = input.url || buildTrackingUrl({ courier: input.courier, awb: input.awb, orderNumber: order.razorpay_order_id || order.id });
  if (url) update.tracking_url = url;
  const { data: saved, error: upErr } = await supabase.from('orders').update(update)
    .eq('id', order.id).is('tracking_id', null).select('id');
  if (upErr) return json(500, { error: upErr.message });
  if (!saved || !saved.length) return json(409, { error: 'Someone else saved a tracking number on this order just now.' });

  // Fire-once claim, released if nothing reached the customer.
  const claim = await supabase.from('orders').update({ shipped_notified_at: now })
    .eq('id', order.id).is('shipped_notified_at', null).select('id');
  let notified = { skipped: 'already notified' };
  if (claim.error || (claim.data && claim.data.length)) {
    const sent = await (deps.sendShippedNotification || sendShippedNotification)({ ...order, ...update }, {
      awb: input.awb, courier: input.courier, trackingUrl: url || '',
    }).catch((e) => ({ error: e.message }));
    if (!claim.error && !(sent.whatsapp?.ok || sent.email?.ok)) {
      await supabase.from('orders').update({ shipped_notified_at: null }).eq('id', order.id);
    }
    notified = { whatsapp: !!sent.whatsapp?.ok, email: !!sent.email?.ok, ...(sent.error ? { error: sent.error } : {}) };
  }
  return json(200, { ok: true, order_id: order.razorpay_order_id || order.id, country: country.name, ...update, notified });
};

exports._lib = { checkInput };

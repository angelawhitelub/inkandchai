/**
 * Netlify Function: rto-answer  (PUBLIC, behind a signed link)
 *
 *   GET  ?o=<order id>&k=<signature>                 the question and where it would go
 *   POST { o, k, action: 'again', address, phone }   send it again, free
 *   POST { o, k, action: 'refund' }                  cancel it and refund
 *
 * The page behind the buttons in the RTO email (utils/rto-reship offerEmail).
 * The signature is the only credential. Opening the link decides nothing: mail
 * scanners open links by themselves, so only a POST from the page's buttons
 * counts. Same states and same money rules as the WhatsApp answer; nothing is
 * paid here, the RTO refund job does that once the parcel is back.
 */

const { createClient } = require('@supabase/supabase-js');
const reship = require('./utils/rto-reship');
const rtoAsk = require('./utils/rto-ask');
const { indianMobile } = require('./utils/indian-mobile');
const { pickPincode } = require('./utils/np-normalize');

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });
const flat = (s, max) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);

/** What the page shows. `open`: an answer can still be given. */
function view(order) {
  const state = order.rto_offer_state || '';
  const open = String(order.status) === 'rto' && reship.OPEN_STATES.includes(state) && !order.refund_id && !order.refund_state;
  let message = '';
  if (state === 'reship') message = `We are sending your books again as order ${order.rto_reship_order_id || ''}. There is nothing to pay, and you will get the tracking number when it is dispatched.`;
  else if (state === 'reshipping') message = 'We are creating your new shipment. Please check again in a few minutes.';
  else if (order.refund_id || order.refund_state || /refund/.test(String(order.status))) message = 'The refund for this order has already been started.';
  else if (state === 'refund') message = `You chose a refund. ${reship.isHeavy(order) ? 'We will refund what you paid, less the courier charges, once the parcel is back with us.' : `We will refund ${reship.refundWords(order)} once the parcel is back with us.`}`;
  else if (!open) message = 'This order can no longer be changed here.';
  return {
    order_id: order.razorpay_order_id,
    books: reship.booksLine(order, 300),
    refund: reship.refundWords(order),
    open,
    message,
    ...(open ? { address: reship.shipAddress(order), phone: reship.shipPhone(order) } : {}),
  };
}

async function ownerAlert(text) {
  if (process.env.STORE_OWNER_PHONE) await require('./utils/whatsapp').sendText(process.env.STORE_OWNER_PHONE, text).catch(() => {});
}

exports.handler = async (event = {}) => {
  if (!['GET', 'POST'].includes(event.httpMethod)) return json(405, { error: 'Method Not Allowed' });
  let input = event.queryStringParameters || {};
  if (event.httpMethod === 'POST') {
    try { input = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  }
  const id = String(input.o || '').trim().toUpperCase();
  if (!id || !rtoAsk.verifyLink(id, String(input.k || '').trim())) {
    return json(403, { error: 'This link is not valid. Please use the button in our email, or reply to us on WhatsApp.' });
  }
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const read = async () => {
      const { data, error } = await supabase.from('orders').select('*').eq('razorpay_order_id', id).maybeSingle();
      if (error) throw error;
      return data;
    };
    const order = await read();
    if (!order) return json(404, { error: 'Order not found.' });
    const now = view(order);
    if (event.httpMethod === 'GET') return json(200, now);
    if (!now.open) return json(409, { error: now.message, ...now });

    const deps = { supabase, ownerAlert };
    let out;
    if (input.action === 'refund') {
      out = await reship.chooseRefund(deps, order, { via: 'email link' });
    } else if (input.action === 'again') {
      const address = flat(input.address, 400);
      if (address.length < 20 || !pickPincode(address).pincode) return json(400, { error: 'Please give the full address with a 6-digit pincode.' });
      const phone = indianMobile(input.phone);
      if (!phone) return json(400, { error: 'Please give a 10-digit mobile number.' });
      out = await reship.chooseAgain(deps, order, {
        via: 'email link',
        fields: {
          ...(address !== flat(reship.shipAddress(order), 400) ? { rto_reship_address: address } : {}),
          ...(phone !== reship.shipPhone(order) ? { rto_reship_phone: phone } : {}),
        },
      });
      if (out.error) return json(502, { error: 'Something went wrong on our side. Your answer is saved and we will send it as soon as it is sorted.' });
    } else {
      return json(400, { error: 'Unknown request.' });
    }
    const after = view((await read()) || order);
    // ok false: answered on WhatsApp, or the refund began, a moment earlier.
    return out.ok ? json(200, { success: true, ...after }) : json(409, { error: after.message || 'This was already answered.', ...after });
  } catch (e) {
    console.error('[rto-answer]', e);
    return json(500, { error: 'Something went wrong. Please try again, or message us on WhatsApp.' });
  }
};

exports._test = { view };

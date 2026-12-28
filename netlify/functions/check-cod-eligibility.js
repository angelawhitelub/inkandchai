/**
 * Netlify Function: check-cod-eligibility
 * POST /.netlify/functions/check-cod-eligibility
 *   { phone, email, cart?, address?, mode?: 'cod' | 'partial' }
 *
 * PUBLIC — the checkout calls this right before a COD / partial-COD order to
 * decide what to offer. Every rule of utils/cod-risk codGate:
 *   cod_blocked + partial_ok:false  online payment only (bulk, blocklist, a
 *                                   refused COD parcel, the same book again:
 *                                   code cod_duplicate, with titles + hours
 *                                   from the caller's own cart only)
 *   cod_blocked + partial_ok:true   no full COD, partial COD is fine
 *                                   (cod_weak_address: fake, missing or short
 *                                   address). Orders are only read.
 * Rate-limited like check-duplicate-order (40 per IP per hour); over the limit
 * it answers "not blocked" and the order paths still enforce every rule.
 *
 * This is a convenience for the UI only — the real enforcement lives in
 * cod-order / create-order / phonepe-create-order, which reject a COD or
 * partial-COD order server-side regardless of what the client sends.
 */

const { createClient } = require('@supabase/supabase-js');
const { codGate } = require('./utils/cod-risk');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};

async function handle(event, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST')    return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  // Fail open if Supabase isn't configured — never block checkout on infra.
  if (!deps.db && (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY)) {
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ cod_blocked: false }) };
  }

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { /* defaults */ }
  const phone = String(body.phone || '').trim();
  const email = String(body.email || '').trim();
  if (!phone && !email) {
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ cod_blocked: false }) };
  }

  try {
    const ip = require('./utils/order-ip').clientIp(event.headers || {});
    const cart = (Array.isArray(body.cart) ? body.cart : []).slice(0, 60).filter((i) => i && typeof i === 'object');
    // The duplicate answer names books, so it is rate-limited per IP.
    if (cart.length && await (deps.overLimit || require('./check-duplicate-order')._test.overLimit)(ip)) {
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ cod_blocked: false }) };
    }
    const supabase = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    // Optional cart: the >10 copies + same-book rules; phone/email: blocklist +
    // refused COD; address (full COD): the fake- and short-address rules.
    const mode = body.mode === 'partial' ? 'partial' : 'cod';
    const address = String(body.address || '').slice(0, 600);
    const risk = await (deps.codGate || codGate)(supabase, { cart, phone, email, ip, address, name: String(body.name || '').slice(0, 120), mode });
    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify({
        cod_blocked: !!risk.blocked,
        partial_ok:  !!risk.partial_ok,
        rto_count:   risk.rtoCount || 0,
        message:     risk.blocked ? risk.message : '',
        code:        risk.code || '',
        ...(risk.code === 'cod_duplicate' ? { titles: risk.titles || [], hours: risk.hours } : {}),
      }),
    };
  } catch (err) {
    console.error('check-cod-eligibility error (failing open):', err.message);
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ cod_blocked: false }) };
  }
}

exports.handler = (event) => handle(event);
exports._handle = handle;

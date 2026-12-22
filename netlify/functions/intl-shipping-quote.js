/**
 * Netlify Function: intl-shipping-quote   (public, read-only)
 * POST { country: "GB", cart: [ { slug | url | id, qty } ] }  →  { shipping }
 *
 * The international shipping checkout shows: the same figure create-order
 * charges (utils/international quoteShipping, by the cart's weight). Only the
 * total comes back -- never the weight, the India Post rate or the ₹500
 * (owner, 7 Dec 2026).
 */

const { createClient } = require('@supabase/supabase-js');
const { resolveCartPrices } = require('./utils/pricing');
const intl = require('./utils/international');
const { findCountryBlock } = require('./utils/country-blocks');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

async function handle(event = {}, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  if (!intl.accepting()) return json(400, { error: intl.CLOSED_MESSAGE, code: 'india_only' });
  const country = intl.countryByCode(body.country);
  if (!country) return json(400, { error: 'We do not deliver to that country yet.' });
  const raw = Array.isArray(body.cart) ? body.cart.slice(0, 100) : [];
  if (!raw.length) return json(400, { error: 'Cart is empty.' });
  try {
    const supabase = deps.supabase || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const { cart } = await (deps.resolveCartPrices || resolveCartPrices)(raw, supabase);
    if (!cart.length) return json(400, { error: 'No catalogue items in cart' });
    // A book the owner blocked there, or where the visitor is: no quote, checkout shows why.
    const countryBlock = await findCountryBlock(cart, { headers: event.headers, deliverTo: country.code });
    if (countryBlock.blocked) return json(409, countryBlock);
    const { shipping } = await intl.quoteShipping(supabase, cart, country.code);
    return json(200, { shipping, country: country.code });
  } catch (e) {
    console.error('[intl-shipping-quote]', e.message);
    return json(500, { error: 'Could not work out shipping. Please try again.' });
  }
}

exports.handler = (event) => handle(event);
exports._test = { handle };

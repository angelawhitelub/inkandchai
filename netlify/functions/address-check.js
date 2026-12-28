/**
 * Netlify Function: address-check  (PUBLIC)
 * POST { address, pincode } -> { checked, verdict, hint }
 *
 * The checkout calls this before placing an order. When Google Maps cannot
 * match the address it returns a short hint ("Add your house / flat number")
 * that the page shows with "Edit address" / "Use as entered". It never blocks
 * an order: on any failure it answers { checked:false } and checkout carries on.
 *
 * Only doubtful addresses are looked up (no real address, or short without a
 * number); one with a house number or a longer line is not sent to Google.
 * Every lookup costs money, so: results are cached 30 days by address (see
 * utils/address-validation), and each IP gets ADDR_LIMIT fresh lookups per
 * hour through the same Durable Object limiter Ink AI uses.
 */

const bindings = require('../../worker/shims/runtime-bindings');
const { clientIp } = require('./utils/order-ip');
const { checkAddress, customerHint } = require('./utils/address-validation');
const { addressRisk } = require('./utils/address-risk');
const { weakAddress } = require('./utils/cod-weak-address');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};
const ADDR_LIMIT = 12;
const ADDR_WINDOW_SEC = 3600;

async function overLimit(ip) {
  const ns = bindings.get('INK_AI_LIMIT');
  if (!ns || typeof ns.idFromName !== 'function' || !ip) return false;
  try {
    const key = `addr:${ip}`;
    const res = await ns.get(ns.idFromName(key)).fetch(
      `https://addr-limit/?key=${encodeURIComponent(key)}&limit=${ADDR_LIMIT}&window=${ADDR_WINDOW_SEC}`);
    return (await res.json()).allowed === false;
  } catch (e) {
    console.warn('[address-check] limiter:', e.message);
    return false;
  }
}

const doubtful = (address) => !!addressRisk(address, null).risk || weakAddress(address);

const reply = (body) => ({ statusCode: 200, headers: CORS, body: JSON.stringify(body) });

async function handle(event, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { /* empty */ }
  const address = String(body.address || '').slice(0, 400);
  const pincode = String(body.pincode || '').replace(/\D/g, '').slice(0, 6);

  if (!deps.checkAddress && !process.env.GOOGLE_MAPS_API_KEY) return reply({ checked: false });
  if (!doubtful(address)) return reply({ checked: false });
  // Cached answers are free, so only a fresh lookup counts against the limit.
  const check = deps.checkAddress || checkAddress;
  let c = await check({ address, pincode }, { cacheOnly: true });
  if (!c.checked) {
    if (await (deps.overLimit || overLimit)(clientIp(event.headers || {}))) return reply({ checked: false, reason: 'limit' });
    c = await check({ address, pincode });
  }
  if (!c.checked) return reply({ checked: false });
  return reply({ checked: true, verdict: c.verdict, hint: customerHint(c) });
}

exports.handler = (event) => handle(event);
exports._handle = handle;

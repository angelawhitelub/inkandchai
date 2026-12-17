/**
 * Netlify Function: check-duplicate-order  (PUBLIC)
 * POST { phone, email, cart: [{ slug, title }] }
 *   -> { duplicate: false }
 *   -> { duplicate: true, titles: ['Peer e Kamil …'], hours: 0.1 }
 *
 * Owner, 8 Dec 2026: "if a customer orders the same book within 24 hours, one
 * more warning of duplicate order shall be shown to the customer that one
 * order for the book already exists, two options: Place it anyway / Don't
 * place this order." (Alina Khan placed IC-CW-…-5292W and -WZQV8, the same
 * Peer-e-Kamil copy, six minutes apart, with two different emails.)
 *
 * The checkout calls this right before placing an order. Same customer = same
 * mobile (last 10 digits) OR same email. Same book = same product slug or the
 * same title (normalised like utils/duplicate-orders bookKey). Only live,
 * placed orders count: cancelled / refunded / failed / unpaid ones and
 * replacements do not (utils/duplicate-orders isLive + isBaseOrder).
 *
 * Privacy: the answer names only books from the caller's OWN cart and how
 * long ago, never an order id, address or the other order's other books.
 * Fails OPEN: any error answers { duplicate: false } and checkout carries on.
 * The server-side duplicate hold (utils/duplicate-orders, 72 h) still applies.
 */

const bindings = require('../../worker/shims/runtime-bindings');
const { clientIp } = require('./utils/order-ip');
const dupCheck = require('./utils/duplicate-check');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};
const WINDOW_H = 24;
const LIMIT = 40;            // checks per IP per hour
const LIMIT_WINDOW_SEC = 3600;

const reply = (body) => ({ statusCode: 200, headers: { ...CORS, 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

async function overLimit(ip) {
  const ns = bindings.get('INK_AI_LIMIT');
  if (!ns || typeof ns.idFromName !== 'function' || !ip) return false;
  try {
    const key = `dupcheck:${ip}`;
    const res = await ns.get(ns.idFromName(key)).fetch(
      `https://dup-limit/?key=${encodeURIComponent(key)}&limit=${LIMIT}&window=${LIMIT_WINDOW_SEC}`);
    return (await res.json()).allowed === false;
  } catch (e) {
    return false;
  }
}

function supabaseClient() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return null;
  return require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
}

// recentOrders / matchDuplicates live in utils/duplicate-check (also the COD
// gate's prepaid-only rule, utils/cod-risk). This warning keeps its 24 h window.
const recentOrders = (db, q) => dupCheck.recentOrders(db, { ...q, windowH: WINDOW_H });
const matchDuplicates = (cart, orders, now = Date.now()) => dupCheck.matchDuplicates(cart, orders, now, { windowH: WINDOW_H });

async function handle(event, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { /* empty */ }
  const phone = String(body.phone || '').slice(0, 24);
  const email = String(body.email || '').slice(0, 160);
  const cart = (Array.isArray(body.cart) ? body.cart : []).slice(0, 60)
    .map((i) => ({ slug: String((i && i.slug) || '').slice(0, 160), title: String((i && (i.title || i.name)) || '').slice(0, 200) }));
  if (!cart.length || (!phone && !email)) return reply({ duplicate: false });
  try {
    if (await (deps.overLimit || overLimit)(clientIp(event.headers || {}))) return reply({ duplicate: false });
    const db = deps.db || supabaseClient();
    if (!db) return reply({ duplicate: false });
    const now = deps.now || Date.now();
    const orders = await recentOrders(db, { phone, email, now });
    return reply(matchDuplicates(cart, orders, now));
  } catch (e) {
    console.warn('[check-duplicate-order]', e.message);
    return reply({ duplicate: false });
  }
}

exports.handler = (event) => handle(event);
exports._handle = handle;
exports._test = { matchDuplicates, recentOrders, WINDOW_H, overLimit };

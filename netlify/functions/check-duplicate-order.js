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
const dup = require('./utils/duplicate-orders');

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
const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 50);
const normSlug = (s) => String(s || '').toLowerCase().trim();
const digits = (s) => String(s || '').replace(/\D/g, '');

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

const SELECT = 'id, razorpay_order_id, status, created_at, cart_items, customer_phone, customer_email';

/** Recent orders by this phone or this email. */
async function recentOrders(db, { phone, email, now }) {
  const since = new Date(now - WINDOW_H * 3600e3).toISOString();
  const rows = [];
  const p10 = digits(phone).slice(-10);
  if (p10.length === 10) {
    const raw = String(phone || '').trim();
    const variants = [...new Set([p10, `91${p10}`, `+91${p10}`, `0${p10}`, `+91 ${p10}`, raw, `+${digits(phone)}`].filter(Boolean))];
    const { data, error } = await db.from('orders').select(SELECT)
      .in('customer_phone', variants).gte('created_at', since).limit(50);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
  }
  const em = String(email || '').trim().toLowerCase();
  if (/^\S+@\S+\.\S+$/.test(em)) {
    const { data, error } = await db.from('orders').select(SELECT)
      .ilike('customer_email', em).gte('created_at', since).limit(50);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
  }
  return rows;
}

/** Pure: which books of `cart` are already in a live order placed within the window. */
function matchDuplicates(cart, orders, now = Date.now()) {
  const want = (Array.isArray(cart) ? cart : []).filter((i) => i && (i.slug || i.title))
    .map((i) => ({ title: String(i.title || i.name || i.slug).slice(0, 120), slug: normSlug(i.slug), key: normTitle(i.title || i.name) }));
  if (!want.length) return { duplicate: false };
  const seen = new Set();
  const hit = new Set();
  let latest = 0;
  for (const o of orders || []) {
    const id = String(o.razorpay_order_id || o.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const at = Date.parse(o.created_at) || 0;
    if (!at || now - at > WINDOW_H * 3600e3) continue;
    if (!dup.isLive(o.status) || !dup.isBaseOrder(o)) continue;
    const items = Array.isArray(o.cart_items) ? o.cart_items : [];
    const slugs = new Set(items.map((i) => normSlug(i && i.slug)).filter(Boolean));
    const keys = new Set(items.map((i) => normTitle(i && (i.title || i.name))).filter(Boolean));
    let matched = false;
    for (const w of want) {
      if ((w.slug && slugs.has(w.slug)) || (w.key && keys.has(w.key))) { hit.add(w.title); matched = true; }
    }
    if (matched) latest = Math.max(latest, at);
  }
  if (!hit.size) return { duplicate: false };
  return { duplicate: true, titles: [...hit].slice(0, 10), hours: Math.round(((now - latest) / 3600e3) * 10) / 10 };
}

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
exports._test = { matchDuplicates, recentOrders, WINDOW_H };

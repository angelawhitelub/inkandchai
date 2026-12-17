/**
 * "Has this customer already ordered this book?" -- shared by
 *   - check-duplicate-order: the checkout's 24 h warning (owner, 8 Dec 2026);
 *   - utils/cod-risk codGate: a repeat order of the same book is prepaid only,
 *     no COD and no partial COD (owner, 17 Dec 2026: "if a customer tries to
 *     place a duplicate order only prepaid should be allowed").
 *
 * Same customer = mobile (last 10 digits) OR email. Same book = product slug or
 * the normalised title. Only live, placed base orders count
 * (utils/duplicate-orders isLive + isBaseOrder): cancelled, refunded, failed,
 * unpaid and replacement orders do not.
 *
 * Privacy: matchDuplicates names only books from the caller's OWN cart and
 * how long ago, never an order id, address or the other order's other books.
 */
'use strict';

const dup = require('./duplicate-orders');

const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 50);
const normSlug = (s) => String(s || '').toLowerCase().trim();
const digits = (s) => String(s || '').replace(/\D/g, '');

const SELECT = 'id, razorpay_order_id, status, created_at, cart_items, customer_phone, customer_email';

/** Orders by this phone or this email placed within windowH hours. Throws on a DB error. */
async function recentOrders(db, { phone, email, now = Date.now(), windowH = 24 }) {
  const since = new Date(now - windowH * 3600e3).toISOString();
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

/**
 * Pure: which books of `cart` are already in a live order placed within the window.
 * opts.skipDelivered: a delivered earlier order is a re-buy, not a duplicate.
 */
function matchDuplicates(cart, orders, now = Date.now(), { windowH = 24, skipDelivered = false } = {}) {
  const want = (Array.isArray(cart) ? cart : []).filter((i) => i && (i.slug || i.title || i.name))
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
    if (!at || now - at > windowH * 3600e3) continue;
    if (!dup.isLive(o.status) || !dup.isBaseOrder(o)) continue;
    if (skipDelivered && String(o.status || '').toLowerCase() === 'delivered') continue;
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

/** recentOrders + matchDuplicates. Throws on a DB error (callers fail open). */
async function findDuplicate(db, { cart, phone, email, now = Date.now(), windowH = 24, skipDelivered = false }) {
  if (!db || !Array.isArray(cart) || !cart.length || (!phone && !email)) return { duplicate: false };
  const orders = await recentOrders(db, { phone, email, now, windowH });
  return matchDuplicates(cart, orders, now, { windowH, skipDelivered });
}

module.exports = { recentOrders, matchDuplicates, findDuplicate, normTitle, normSlug };

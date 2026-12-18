/**
 * Admin: where orders came from (utils/order-source). Owner only, read-only.
 *   GET ?days=1|7|30          -> totals per source + the newest 500 orders
 *   GET ?days=7&src=Instagram -> the same totals + that source's newest 500
 *   POST { ids: [...] }       -> { map: { <order no>: source } } for the rows on screen
 * Counts placed orders only: no unpaid attempts, replacements or split parcels.
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { call, istDay } = require('./utils/visitor-log');
const { sourceForOrder } = require('./utils/order-source');
const { SOLD_STATUSES } = require('./utils/lifetime-sales');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const UNPAID = new Set(['pending_phonepe', 'pending_partial_phonepe', 'pending', 'pending_payment', 'payment_pending', 'payment_failed', 'failed', 'abandoned', 'created']);
const FIELDS = 'razorpay_order_id, razorpay_payment_id, created_at, status, amount_paise, source, ad_click, customer_name, shipment_payment_type';

const counts = (o) => !UNPAID.has(String(o.status || '').toLowerCase()) && !['replacement', 'clone'].includes(o.source) && !/^IC-R-|-S\d+$/i.test(o.razorpay_order_id || '');

/** Pure: totals per source, biggest first, and each order with its source. */
function breakdown(orders, origins) {
  const by = new Map((origins || []).map((r) => [r.order_id, r]));
  const groups = new Map(), list = [];
  for (const o of orders) {
    if (!counts(o)) continue;
    const origin = by.get(String(o.razorpay_order_id || '').toUpperCase());
    const src = sourceForOrder(o, origin);
    const rs = Math.round(Number(o.amount_paise || 0) / 100);
    const standing = SOLD_STATUSES.includes(String(o.status || '').toLowerCase());
    const online = !!String(o.razorpay_payment_id || '').trim();
    const g = groups.get(src) || { src, orders: 0, rs: 0, standing: 0, standing_rs: 0, online: 0 };
    g.orders += 1; g.rs += rs; if (standing) { g.standing += 1; g.standing_rs += rs; } if (online) g.online += 1;
    groups.set(src, g);
    list.push({ id: o.razorpay_order_id, at: o.created_at, name: o.customer_name || '', rs, status: o.status, online, src, campaign: (origin && origin.campaign) || '', landing: (origin && origin.landing) || '', first: (origin && origin.first_src) || '' });
  }
  return { sources: [...groups.values()].sort((a, b) => b.orders - a.orders || a.src.localeCompare(b.src)), list, total: list.length };
}

async function loadOrders(db, since) {
  const { count, error } = await db.from('orders').select('id', { count: 'exact', head: true }).gte('created_at', since);
  if (error) throw new Error(error.message);
  const pages = Math.min(40, Math.ceil((count || 0) / 1000) || 1), rows = [];
  for (let i = 0; i < pages; i += 5) {
    const got = await Promise.all(Array.from({ length: Math.min(5, pages - i) }, (_, k) => db.from('orders').select(FIELDS)
      .gte('created_at', since).order('created_at', { ascending: false }).order('id').range((i + k) * 1000, (i + k) * 1000 + 999)));
    for (const g of got) { if (g.error) throw new Error(g.error.message); rows.push(...(g.data || [])); }
  }
  return rows;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = requireAdmin(event, CORS);
  if (block) return block;
  try {
    if (event.httpMethod === 'POST') {
      const ids = (JSON.parse(event.body || '{}').ids || []).map((x) => String(x).trim().toUpperCase()).filter(Boolean).slice(0, 300);
      const r = ids.length ? await call({ op: 'origins', ids }) : null;
      return json(200, { map: Object.fromEntries(((r && r.rows) || []).map((x) => [x.order_id, x.src])) });
    }
    if (event.httpMethod !== 'GET') return json(405, { error: 'GET or POST only' });
    const q = event.queryStringParameters || {};
    const days = [1, 7, 30].includes(Number(q.days)) ? Number(q.days) : 7;
    const now = Date.now(), to = istDay(now), from = istDay(now - (days - 1) * 86400000);
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
    const [orders, o] = await Promise.all([loadOrders(db, new Date(`${from}T00:00:00+05:30`).toISOString()), call({ op: 'origins', from, to }, 10000)]);
    const b = breakdown(orders, (o && o.rows) || []);
    const list = (q.src ? b.list.filter((x) => x.src === q.src) : b.list).slice(0, 500);
    return json(200, { days, from, to, since: (o && o.since) || null, total: b.total, sources: b.sources, orders: list });
  } catch (e) { return json(502, { error: `Order sources could not be read: ${e.message}` }); }
};
exports._test = { breakdown, counts };

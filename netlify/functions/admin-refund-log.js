/**
 * Admin: the refund and cancel history (utils/refund-log). Owner only, read-only.
 *   GET ?order=<order number or id>  -> every refund and cancel of one order
 *   GET ?days=1|7|30|90              -> all of them, newest first, with totals per person
 * Refunds from before the log started (28 Dec 2026) are worked out from the
 * order itself (old: true). Who pressed the button was not kept then, so those
 * say so instead of guessing.
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { gatewayLabel } = require('./utils/cashfree');
const log = require('./utils/refund-log');
const { REASONS, NOT_GIVEN } = require('./utils/customer-cancel-reasons');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const DAY = 86400000;
const NOT_KEPT = 'Not recorded (before 28 Dec 2026)';
const up = (v) => String(v || '').toUpperCase();
const refundIds = (o) => [o.refund_id, o.phonepe_refund_id].map(up).filter(Boolean);
const gatewayOfId = (o) => (/^(REFUND-|rfnd_)/i.test(o.refund_id || '') ? gatewayLabel(o) : '');

/** One event for the screen. The order's own refund state is newer than the answer we logged. */
function show(e, order) {
  const mine = !!(order && e.kind === 'refund' && e.refund_id && refundIds(order).includes(up(e.refund_id)));
  const state = mine && order.refund_state && e.gateway !== 'Store credit' ? log.stateOf(order.refund_state) : e.state;
  return {
    at: e.at, kind: e.kind, order: (order && order.razorpay_order_id) || e.order_no || '', name: (order && order.customer_name) || '',
    amount: Math.round(Number(e.amount) || 0) / 100, gateway: e.gateway || '', refund_id: e.refund_id || '',
    state: e.ok ? state : 'failed', error: e.error || '', utr: (mine && order.refund_utr) || '',
    by: e.by || 'automatic', who: log.whoText(e.by), via: log.routeLabel(e.via), how: e.how || '', reason: e.reason || '',
  };
}

const isRefund = (o) => /refund/.test(String(o.status || '')) || (!!(o.refund_id || o.refund_state) && o.cancellation_reason !== 'payment_failed');

/** The refund of an order from before the log, from what the order still says. */
function fromOrder(o, ret) {
  const e = log.explainOld(ret ? { ...o, _return: ret } : o);
  const partial = Number(o.refund_amount_paise) || (Array.isArray(o.refund_items) ? o.refund_items.reduce((s, i) => s + (Number(i && i.amount) || 0), 0) * 100 : 0);
  return {
    at: Date.parse(o.refund_updated_at || o.refund_notified_at || o.cancelled_at || o.created_at) || 0, kind: 'refund', old: true,
    order: o.razorpay_order_id || '', name: o.customer_name || '', amount: Math.round(partial || (o.status === 'partially_refunded' ? 0 : Number(o.advance_paid_paise) || Number(o.amount_paise) || 0)) / 100,
    gateway: gatewayOfId(o), refund_id: o.refund_id || '', state: o.refund_state ? log.stateOf(o.refund_state) : o.status === 'refund_failed' ? 'failed' : o.status === 'refund_pending' ? 'waiting' : 'marked',
    error: o.status === 'refund_failed' ? o.refund_last_error || '' : '', utr: o.refund_utr || '',
    by: e.by || 'unknown', who: e.by ? log.whoText(e.by) : NOT_KEPT, via: '', how: e.how, reason: e.reason,
  };
}

/** Totals per person, refunds only (failed ones do not count as money), and what customers said. */
function totals(rows) {
  const people = new Map(); const why = new Map();
  for (const r of rows) {
    const p = people.get(r.by) || { by: r.by, who: r.who, refunds: 0, amount: 0, cancels: 0, failed: 0 };
    if (r.kind === 'cancel') p.cancels += 1;
    else if (r.state === 'failed') p.failed += 1;
    else { p.refunds += 1; p.amount += r.amount; }
    people.set(r.by, p);
    if (r.kind === 'cancel' && r.by === 'customer' && r.reason) {
      const label = [...REASONS.map((x) => x.label), NOT_GIVEN].find((l) => r.reason.startsWith(l)) || 'Other';
      why.set(label, (why.get(label) || 0) + 1);
    }
  }
  return {
    people: [...people.values()].sort((a, b) => b.amount - a.amount || b.cancels - a.cancels),
    reasons: [...why].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
  };
}

async function all(make) {
  const rows = [];
  for (let from = 0; from < 10000; from += 1000) {
    const { data, error } = await make().range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}
async function byKeys(db, column, keys) {
  const out = []; const list = [...new Set(keys.filter(Boolean))];
  for (let i = 0; i < list.length; i += 500) {
    const parts = []; for (let j = i; j < Math.min(i + 500, list.length); j += 100) parts.push(list.slice(j, j + 100));
    for (const r of await Promise.all(parts.map((p) => db.from('orders').select('*').in(column, p)))) { if (r.error) throw new Error(r.error.message); out.push(...(r.data || [])); }
  }
  return out;
}

async function history(db, days, now = Date.now()) {
  const from = now - days * DAY; const iso = new Date(from).toISOString();
  const got = await log.list(from, now + 60000);
  const events = got.rows || [];
  const [ids, nos, pays, a, b, returns] = await Promise.all([
    byKeys(db, 'id', events.map((e) => e.order_uuid)), byKeys(db, 'razorpay_order_id', events.map((e) => (e.order_uuid ? '' : e.order_no))),
    byKeys(db, 'razorpay_payment_id', events.map((e) => (e.order_uuid || e.order_no ? '' : e.payment_id))),
    all(() => db.from('orders').select('*').gte('refund_updated_at', iso).order('id')),
    all(() => db.from('orders').select('*').is('refund_updated_at', null).gte('refund_notified_at', iso).order('id')),
    all(() => db.from('return_requests').select('order_id, reason, refund_status').gte('created_at', new Date(from - 60 * DAY).toISOString()).order('id')),
  ]);
  const byId = new Map(); const byNo = new Map(); const byPay = new Map();
  for (const o of [...ids, ...nos, ...pays, ...a, ...b]) { byId.set(o.id, o); byNo.set(up(o.razorpay_order_id), o); if (o.razorpay_payment_id) byPay.set(o.razorpay_payment_id, o); }
  const orderOf = (e) => byId.get(e.order_uuid) || byNo.get(up(e.order_no)) || byPay.get(e.payment_id) || null;
  const logged = new Set();
  const rows = events.map((e) => { const o = orderOf(e); if (o && e.kind === 'refund') logged.add(o.id); return show(e, o); });
  const ret = new Map(returns.map((r) => [r.order_id, r]));
  for (const o of new Map([...a, ...b].map((x) => [x.id, x])).values()) if (!logged.has(o.id) && isRefund(o)) rows.push(fromOrder(o, ret.get(o.id)));
  return { since: got.since || null, rows: rows.sort((x, y) => y.at - x.at) };
}

async function forOne(db, ref) {
  const uuid = /^[0-9a-f-]{36}$/i.test(ref);
  const { data: order, error } = await db.from('orders').select('*').eq(uuid ? 'id' : 'razorpay_order_id', uuid ? ref : up(ref)).maybeSingle();
  if (error) throw new Error(error.message);
  if (!order) return null;
  const rows = (await log.forOrder(order)).map((e) => show(e, order));
  if (!rows.some((r) => r.kind === 'refund') && isRefund(order)) {
    const { data } = await db.from('return_requests').select('reason').eq('order_id', order.id).limit(1);
    rows.unshift(fromOrder(order, data && data[0]));
  } else if (!rows.length && String(order.status) === 'cancelled' && order.cancellation_reason !== 'payment_failed') {
    const e = log.explainOld(order);
    rows.push({ at: Date.parse(order.cancelled_at || order.updated_at) || 0, kind: 'cancel', old: true, order: order.razorpay_order_id, amount: 0, by: e.by || 'unknown', who: e.by ? log.whoText(e.by) : NOT_KEPT, via: '', how: e.how, reason: e.reason, state: '', gateway: '' });
  }
  return rows.sort((x, y) => x.at - y.at);
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = requireAdmin(event, CORS);
  if (block) return block;
  if (event.httpMethod !== 'GET') return json(405, { error: 'GET only' });
  const q = event.queryStringParameters || {};
  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
    if (q.order) {
      const rows = await forOne(db, String(q.order).trim());
      return rows ? json(200, { rows }) : json(404, { error: 'Order not found' });
    }
    const days = [1, 7, 30, 90].includes(Number(q.days)) ? Number(q.days) : 7;
    const { since, rows } = await history(db, days);
    return json(200, { days, since, total: rows.length, ...totals(rows), rows: rows.slice(0, 2000) });
  } catch (e) { return json(502, { error: `The refund history could not be read: ${e.message}` }); }
};
exports._test = { show, fromOrder, totals, isRefund, history, forOne };

/**
 * Admin: prepaid cashback (utils/cashback) switch and numbers.
 *   GET                      -> { offer, stats }   stats = cashback minted in the last `days` (default 30)
 *   POST { on: true|false }  -> saves the switch (KV catalog "cashback-offer")
 * Owner only (not in the staff allow-list).
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const cashback = require('./utils/cashback');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

/** Pure: totals over cashback rows { code, value_paise, status, source_order_id } + earning order statuses. */
function summarise(cards, statusOf) {
  const out = { issued: 0, issued_rs: 0, used: 0, used_rs: 0, ready: 0, ready_rs: 0, waiting: 0, waiting_rs: 0, void: 0, void_rs: 0, expired: 0, by_amount: {} };
  const { SOLD_STATUSES } = require('./utils/lifetime-sales');
  const now = Date.now();
  for (const c of cards) {
    if (!cashback.isCashback(c)) continue;
    const rs = Math.round(Number(c.value_paise || 0) / 100);
    out.issued += 1; out.issued_rs += rs;
    out.by_amount[rs] = (out.by_amount[rs] || 0) + 1;
    const st = String(statusOf(c.source_order_id) || '').toLowerCase();
    if (c.status === 'redeemed') { out.used += 1; out.used_rs += rs; continue; }
    if (c.expires_at && Date.parse(c.expires_at) < now) { out.expired += 1; continue; }
    if (st && !SOLD_STATUSES.includes(st)) { out.void += 1; out.void_rs += rs; continue; }
    if (st === 'delivered') { out.ready += 1; out.ready_rs += rs; } else { out.waiting += 1; out.waiting_rs += rs; }
  }
  out.average_rs = out.issued ? Math.round((out.issued_rs / out.issued) * 10) / 10 : 0;
  return out;
}

async function stats(db, days) {
  const since = new Date(Date.now() - days * 86400e3).toISOString();
  const cards = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await db.from('scratch_cards')
      .select('code, value_paise, status, source_order_id, expires_at, created_at')
      .like('code', `${cashback.CODE_PREFIX}%`).gte('created_at', since)
      .order('created_at', { ascending: true }).range(from, from + 999);
    if (error) throw new Error(error.message);
    cards.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const ids = [...new Set(cards.map((c) => c.source_order_id).filter(Boolean))];
  const status = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.from('orders').select('razorpay_order_id, status').in('razorpay_order_id', ids.slice(i, i + 200));
    if (error) throw new Error(error.message);
    for (const o of data || []) status.set(o.razorpay_order_id, o.status);
  }
  return { days, since, ...summarise(cards, (id) => status.get(id)) };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = requireAdmin(event, CORS); if (block) return block;
  try {
    if (event.httpMethod === 'POST') {
      let body = {};
      try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Bad JSON' }); }
      if (typeof body.on !== 'boolean') return json(400, { error: 'Send { "on": true } or { "on": false }.' });
      const saved = await cashback.saveOffer(body.on);
      return json(200, { ok: true, offer: cashback.offerSummary(saved), updated_at: saved.updated_at });
    }
    const offer = await cashback.readOffer();
    const days = Math.min(365, Math.max(1, parseInt((event.queryStringParameters || {}).days, 10) || 30));
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
    return json(200, { offer: { ...cashback.offerSummary(offer), updated_at: offer.updated_at }, stats: await stats(db, days) });
  } catch (e) {
    console.error('[admin-cashback]', e.message);
    return json(500, { error: e.message });
  }
};

exports._test = { summarise };

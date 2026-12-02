/**
 * Netlify Function: admin-reship-voided  (owner + staff orders.manage)
 * POST { order_ids: ['IC-…'], dry_run = true }
 *
 * "Ship again" for an order whose AWB the courier (or NimbusPost / iThink)
 * voided while the order is still open here (owner, 3 Dec 2026: "these AWBs are
 * cancelled from NP but they are not being updated. System should push these
 * orders again for shipping or ask whether to refund"). Refunding is the
 * existing ✕ Cancel in Not Picked Up; this is the other choice.
 *
 * Per order, only when the courier says, LIVE, that the AWB is cancelled, or
 * it is still pre-pickup with no courier scan for STALE_DAYS (a dead booking):
 * the dead AWB is filed in previous_tracking_ids and cleared, and a 'shipped'
 * status goes back to its unshipped one (paid / partial_cod_pending /
 * cod_pending), so the order is unshipped again and the next booking (the
 * 21:00 auto-ship, or by hand) gives it a new AWB. No customer message.
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { checkPickups } = require('./utils/pickup-live');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const OPEN = ['shipped', 'paid', 'confirmed', 'cod_pending', 'partial_cod_pending'];
const MAX = 50;
const STALE_DAYS = 14;

/** The status an unshipped copy of this order has (replacements keep theirs). */
function unshippedStatus(o) {
  const s = String(o.status || '').toLowerCase();
  if (s !== 'shipped') return s;
  const kind = require('./utils/not-picked-up').paymentLabel(o);
  return kind === 'partial_cod' ? 'partial_cod_pending' : kind === 'cod' ? 'cod_pending' : kind === 'replacement' ? 'shipped' : 'paid';
}

async function handle(event, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = (deps.requireAdmin || requireAdmin)(event, CORS); if (block) return block;
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const ids = [...new Set((Array.isArray(body.order_ids) ? body.order_ids : []).map((x) => String(x || '').trim()).filter(Boolean))];
  if (!ids.length) return json(400, { error: 'Provide order_ids' });
  if (ids.length > MAX) return json(400, { error: `At most ${MAX} orders per call` });
  const dryRun = body.dry_run !== false;

  const sb = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data: orders, error } = await sb.from('orders').select('*').in('razorpay_order_id', ids);
  if (error) return json(500, { error: error.message });
  const live = await (deps.checkPickups || checkPickups)(orders || []);

  const results = [];
  for (const id of ids) {
    const o = (orders || []).find((x) => x.razorpay_order_id === id);
    if (!o) { results.push({ order_id: id, outcome: 'skipped', reason: 'not found' }); continue; }
    const awb = String(o.tracking_id || '').trim();
    const status = String(o.status || '').toLowerCase();
    if (!awb) { results.push({ order_id: id, outcome: 'skipped', reason: 'no AWB: already unshipped' }); continue; }
    if (!OPEN.includes(status)) { results.push({ order_id: id, outcome: 'skipped', reason: `order is ${status}` }); continue; }
    const l = live.get(o.id) || {};
    // Dead without the word "cancelled": still pre-pickup but no courier scan for
    // STALE_DAYS (old NimbusPost-panel bookings, 3 Dec 2026: Delhivery "Not
    // Picked" since 10 Nov, NimbusPost no longer knows the AWB).
    const lastScan = Date.parse(l.at || o.last_courier_status_at || o.awb_assigned_at || '') || 0;
    const staleDays = lastScan ? (Date.now() - lastScan) / 86400e3 : 0;
    const stale = l.state === 'waiting' && staleDays >= STALE_DAYS;
    if (l.state !== 'cancelled' && !stale) {
      results.push({ order_id: id, awb, outcome: 'skipped', reason: `courier says "${l.status || 'no answer'}"${l.channel ? ` (${l.channel})` : ''}${l.state === 'waiting' ? `, last scan ${Math.floor(staleDays)} d ago (needs ${STALE_DAYS})` : ''}, not cancelled: AWB left as it is` });
      continue;
    }
    const next = unshippedStatus(o);
    if (next === 'shipped') { results.push({ order_id: id, awb, outcome: 'skipped', reason: 'free replacement: re-book it from Replacements' }); continue; }
    const plan = { order_id: id, awb, courier: o.courier_name || '', live: `${l.status} (${l.channel})${stale ? `, no scan for ${Math.floor(staleDays)} days` : ''}`, status_from: status, status_to: next };
    if (dryRun) { results.push({ ...plan, outcome: 'would_reship' }); continue; }
    const { error: upErr } = await sb.from('orders').update({
      tracking_id: null, courier_name: null, tracking_url: null, awb_assigned_at: null,
      last_courier_status: null, last_courier_status_at: null, last_nimbuspost_status: null,
      ...(next !== status ? { status: next } : {}),
    }).eq('id', o.id).eq('tracking_id', awb);
    if (upErr) { results.push({ ...plan, outcome: 'failed', reason: upErr.message }); continue; }
    try {
      const prev = Array.isArray(o.previous_tracking_ids) ? o.previous_tracking_ids : [];
      await sb.from('orders').update({ previous_tracking_ids: [...prev, awb] }).eq('id', o.id);
    } catch { /* history is best effort */ }
    console.log(`[admin-reship-voided] ${id}: dead AWB ${awb} cleared, ${status} -> ${next}`);
    results.push({ ...plan, outcome: 'reshipping' });
  }
  return json(200, { ok: true, dry_run: dryRun, results });
}

exports.handler = (event) => handle(event);
exports._handle = handle;
exports._unshippedStatus = unshippedStatus;

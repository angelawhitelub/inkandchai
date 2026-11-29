/**
 * Scheduled: double-booking-sweep-scheduled -- every 30 min (jobs.toml).
 *
 * Owner, 30 Nov 2026: "cancel the double booking as soon as double booking is
 * done, detect it via auto run program". The Couriers <-> Admin check
 * (admin-xb-reconcile report, last DAYS days) lists every XpressBees and
 * NimbusPost shipment whose order carries a DIFFERENT AWB here (other_awb).
 * Such an extra booking is cancelled only when ALL hold:
 *   1. our order is live here (not cancelled / refunded / delivered / rto);
 *   2. the AWB on our order -- the one the customer was told about -- is
 *      itself live at its courier, asked now (not cancelled). If it is the
 *      dead one, the "extra" is the real parcel: reported, never touched
 *      (XTYZS / IOIA5 / 7W88H, 30 Nov);
 *   3. the extra AWB is still waiting for pickup, asked now.
 * XpressBees: POST shipments2/cancel. NimbusPost: nimbuspost-cancel-stray-awb's
 * cancelStray (its own guards again). Our order row is not changed, nobody is
 * messaged. Moving extras are listed for the owner (ask the courier for RTO).
 *
 * Off switch: DOUBLE_BOOKING_SWEEP=0 (lists only). Admin POST { dry_run }:
 * dry_run defaults to TRUE over HTTP. Last result: KV catalog `double-booking:last`.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const DAYS = 14;
const MAX = 20;
const LIVE_HERE = ['paid', 'confirmed', 'cod_pending', 'partial_cod_pending', 'replacement_pending', 'shipped', 'in_transit', 'out_for_delivery'];
const KEY_LAST = 'double-booking:last';
const norm = (s) => String(s || '').trim().toUpperCase();

/** Live status of one AWB at its courier: { state, cancelled, waiting } or { error }. */
async function liveAwb(awb, courier, deps) {
  try {
    if (/xpress|xbees/i.test(String(courier || ''))) {
      const { liveStatus, CANCELLABLE } = require('./utils/courier-shipment-cancel');
      const state = liveStatus(await (deps.xbTrack || require('./utils/xpressbees').track)(awb));
      return { state, cancelled: /cancel/i.test(state), waiting: CANCELLABLE.test(state) };
    }
    const np = require('./utils/nimbuspost-cancel');
    const rows = await (deps.npTrack || np.trackNimbusShipments)([awb]);
    const row = rows.find((r) => norm(r.awb_number || np.awbFromRow(r)) === norm(awb));
    if (!row) return { error: 'courier does not know it' };
    const state = np.shipmentStatusFromRow(row);
    const s = state.toLowerCase().replace(/[_-]+/g, ' ');
    return { state, cancelled: np.rowIsCancelled(row), waiting: /\b(booked|manifest|pickup scheduled|pickup pending|ready to ship|new|pending|awb assigned)\b/.test(s) && !/\b(picked|transit|delivered|rto|lost)\b/.test(s) };
  } catch (e) {
    return { error: e.message };
  }
}

/** Pure-ish decision for one other_awb row; deps.live / deps.cancel do the talking. */
async function handle(row, { dryRun }, deps) {
  const base = { order_id: row.order_id, extra_awb: row.awb, extra_courier: row.courier, our_awb: row.our_awb, our_courier: row.our_courier, our_status: row.our_status };
  if (!LIVE_HERE.includes(String(row.our_status || '').toLowerCase())) return { ...base, action: 'skip', why: `order is ${row.our_status} here` };
  if (!row.our_awb) return { ...base, action: 'skip', why: 'no AWB on our order' };
  const ours = await deps.live(row.our_awb, row.our_courier);
  if (ours.error) return { ...base, action: 'skip', why: `could not read our AWB: ${ours.error}` };
  if (ours.cancelled) return { ...base, action: 'owner', why: `our AWB ${row.our_awb} is cancelled; the extra ${row.awb} is the live parcel — not touched` };
  const extra = await deps.live(row.awb, row.courier);
  if (extra.error) return { ...base, action: 'skip', why: `could not read the extra AWB: ${extra.error}` };
  if (extra.cancelled) return { ...base, action: 'already_cancelled' };
  if (!extra.waiting) return { ...base, action: 'moving', why: `extra AWB is "${extra.state}" — ask the courier for RTO` };
  if (dryRun) return { ...base, action: 'would_cancel', extra_state: extra.state };
  const r = await deps.cancel(row);
  return { ...base, action: r.ok ? 'cancelled' : 'error', why: r.ok ? undefined : r.error };
}

function realDeps(supabase) {
  return {
    live: (awb, courier) => liveAwb(awb, courier, {}),
    cancel: async (row) => {
      if (/xpress|xbees/i.test(String(row.courier || ''))) {
        try { await require('./utils/xpressbees').cancel(row.awb); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
      }
      const { cancelStray } = require('./nimbuspost-cancel-stray-awb')._test;
      const out = await cancelStray({ orderId: row.order_id, awb: row.awb, dryRun: false }, { supabase });
      return ['cancelled', 'already_cancelled'].includes(out.body.action) ? { ok: true } : { ok: false, error: out.body.error || out.body.action };
    },
  };
}

async function run(supabase, { dryRun }, deps = {}) {
  const rec = require('./admin-xb-reconcile').lib;
  const out = await (deps.report || ((s) => rec.report(s, require('./admin-xpressbees-labels').lib.makeCaller({}), { days: DAYS })))(supabase);
  const rows = (out.rows || []).filter((r) => r.kind === 'other_awb' && r.order_id && r.awb).slice(0, MAX);
  const d = deps.live ? deps : realDeps(supabase);
  const results = [];
  for (const r of rows) results.push(await handle(r, { dryRun }, d));
  return { dry_run: !!dryRun, checked: rows.length, results };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { body = {}; }
  const off = String(process.env.DOUBLE_BOOKING_SWEEP || '') === '0';
  const dryRun = fromCron ? off : (body.dry_run !== false || off);
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const out = await run(supabase, { dryRun });
    const brief = { at: new Date().toISOString(), dry_run: out.dry_run, results: out.results.filter((r) => r.action !== 'skip').map((r) => `${r.order_id} ${r.extra_awb}: ${r.action}${r.why ? ` (${r.why})` : ''}`) };
    console.log(`[double-booking] ${JSON.stringify(brief)}`);
    if (!out.dry_run) await require('@netlify/blobs').getStore('catalog').setJSON(KEY_LAST, brief).catch(() => {});
    return json(200, out);
  } catch (e) {
    console.error('[double-booking]', e.message);
    return json(500, { error: e.message });
  }
};

exports._test = { handle, run, LIVE_HERE };

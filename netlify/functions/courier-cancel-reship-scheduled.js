/**
 * Scheduled: courier-cancel-reship-scheduled -- hourly (jobs.toml).
 *
 * Owner, 6 Dec 2026: "if awb is cancelled it should be pushed or shipped
 * again" ... "make it automatic". An open order whose AWB the courier (or
 * NimbusPost / Amazon / Ekart / XpressBees) cancelled before pickup goes back
 * to Unshipped, so the next booking gives it a new AWB. Same move as the admin
 * "🔁 Ship again" button (admin-reship-voided), done by itself.
 *
 * Candidates: open orders (shipped / paid / COD pending) whose row says the
 * current AWB is cancelled (courier_cancelled_* stamp, last_courier_status or
 * last_nimbuspost_status). Each one moves only when ALL hold:
 *   1. the courier says, LIVE, that this AWB is cancelled (utils/pickup-live);
 *   2. the parcel never moved (shipment_moved_at empty);
 *   3. not a free replacement (those are re-booked from Replacements);
 *   4. not a customer late-cancel (its own refund flow);
 *   5. no OTHER live booking of the order at XpressBees / NimbusPost
 *      (admin-xb-reconcile report): a re-book that never wrote back is the
 *      real parcel, and moving the order would ship it twice. 7 of the first
 *      35 were exactly that (6 Dec);
 *   6. not on the skip list (KV catalog `courier-reship:skip`): orders the
 *      owner voided in order to cancel them (courier-void-stuck), and the
 *      XTYZS / IOIA5 / 7W88H rows whose second AWB is the real one.
 * Also (owner, 21 Dec 2026): orders marked 'rto' that never moved here
 * (utils/courier-reship rtoNeverMoved), booked in the last RTO_LOOKBACK_DAYS.
 * NimbusPost cancels a booking it never picks up, but the carrier's feed calls
 * it "RTO - In Transit". Same checks, same live "cancelled" answer required.
 * No customer message, no refund. While waiting for the new AWB the order is
 * out of revenue and profit (utils/courier-reship awaitingReship).
 *
 * Second pass (owner, 7 Dec: auto-ship them): orders already waiting are
 * looked up at NimbusPost by order number. One live shipment there = the
 * parcel was re-booked by hand and never wrote back: its AWB is attached
 * (shipped, no message). Two or more are listed for a person. The rest are
 * left for the 21:00 auto-ship, which books waiting orders of any age.
 *
 * Off switch: COURIER_CANCEL_RESHIP=0 (lists only). Admin POST { dry_run }:
 * dry_run defaults to TRUE over HTTP. Last result: KV catalog `courier-reship:last`.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const R = require('./utils/courier-reship');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const KEY_LAST = 'courier-reship:last';
const KEY_SKIP = 'courier-reship:skip';
const LOOKBACK_DAYS = 60;
// Never-picked RTOs: 28 days covers the 24 Nov - 10 Dec ones the owner okayed
// on 21 Dec; older ones (25 Oct - 21 Nov) wait for the owner's word.
const RTO_LOOKBACK_DAYS = 28;
const REPORT_DAYS = 45;
const MAX = 40;
const SEED_SKIP = ['IC-20261114-XTYZS', 'IC-20261114-IOIA5', 'IC-20261115-7W88H'];
const up = (s) => String(s || '').trim().toUpperCase();

/** Pure: which candidate rows may be looked at, and why the others are not. */
function screen(rows, { skip = new Set(), otherAwb = new Set() } = {}) {
  const go = [];
  const held = [];
  for (const o of rows || []) {
    const id = o.razorpay_order_id || o.id;
    const rto = R.rtoNeverMoved(o);
    const why = !(R.OPEN.includes(String(o.status || '').toLowerCase()) || rto) ? `order is ${o.status}`
      : !rto && !R.rowSaysCancelled(o) ? 'row does not say the current AWB is cancelled'
        : o.shipment_moved_at ? 'parcel already moved: needs a person'
          : R.isReplacement(o) ? 'free replacement: re-book it from Replacements'
            : o.late_cancel_at ? 'customer late-cancel owns this order'
              : skip.has(up(id)) ? 'on the skip list'
                : otherAwb.has(up(id)) ? 'another live booking of this order exists at the courier'
                  : null;
    if (why) held.push({ order_id: id, awb: o.tracking_id, why });
    else go.push(o);
  }
  return { go, held };
}

async function readSkip(deps) {
  try {
    const store = deps.store || require('@netlify/blobs').getStore('catalog');
    const list = await store.get(KEY_SKIP, { type: 'json' });
    return new Set([...(Array.isArray(list) ? list : []), ...SEED_SKIP].map(up));
  } catch {
    return new Set(SEED_SKIP.map(up));
  }
}

async function run(supabase, { dryRun }, deps = {}) {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86400e3).toISOString();
  const { data, error } = await supabase.from('orders').select('*')
    .in('status', R.OPEN)
    .not('tracking_id', 'is', null)
    .gte('created_at', since)
    .or('courier_cancelled_at.not.is.null,last_courier_status.ilike.%cancel%,last_nimbuspost_status.ilike.%cancel%')
    .limit(500);
  if (error) throw error;
  // Never-picked RTOs (see header). Only the live courier answer moves them.
  const rtoSince = new Date(Date.now() - RTO_LOOKBACK_DAYS * 86400e3).toISOString();
  const rto = await supabase.from('orders').select('*')
    .eq('status', 'rto')
    .not('tracking_id', 'is', null)
    .is('shipment_moved_at', null)
    .is('rto_back_at', null)
    .gte('created_at', rtoSince)
    .limit(200);
  if (rto.error) throw rto.error;
  const seen = new Set();
  const rows = [...(data || []).filter(R.rowSaysCancelled), ...(rto.data || []).filter(R.rtoNeverMoved)]
    .filter((o) => (seen.has(o.id) ? false : seen.add(o.id)));
  if (!rows.length) return { dry_run: !!dryRun, candidates: 0, results: [] };

  const skip = await readSkip(deps);
  // Second bookings the couriers have for these orders. Fails closed: no
  // report, nothing moves this run.
  let otherAwb;
  try {
    const rec = require('./admin-xb-reconcile').lib;
    const rep = await (deps.report || ((s) => rec.report(s, require('./admin-xpressbees-labels').lib.makeCaller({}), { days: REPORT_DAYS })))(supabase);
    otherAwb = new Set((rep.rows || []).filter((r) => r.kind === 'other_awb' && r.order_id).map((r) => up(r.order_id)));
  } catch (e) {
    return { dry_run: !!dryRun, candidates: rows.length, error: `courier check failed, nothing moved: ${e.message}`, results: [] };
  }

  const { go, held } = screen(rows, { skip, otherAwb });
  const batch = go.slice(0, MAX);
  const live = batch.length ? await (deps.checkPickups || require('./utils/pickup-live').checkPickups)(batch) : new Map();
  const results = held.map((h) => ({ ...h, outcome: 'held' }));
  for (const o of batch) {
    const id = o.razorpay_order_id || o.id;
    const awb = String(o.tracking_id).trim();
    const l = live.get(o.id) || {};
    if (l.state !== 'cancelled') { results.push({ order_id: id, awb, outcome: 'skipped', why: `courier says "${l.status || 'no answer'}"` }); continue; }
    const via = String(o.status || '').toLowerCase() === 'rto' ? { via: 'rto_never_picked' } : {};
    if (dryRun) { results.push({ order_id: id, awb, outcome: 'would_reship', status_to: R.unshippedStatus(o), ...via }); continue; }
    const r = await (deps.reshipOrder || R.reshipOrder)(supabase, o, { awb });
    results.push({ order_id: id, awb, courier: o.courier_name || '', ...via, ...r });
  }
  return { dry_run: !!dryRun, candidates: rows.length, results };
}

/** Orders waiting for a new AWB, oldest first. */
async function waitingOrders(supabase) {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86400e3).toISOString();
  const { data, error } = await supabase.from('orders').select('*')
    .in('status', R.UNSHIPPED)
    .is('tracking_id', null)
    .not('previous_tracking_ids', 'is', null)
    .gte('created_at', since)
    .order('created_at', { ascending: true })
    .limit(500);
  if (error) throw error;
  return (data || []).filter(R.awaitingReship);
}

/** Second pass: attach a live NimbusPost re-booking that never wrote back. */
async function restore(supabase, { dryRun }, deps = {}) {
  const waiting = await (deps.waitingOrders || waitingOrders)(supabase);
  if (!waiting.length) return { waiting: 0, results: [] };
  let live;
  try {
    live = await (deps.npLive || R.npLiveShipments)(waiting);
  } catch (e) {
    return { waiting: waiting.length, error: `NimbusPost lookup failed, nothing attached: ${e.message}`, results: [] };
  }
  const results = [];
  for (const o of waiting) {
    const id = o.razorpay_order_id || o.id;
    const hits = live.get(up(id)) || [];
    if (!hits.length) continue;
    if (hits.length > 1) { results.push({ order_id: id, awb: hits.map((h) => h.awb).join(' + '), outcome: 'held', why: 'more than one live NimbusPost shipment: needs a person' }); continue; }
    if (dryRun) { results.push({ order_id: id, awb: hits[0].awb, outcome: 'would_attach', why: hits[0].status }); continue; }
    const r = await (deps.attachLive || R.attachLive)(supabase, o, hits[0]);
    results.push({ order_id: id, awb: hits[0].awb, ...r });
  }
  return { waiting: waiting.length, results };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { body = {}; }
  // Read-only: what NimbusPost v2 returns for these order numbers / AWBs.
  if (!fromCron && body.np_probe) {
    try {
      const v2 = require('./utils/nimbuspost-v2');
      const call = v2.makeV2Caller({});
      const slim = (r) => ({ order_number: r.order_number, order_id: r.order_id, status_tab: r.status_tab, order_status: r.order_status, order_date: r.order_date, channel: r.channel || r.channel_name, ...v2.toShipment(r) });
      const out = {};
      for (const [k, params] of Object.entries(body.np_probe)) {
        const rows = await v2.listOrders(call, params, { max: 50, pageSize: 50 }).catch((e) => [{ error: e.message }]);
        out[k] = rows.map((r) => (r.error ? r : (body.raw ? r : slim(r))));
      }
      if (Array.isArray(body.track_awbs) && body.track_awbs.length) {
        const np = require('./utils/nimbuspost-cancel');
        const rows = await np.trackNimbusShipments(body.track_awbs.slice(0, 10)).catch((e) => [{ error: e.message }]);
        out.track = rows.map((r) => (r.error ? r : { awb: r.awb_number || np.awbFromRow(r), order: np.orderNumberFromRow(r), status: np.shipmentStatusFromRow(r), cancelled: np.rowIsCancelled(r) }));
      }
      return json(200, out);
    } catch (e) { return json(500, { error: e.message }); }
  }
  const off = String(process.env.COURIER_CANCEL_RESHIP || '') === '0';
  const dryRun = fromCron ? off : (body.dry_run !== false || off);
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const out = await run(supabase, { dryRun });
    out.restore = await restore(supabase, { dryRun }).catch((e) => ({ error: e.message, results: [] }));
    const line = (r) => `${r.order_id} ${r.awb}: ${r.outcome}${r.why ? ` (${r.why})` : ''}${r.reason ? ` (${r.reason})` : ''}`;
    const brief = { at: new Date().toISOString(), dry_run: out.dry_run, candidates: out.candidates, error: out.error,
      results: out.results.filter((r) => r.outcome !== 'skipped').map(line),
      waiting: out.restore.waiting, restore_error: out.restore.error, restored: (out.restore.results || []).map(line) };
    console.log(`[courier-reship] ${JSON.stringify(brief)}`);
    if (!out.dry_run) await require('@netlify/blobs').getStore('catalog').setJSON(KEY_LAST, brief).catch(() => {});
    return json(200, out);
  } catch (e) {
    console.error('[courier-reship]', e.message);
    return json(500, { error: e.message });
  }
};

exports._test = { screen, run, restore, waitingOrders, readSkip, SEED_SKIP, KEY_SKIP, RTO_LOOKBACK_DAYS };

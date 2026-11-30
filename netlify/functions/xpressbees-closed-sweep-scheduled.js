/**
 * Scheduled: xpressbees-closed-sweep-scheduled -- hourly (jobs.toml "0 * * * *")
 *
 * Owner rule, 30 Nov 2026: refunded XpressBees orders are stopped the same way
 * as NimbusPost ones (nimbuspost-closed-sweep-scheduled). Refunds are set from
 * many places (admin 💸, PhonePe, Razorpay, returns…) and none of them told
 * XpressBees, so a refunded order's parcel stayed "pending pickup" and went
 * out. The 09:00 cancelled-parcels job only caught them once a day.
 *
 * Every run: our orders of the last DAYS days whose status is exactly
 * `cancelled` or `refunded`, carrying an XpressBees AWB that is not already
 * recorded as cancelled. Each AWB is asked LIVE at XpressBees
 * (utils/courier-shipment-cancel cancelCourierShipment) and cancelled only
 * while it still waits for pickup; one already moving is noted in KV and not
 * asked again (the 09:00 job tells the owner to ask for an RTO).
 *
 * Never touched: partially_refunded / refund_pending / any live status (a part
 * refund keeps shipping). Our order status is not changed and nobody is
 * messaged; a cancelled AWB is recorded as last_courier_status 'cancelled'.
 *
 * Off switch: XB_CLOSED_SWEEP=0 (lists only). Admin POST { dry_run } --
 * dry_run defaults to TRUE over HTTP. Last result in KV catalog
 * `xb-closed-sweep:last`.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { cancelCourierShipment, recordCourierCancel } = require('./utils/courier-shipment-cancel');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const DAYS = 21;
const MAX_CHECKS = 25;
const CLOSED = ['cancelled', 'refunded'];
const KEY_LAST = 'xb-closed-sweep:last';
const KEY_MOVING = 'xb-closed-sweep:moving';   // { [order id]: iso } -- past pickup, don't ask again

async function candidates(db, now) {
  const { data, error } = await db.from('orders')
    .select('id,razorpay_order_id,status,courier_name,tracking_id,last_courier_status,created_at')
    .in('status', CLOSED)
    .ilike('courier_name', '%xpress%')
    .not('tracking_id', 'is', null)
    .gte('created_at', new Date(now - DAYS * 86400e3).toISOString())
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) throw new Error(`orders lookup failed: ${error.message}`);
  return (data || []).filter((o) => String(o.tracking_id || '').trim()
    && String(o.last_courier_status || '').toLowerCase() !== 'cancelled');
}

async function run(db, { dryRun }, deps = {}) {
  const now = deps.now || Date.now();
  const store = deps.store || require('@netlify/blobs').getStore('catalog');
  const moving = (await store.get(KEY_MOVING, { type: 'json' }).catch(() => null)) || {};
  const all = (await candidates(db, now)).filter((o) => !moving[o.id]);
  const take = all.slice(0, MAX_CHECKS);
  const out = { dry_run: !!dryRun, closed_with_awb: all.length, left_for_next_run: Math.max(0, all.length - take.length),
    cancelled: [], would_check: [], already: [], moving: [], failed: [] };
  const line = (o, extra = {}) => ({ order_id: o.razorpay_order_id, status: o.status, awb: o.tracking_id, ...extra });

  for (const o of take) {
    if (dryRun) { out.would_check.push(line(o)); continue; }
    let r;
    try { r = await (deps.cancel || cancelCourierShipment)(o); } catch (e) { r = { action: 'error', message: e.message }; }
    await (deps.record || recordCourierCancel)(db, o.id, r);
    if (r.action === 'cancelled') out.cancelled.push(line(o, { was: r.state }));
    else if (r.action === 'already_cancelled') out.already.push(line(o));
    else if (r.action === 'moving') { out.moving.push(line(o, { state: r.state })); moving[o.id] = new Date(now).toISOString(); }
    else out.failed.push(line(o, { error: r.message || r.action }));
  }
  if (!dryRun && out.moving.length) {
    // Forget entries older than the window so the map stays small.
    for (const [id, at] of Object.entries(moving)) if (now - Date.parse(at) > DAYS * 86400e3) delete moving[id];
    await store.setJSON(KEY_MOVING, moving).catch(() => {});
  }
  return out;
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { body = {}; }
  const off = String(process.env.XB_CLOSED_SWEEP || '') === '0';
  const dryRun = fromCron ? off : (body.dry_run !== false || off);
  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const out = await run(db, { dryRun });
    const brief = { at: new Date().toISOString(), dry_run: out.dry_run, closed_with_awb: out.closed_with_awb,
      cancelled: out.cancelled.map((x) => x.order_id), moving: out.moving.map((x) => x.order_id),
      failed: out.failed.map((x) => `${x.order_id}: ${x.error}`) };
    console.log(`[xb-closed-sweep] ${JSON.stringify(brief)}`);
    if (!out.dry_run) await require('@netlify/blobs').getStore('catalog').setJSON(KEY_LAST, brief).catch(() => {});
    return json(200, out);
  } catch (e) {
    console.error('[xb-closed-sweep]', e.message);
    return json(500, { error: e.message });
  }
};

exports._test = { run, candidates, CLOSED, DAYS };

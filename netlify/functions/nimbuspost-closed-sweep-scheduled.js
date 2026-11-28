/**
 * Scheduled: nimbuspost-closed-sweep-scheduled -- hourly (jobs.toml "0 * * * *")
 *
 * Owner rule, 29 Nov 2026: "if status is refunded/cancelled np order should be
 * marked as cancelled scope". IC-CW-20261114-D2417 was refunded here but its
 * DTDC parcel was still waiting for pickup in NimbusPost: refunds are set from
 * half a dozen places (admin 💸, PhonePe webhook/retries, Razorpay, returns…)
 * and none of them told NimbusPost, and the 09:00 cancelled-parcels job only
 * stops CANCELLED orders and only ones that already have an AWB. Orders also
 * reach NimbusPost through the panel's channel import, which leaves no
 * nimbus_pushed_at here, so this works from NimbusPost's own order list.
 *
 * Every run: list NimbusPost orders of the last DAYS days, keep the ones still
 * before pickup (New / booked / pickup pending…), match each to our order by
 * number (re-push suffixes -c/-c2 stripped), and for every order that is
 * exactly `cancelled` or `refunded` here, cancel the NimbusPost order FOR GOOD
 * (v2 POST /v2/orders/{id}/cancel, scope "order" -- utils/nimbuspost-order-cancel
 * cancelRows). The AWB is voided with it and nothing is left in New to be
 * booked again.
 *
 * Never touched: partially_refunded / refund_pending / any live status (a part
 * refund keeps shipping), and anything NimbusPost says is past pickup.
 * Our order row is not changed and nobody is messaged.
 *
 * Off switch: NP_CLOSED_SWEEP=0 (lists only). Admin POST { dry_run } --
 * dry_run defaults to TRUE over HTTP, so a manual call changes nothing.
 * Last result in KV catalog `np-closed-sweep:last`.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const v2 = require('./utils/nimbuspost-v2');
const { cancelRows, classify, baseNumber } = require('./utils/nimbuspost-order-cancel');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const DAYS = 21;
const MAX_CANCELS = 25;          // NimbusPost allows 60 calls a minute per key
const CLOSED = ['cancelled', 'refunded'];
const KEY_LAST = 'np-closed-sweep:last';

/** Pure: which NimbusPost rows to cancel, given our statuses by order number. */
function pick(npRows, statusByNumber) {
  const out = [];
  for (const r of npRows || []) {
    if (!r || !r.order_id || classify(r) !== 'cancel') continue;
    const num = baseNumber(r.order_number);
    const st = String(statusByNumber.get(num) || '').toLowerCase();
    if (CLOSED.includes(st)) out.push({ row: r, number: num, status: st });
  }
  return out;
}

async function statuses(db, numbers) {
  const map = new Map();
  const list = [...new Set(numbers.filter(Boolean))];
  for (let i = 0; i < list.length; i += 200) {
    const chunk = list.slice(i, i + 200);
    const { data, error } = await db.from('orders').select('razorpay_order_id,status').in('razorpay_order_id', chunk);
    if (error) throw new Error(`orders lookup failed: ${error.message}`);
    for (const o of data || []) map.set(String(o.razorpay_order_id).toUpperCase(), o.status);
  }
  return map;
}

async function run(db, { dryRun }, deps = {}) {
  const call = deps.call || v2.makeV2Caller(deps);
  const now = deps.now || Date.now();
  const rows = await (deps.listOrders || v2.listOrders)(call, {
    order_status: 'all',
    date_from: new Date(now - DAYS * 86400e3).toISOString(),
    date_to: new Date(now).toISOString(),
  }, { max: 6000 });
  const open = rows.filter((r) => r && classify(r) === 'cancel');
  const byNumber = await statuses(db, open.map((r) => baseNumber(r.order_number)));
  const picks = pick(open, byNumber);
  const take = picks.slice(0, MAX_CANCELS);
  const res = await (deps.cancelRows || cancelRows)(call, take.map((p) => p.row), {
    dryRun, reason: 'Order cancelled or refunded by the store',
  });
  const statusOf = new Map(take.map((p) => [String(p.row.order_id), p.status]));
  const tag = (x) => ({ ...x, our_status: statusOf.get(String(x.order_id)) });
  return {
    dry_run: !!dryRun,
    np_orders: rows.length,
    np_open: open.length,
    closed_here: picks.length,
    left_for_next_run: Math.max(0, picks.length - take.length),
    cancelled: (res.cancelled || []).map(tag),
    would_cancel: (res.would_cancel || []).map(tag),
    moving: (res.moving || []).map(tag),
    already: (res.already || []).length,
    failed: (res.failed || []).map(tag),
  };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { body = {}; }
  const off = String(process.env.NP_CLOSED_SWEEP || '') === '0';
  const dryRun = fromCron ? off : (body.dry_run !== false || off);
  if (!v2.configured()) return json(503, { error: 'NimbusPost v2 key not configured' });
  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const out = await run(db, { dryRun });
    const brief = { at: new Date().toISOString(), dry_run: out.dry_run, closed_here: out.closed_here, cancelled: out.cancelled.map((x) => x.order_number), moving: out.moving.map((x) => x.order_number), failed: out.failed.map((x) => `${x.order_number}: ${x.error}`) };
    console.log(`[np-closed-sweep] ${JSON.stringify(brief)}`);
    if (!out.dry_run) await require('@netlify/blobs').getStore('catalog').setJSON(KEY_LAST, brief).catch(() => {});
    return json(200, out);
  } catch (e) {
    console.error('[np-closed-sweep]', e.message);
    return json(500, { error: e.message });
  }
};

exports._test = { pick, run, CLOSED, DAYS };

/**
 * RTO parcels back on the warehouse shelf (owner, 30 Nov 2026): "start
 * recording rto orders and add their stock in /admin/pick/ — once order gets
 * rto delivered it should automatically store that book qty".
 *
 * Every RTO order (status rto / rto_delivered, or rto_back_at stamped whatever
 * the status is now; COD or prepaid; last DAYS days)
 * is checked until its parcel is DELIVERED BACK to us -- the same proof the
 * RTO refunds use (utils/rto-refund): XpressBees RT-DL, NimbusPost "RTO
 * Delivered", or rto_back_at already stamped by courier-status-sync / the
 * refund job. Our status 'rto' alone is not enough: it is set the moment the
 * parcel is turned round. Then, once per order:
 *   - its books go onto the pick app's shelf (KV warehouse:inventory, same
 *     merge as a photo scan), and
 *   - it is recorded in KV warehouse:rto-returns { orders: { <no>: entry } }
 *     with the books, the scan and when it was added; rto_back_at is stamped.
 *
 * The very first run only records what is ALREADY back (baseline, nothing
 * added): those parcels may have been shelved, sold or counted by hand long
 * ago. The pick app lists them with an "Add to shelf" button.
 *
 * Tracking is re-asked at most every RECHECK_MS per order, MAX_XB XpressBees
 * lookups a run (one call each; NimbusPost is one bulk call).
 */
const rto = require('./rto-refund');
const { itemsOf } = require('./not-picked-up');
const wp = require('./warehouse-pick');

const KEY_LOG = 'warehouse:rto-returns';
const KEY_INV = 'warehouse:inventory';
const DAYS = 60;
const RECHECK_MS = 3 * 3600e3;
const MAX_XB = 100;
const KEEP = 1500;

/** Pure: the books of an RTO parcel, for the shelf. */
function shelfItems(order) {
  return itemsOf(order).map((i) => ({ title: String(i.title || '').trim(), qty: Math.max(1, Number(i.qty) || 1), ...(i.img ? { img: i.img } : {}) })).filter((i) => i.title);
}

async function readLog(store) {
  const v = await store.get(KEY_LOG, { type: 'json' }).catch(() => null);
  return v && typeof v === 'object' && v.orders ? v : { orders: {}, checked: {}, baseline_at: null };
}

/** Pure: prune old check stamps and keep the newest KEEP entries. */
function prune(log, now) {
  const checked = {};
  for (const [k, t] of Object.entries(log.checked || {})) if (now - t < 7 * 86400e3) checked[k] = t;
  const orders = Object.fromEntries(Object.entries(log.orders || {}).sort((a, b) => String(b[1].back_seen_at).localeCompare(String(a[1].back_seen_at))).slice(0, KEEP));
  return { ...log, checked, orders };
}

/**
 * deps: { supabase, store, xbTrack(awb), npTrackMany(awbs), now, dryRun }
 * -> { checked, back, added:[{order_id, books}], baseline:[...], waiting, errors }
 */
async function run(deps) {
  const { supabase, store } = deps;
  const now = deps.now || Date.now();
  const dryRun = !!deps.dryRun;
  const xbTrack = deps.xbTrack || ((awb) => require('./xpressbees').track(awb));
  const npTrackMany = deps.npTrackMany || rto.npTrackMany;
  const log = await readLog(store);
  const baseline = !log.baseline_at;
  const since = new Date(now - DAYS * 86400e3).toISOString();

  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('orders')
      .select('id, razorpay_order_id, status, created_at, cart_items, tracking_id, courier_name, rto_back_at')
      // Also anything stamped back with us whose status has moved on since
      // (a prepaid RTO refunded by rto-auto-refund in between two runs).
      .or('status.in.(rto,rto_delivered),rto_back_at.not.is.null').gte('created_at', since)
      .order('created_at', { ascending: true }).range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const todo = rows.filter((o) => o.razorpay_order_id && !log.orders[o.razorpay_order_id]);
  const out = { baseline, rto_orders: rows.length, checked: 0, back: 0, added: [], baseline_recorded: [], waiting: 0, errors: [] };

  // Already proven back: stamped by courier-status-sync / the refund job, or XpressBees' own RTO Delivered status.
  const proven = [], ask = [];
  for (const o of todo) {
    if (o.rto_back_at || o.status === 'rto_delivered') proven.push({ o, scan: o.rto_back_at ? `back ${o.rto_back_at}` : 'status rto_delivered' });
    else if (o.tracking_id && !(log.checked[o.razorpay_order_id] && now - log.checked[o.razorpay_order_id] < RECHECK_MS)) ask.push(o);
    else out.waiting += 1;
  }
  // Never-asked first, then the longest since asked, so every parcel takes its turn.
  const lastAsked = (o) => log.checked[o.razorpay_order_id] || 0;
  const xbAsk = ask.filter((o) => rto.courierFor(o.tracking_id) === 'xpressbees').sort((a, b) => lastAsked(a) - lastAsked(b)).slice(0, MAX_XB);
  const npAsk = ask.filter((o) => rto.courierFor(o.tracking_id) === 'nimbuspost');
  out.waiting += ask.length - xbAsk.length - npAsk.length;
  let npRows = new Map();
  if (npAsk.length) {
    try { npRows = await npTrackMany(npAsk.map((o) => o.tracking_id)); } catch (e) { out.errors.push(`NimbusPost tracking: ${e.message}`); }
  }
  for (const o of [...xbAsk, ...npAsk]) {
    out.checked += 1;
    let check;
    if (rto.courierFor(o.tracking_id) === 'xpressbees') {
      try { check = rto.xbReturnedToOrigin(await xbTrack(o.tracking_id), o.tracking_id); } catch (e) { check = { verified: false, reason: e.message }; }
    } else check = rto.npReturnedToOrigin(npRows.get(String(o.tracking_id).trim()), o.tracking_id);
    log.checked[o.razorpay_order_id] = now;
    if (check.verified) proven.push({ o, scan: check.scan, stamp: true }); else out.waiting += 1;
  }

  let inv = null;
  const at = new Date(now).toISOString();
  for (const { o, scan, stamp } of proven) {
    out.back += 1;
    const books = shelfItems(o);
    const entry = { order_id: o.razorpay_order_id, awb: o.tracking_id || '', courier: o.courier_name || '', books, scan: String(scan || '').slice(0, 160), back_seen_at: at, stocked_at: null, baseline };
    if (!baseline && books.length) {
      if (!inv) inv = ((await store.get(KEY_INV, { type: 'json' }).catch(() => null)) || {}).items || {};
      inv = wp.applyToInventory(inv, books, { mode: 'add', now: at }).inventory;
      entry.stocked_at = at;
      out.added.push({ order_id: entry.order_id, books });
    } else if (baseline) out.baseline_recorded.push(entry.order_id);
    log.orders[entry.order_id] = entry;
    if (stamp && !dryRun && !o.rto_back_at) {
      await supabase.from('orders').update({ rto_back_at: at }).eq('id', o.id).is('rto_back_at', null).then(() => {}, () => {});
    }
  }
  if (dryRun) return out;
  if (inv) await store.setJSON(KEY_INV, { items: inv, updated_at: at });
  await store.setJSON(KEY_LOG, prune({ ...log, baseline_at: log.baseline_at || at, updated_at: at }, now));
  return out;
}

/** Put a recorded-but-not-added return's books on the shelf (pick app button). */
async function stockOne(store, orderId, now = Date.now()) {
  const log = await readLog(store);
  const e = log.orders[orderId];
  if (!e) throw new Error('Not a recorded RTO return');
  if (e.stocked_at) return { already: true, entry: e };
  const at = new Date(now).toISOString();
  const inv = ((await store.get(KEY_INV, { type: 'json' }).catch(() => null)) || {}).items || {};
  const next = wp.applyToInventory(inv, e.books || [], { mode: 'add', now: at }).inventory;
  await store.setJSON(KEY_INV, { items: next, updated_at: at });
  e.stocked_at = at; e.stocked_by = 'hand';
  await store.setJSON(KEY_LOG, log);
  return { entry: e, books: Object.values(next).reduce((n, i) => n + i.qty, 0) };
}

/** Newest first, for the pick app. */
async function list(store, limit = 200) {
  const log = await readLog(store);
  const rows = Object.values(log.orders).sort((a, b) => String(b.back_seen_at).localeCompare(String(a.back_seen_at))).slice(0, limit);
  return { baseline_at: log.baseline_at, rows, total: Object.keys(log.orders).length };
}

module.exports = { run, stockOne, list, shelfItems, prune, KEY_LOG, DAYS };

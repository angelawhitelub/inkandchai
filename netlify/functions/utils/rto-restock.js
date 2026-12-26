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
 *
 * "Once" depends on the log remembering every order the query can still
 * return, so entries are dropped by AGE (past the DAYS window), never by count:
 * until 26 Dec 2026 only the newest 1,500 were kept, ~500 older returns were
 * forgotten every hour and their books added again each time. The first run
 * on such an old log (no kept_since) writes the forgotten returns back without
 * adding their books. Only that run may judge by rto_back_at: courier-status-sync
 * stamps the courier's own time, which can be hours before anything here saw it.
 *
 * A return that came back damaged, or without our book in it, is marked bad
 * (markBad): its books come off the shelf and are never added again.
 */
const rto = require('./rto-refund');
const { itemsOf } = require('./not-picked-up');
const wp = require('./warehouse-pick');

const KEY_LOG = 'warehouse:rto-returns';
const KEY_INV = 'warehouse:inventory';
const DAYS = 60;
const RECHECK_MS = 3 * 3600e3;
const MAX_XB = 100;
const KEEP_DAYS = DAYS + 5;             // an entry outlives its order's place in the query
const BAD = { damaged: 'Damaged', missing: 'Our book was not inside' };

/** Pure: the books of an RTO parcel, for the shelf. */
function shelfItems(order) {
  return itemsOf(order).map((i) => ({ title: String(i.title || '').trim(), qty: Math.max(1, Number(i.qty) || 1), ...(i.img ? { img: i.img } : {}) })).filter((i) => i.title);
}

// A failed read must stop the run, not look like an empty log or an empty shelf.
async function readLog(store) {
  const v = await store.get(KEY_LOG, { type: 'json' });
  return v && typeof v === 'object' && v.orders ? v : { orders: {}, checked: {}, baseline_at: null };
}
const readInv = async (store) => ((await store.get(KEY_INV, { type: 'json' })) || {}).items || {};

/** Pure: drop old check stamps, and entries too old for the query to ask about again. */
function prune(log, now) {
  const checked = {};
  for (const [k, t] of Object.entries(log.checked || {})) if (now - t < 7 * 86400e3) checked[k] = t;
  const orders = Object.fromEntries(Object.entries(log.orders || {}).filter(([, e]) => !(now - Date.parse(e.back_seen_at) > KEEP_DAYS * 86400e3)));
  return { ...log, checked, orders };
}

/**
 * deps: { supabase, store, xbTrack(awb), npTrackMany(awbs), now, dryRun }
 * -> { checked, back, added:[{order_id, books}], baseline_recorded:[...], remembered:[...], bad:[...], waiting, errors }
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
  // Marked bad before the courier's own scan was seen (pending): still to be proven.
  const todo = rows.filter((o) => o.razorpay_order_id && (!log.orders[o.razorpay_order_id] || log.orders[o.razorpay_order_id].pending));
  const out = { baseline, rto_orders: rows.length, checked: 0, back: 0, added: [], baseline_recorded: [], remembered: [], bad: [], waiting: 0, errors: [] };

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
  const lastRun = Date.parse(log.updated_at || '') || 0;
  const startedAt = Date.parse(log.baseline_at || '') || 0;
  const entries = {};
  for (const { o, scan, stamp } of proven) {
    out.back += 1;
    const books = shelfItems(o);
    const known = log.orders[o.razorpay_order_id];                       // only a pending "bad" one
    const entry = { order_id: o.razorpay_order_id, awb: o.tracking_id || '', courier: o.courier_name || '', books, scan: String(scan || '').slice(0, 160), back_seen_at: at, stocked_at: null, baseline };
    const stamped = Date.parse(o.rto_back_at || '') || 0;
    if (known && known.bad) {
      entry.bad = known.bad;
      out.bad.push(entry.order_id);
    } else if (baseline) out.baseline_recorded.push(entry.order_id);
    else if (!log.kept_since && stamped && stamped <= lastRun) {
      // An earlier run dealt with it and the old log lost it: remember, add nothing.
      entry.back_seen_at = new Date(stamped).toISOString();
      entry.baseline = stamped <= startedAt + 5 * 60e3;
      if (!entry.baseline && books.length) entry.stocked_at = entry.back_seen_at;
      entry.remembered = at;
      out.remembered.push(entry.order_id);
    } else if (books.length) {
      if (!inv) inv = await readInv(store);
      inv = wp.applyToInventory(inv, books, { mode: 'add', now: at }).inventory;
      entry.stocked_at = at;
      out.added.push({ order_id: entry.order_id, books });
    }
    entries[entry.order_id] = entry;
    if (stamp && !dryRun && !o.rto_back_at) {
      await supabase.from('orders').update({ rto_back_at: at }).eq('id', o.id).is('rto_back_at', null).then(() => {}, () => {});
    }
  }
  if (dryRun) return out;
  // The tracking calls take a while: put this run on top of the log as it is
  // now, so a return marked bad in the app meanwhile stays marked.
  const latest = await readLog(store);
  for (const [id, e] of Object.entries(entries)) {
    const cur = latest.orders[id];
    if (cur && cur.bad && !e.bad) {
      e.bad = cur.bad;
      if (e.stocked_at === at) {
        inv = wp.deduct(inv, [{ items: e.books }]).inventory;
        e.bad = { ...e.bad, was_stocked: true };
      }
      e.stocked_at = null;
    }
    latest.orders[id] = e;
  }
  if (inv) await store.setJSON(KEY_INV, { items: inv, updated_at: at });
  await store.setJSON(KEY_LOG, prune({ ...latest, checked: log.checked, baseline_at: log.baseline_at || at, kept_since: log.kept_since || at, updated_at: at }, now));
  return out;
}

/** Put a recorded-but-not-added return's books on the shelf (pick app button). */
async function stockOne(store, orderId, now = Date.now()) {
  const log = await readLog(store);
  const e = log.orders[orderId];
  if (!e) throw new Error('Not a recorded RTO return');
  if (e.bad) throw new Error('This return is marked as ' + (BAD[e.bad.reason] || 'bad').toLowerCase() + '. Undo that first.');
  if (e.stocked_at) return { already: true, entry: e };
  const at = new Date(now).toISOString();
  const next = wp.applyToInventory(await readInv(store), e.books || [], { mode: 'add', now: at }).inventory;
  await store.setJSON(KEY_INV, { items: next, updated_at: at });
  e.stocked_at = at; e.stocked_by = 'hand';
  await store.setJSON(KEY_LOG, log);
  return { entry: e, books: Object.values(next).reduce((n, i) => n + i.qty, 0) };
}

/**
 * The parcel was opened and its book cannot be sold (damaged) or is not in it
 * (missing). Off the shelf if it was on it, once; never added again.
 * findOrder(code) -> order row, for a parcel the hourly run has not seen yet.
 */
async function markBad(store, orderId, reason, { now = Date.now(), findOrder } = {}) {
  if (!BAD[reason]) throw new Error('Say if the book is damaged or missing');
  const log = await readLog(store);
  const at = new Date(now).toISOString();
  let e = log.orders[orderId];
  if (!e) {
    const o = findOrder ? await findOrder(orderId) : null;
    if (!o || o.razorpay_order_id !== orderId) throw new Error('Not a returned parcel');
    e = pendingEntry(o, at);
  }
  const off = !!e.stocked_at;
  if (off) {
    const inv = wp.deduct(await readInv(store), [{ items: e.books || [] }]).inventory;
    await store.setJSON(KEY_INV, { items: inv, updated_at: at });
  }
  e.bad = { reason, at, was_stocked: off || !!(e.bad && e.bad.was_stocked) };
  e.stocked_at = null;
  log.orders[orderId] = e;
  await store.setJSON(KEY_LOG, log);
  return { entry: e, taken_off: off };
}

/** Undo markBad: the books go back if they had been on the shelf. */
async function clearBad(store, orderId, { now = Date.now() } = {}) {
  const log = await readLog(store);
  const e = log.orders[orderId];
  if (!e || !e.bad) return { entry: e || null, put_back: false };
  const back = !!e.bad.was_stocked;
  delete e.bad;
  if (back) {
    const at = new Date(now).toISOString();
    const inv = wp.applyToInventory(await readInv(store), e.books || [], { mode: 'add', now: at }).inventory;
    await store.setJSON(KEY_INV, { items: inv, updated_at: at });
    e.stocked_at = at;
  } else if (e.pending) delete log.orders[orderId];                      // the hourly run takes it from here
  await store.setJSON(KEY_LOG, log);
  return { entry: e, put_back: back };
}

/** Pure: a return the hourly run has not proven yet. */
const pendingEntry = (o, at) => ({ order_id: o.razorpay_order_id, awb: o.tracking_id || '', courier: o.courier_name || '', books: shelfItems(o), scan: '', back_seen_at: at, stocked_at: null, baseline: false, pending: true });

const isReturn = (o) => !!o && (o.status === 'rto' || o.status === 'rto_delivered' || !!o.rto_back_at);

/** Newest first, for the pick app; with q, the return whose order number or AWB ends in it. */
async function list(store, { limit = 200, q = '', findOrder } = {}) {
  const log = await readLog(store);
  const all = Object.values(log.orders).sort((a, b) => String(b.back_seen_at).localeCompare(String(a.back_seen_at)));
  const base = { baseline_at: log.baseline_at, total: all.length };
  const code = String(q || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (!code) return { ...base, rows: all.slice(0, limit) };
  if (code.length < 5) return { ...base, rows: [] };
  let rows = all.filter((e) => String(e.order_id).toUpperCase().endsWith(code) || String(e.awb).toUpperCase().endsWith(code)).slice(0, 20);
  if (!rows.length && findOrder) {
    const o = await findOrder(code);
    if (isReturn(o)) rows = [pendingEntry(o, null)];
  }
  return { ...base, rows };
}

/** The order behind a full order number, its last characters, or an AWB. */
async function findReturn(supabase, code) {
  const c = String(code || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (c.length < 5) return null;
  const cols = 'id, razorpay_order_id, status, created_at, cart_items, tracking_id, courier_name, rto_back_at';
  for (const [col, op, v] of [['razorpay_order_id', 'ilike', '%' + c], ['tracking_id', 'eq', c]]) {
    const { data, error } = await supabase.from('orders').select(cols).filter(col, op, v).order('created_at', { ascending: false }).limit(5);
    if (error) throw new Error(error.message);
    const hit = (data || []).find(isReturn);
    if (hit) return hit;
  }
  return null;
}

module.exports = { run, stockOne, markBad, clearBad, list, findReturn, shelfItems, prune, KEY_LOG, DAYS, BAD };

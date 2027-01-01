/**
 * XpressBees Auto-ship (owner, 29 Nov 2026): "automatically ships orders on a
 * specific time. First check serviceable pincodes of xb, then the amount it
 * needs to ship those orders, then attempt recharge from cod remittance, then
 * ship" -- and "it should clear cancelled orders first from panel".
 *
 * One run, held by the XbBookingJob Durable Object (mode 'auto'; one job at a
 * time, shared with the manual "Book on XpressBees (API)" button), in phases,
 * each phase its own alarm (step() below):
 *   clear    xpressbees-queue-cleanup runCleanup: cancelled / refunded /
 *            shipped-elsewhere rows leave the XpressBees panel's Pending.
 *   list     the same order set as the button (listCandidates, 7 days, holds
 *            for pre-orders / handling time / fresh orders respected).
 *   preview  every order priced on Surface Xpressbees 0.5 kg, else Air 0.5 kg
 *            (xpressbees-ship xbCouriers), 30 per alarm, books nothing. Quotes
 *            are saved 12 h, so the booking reuses them.
 *   fund     wallet balance vs that freight + ₹200 buffer; a shortfall is
 *            recharged FROM THE COD REMITTANCE (no card, no bank). At least
 *            ₹1,000 (the panel's remittance minimum), never more than the
 *            remittance due, no other cap (owner). Interrupted part-way, it is
 *            never retried: a second recharge is worse than a short wallet.
 *   book     the priced orders, 12 per alarm; stops when the wallet runs out.
 *            An order the Sales Channel already put in the panel's Pending is
 *            refused by the API ("Order number already in use"); that row is
 *            then shipped with the panel's own Ship call (panel_ship).
 *   np       orders XpressBees cannot serve (it does not deliver to the pincode,
 *            offers neither 0.5 kg service, or is full there) are pushed to NimbusPost
 *            (owner chose auto-push), 25 per alarm, with xb_unserviceable.
 * Then one email to the owner with every step, and the result in KV
 * `auto-ship:last` for the admin card.
 *
 * Schedule: 21:00 IST ("30 15 * * *"), only while the admin switch is ON (KV
 * catalog `auto-ship`, default OFF). A dry run does every read (cleanup plan,
 * prices, balance, remittance due, recharge preview) and moves no money,
 * cancels nothing, books nothing, pushes nothing, emails nobody.
 *
 * HTTP (owner): GET or { action:'status' } -> { on, last, job };
 * { action:'set', on }; { action:'start', dry_run } -- dry_run defaults TRUE.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const wallet = require('./utils/xpressbees-wallet');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const KEY = 'auto-ship';
const KEY_LAST = 'auto-ship:last';
// Owner, 3 Dec: a real run started from the admin before 9 PM IST stands in
// for that night's scheduled run (the 9 PM run is skipped that day only).
const KEY_MANUAL = 'auto-ship:manual';
const SCHEDULE_MIN = 21 * 60;           // 9:00 PM IST, wrangler cron "30 15 * * *"
const IST_MS = 330 * 60 * 1000;
const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
const istMinute = (ms) => { const d = new Date(ms + IST_MS); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
// The record a real admin run leaves, or null when it is too late to matter today.
function manualMark(now = Date.now()) {
  return istMinute(now) < SCHEDULE_MIN ? { day: istDay(now), at: new Date(now).toISOString(), by: 'admin' } : null;
}
// Should the scheduled run at `now` stand down for an earlier real run today?
function skipScheduled(mark, now = Date.now()) {
  return !!(mark && mark.day && mark.day === istDay(now));
}
const BUFFER = 200;
const DAYS = 7;                       // owner, 30 Nov: only orders of the last 7 days
const CHUNK = { preview: 30, book: 12, np: 25, npq: 20, npb: 12 };   // npq/npb: NimbusPost allows 60 calls a minute
// Not XpressBees' to ship: on to NimbusPost. 'capacity' (24 Dec): it refuses the
// same areas night after night, and those orders sat unshipped for weeks.
// 'returned_courier' (29 Dec): XpressBees already brought this parcel back once.
const UNSERVICEABLE = new Set(['pincode', 'no_service', 'capacity', 'returned_courier']);
const VERIFY_DELAY = 3 * 60 * 1000;   // XpressBees showed late AWBs within minutes
const NP_WAIT = 2 * 60 * 1000;        // pushed orders reach NimbusPost's New tab

async function recover(ids) {
  return require('./admin-xb-reconcile').lib.recover(ids, { days: 10 });
}
const kv = () => require('@netlify/blobs').getStore('catalog');

async function readSwitch(store = kv()) {
  const v = await store.get(KEY, { type: 'json' }).catch(() => null);
  return { on: !!(v && v.on), at: (v && v.at) || null };
}

// ── what each phase does ────────────────────────────────────────────────────

async function clear({ dryRun }, deps = {}) {
  try {
    const run = deps.runCleanup || require('./xpressbees-queue-cleanup-scheduled').runCleanup;
    const r = await run({}, { dryRun });
    return { ok: r.ok !== false, dry_run: !!dryRun, to_cancel: Number(r.to_cancel) || 0, cleared: (r.cancelled || []).length, failed: Array.isArray(r.failed) ? r.failed.length : (Number(r.failed) || 0), error: r.error || '' };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function candidates(deps = {}) {
  const ship = require('./xpressbees-ship');
  const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const complaints = require('./utils/pickup-complaints');
  const [c, marks] = await Promise.all([(deps.listCandidates || ship.listCandidates)(db, DAYS, { reship: true }), (deps.readMarks || complaints.readMarks)()]);
  return {
    // Customers who complained about the pickup are booked first (owner, 1 Jan 2027):
    // it decides who gets a courier when the wallet runs short.
    ids: complaints.complaintsFirst([...new Set(c.ready.map((r) => String(r.order_id)))], marks, (id) => id).slice(0, 1000),
    held: c.held.map((h) => ({ order_id: h.order_id, kind: h.kind, reason: h.reason })),
  };
}

/** Keep only what the run needs from a price-check chunk. */
function slim(r) {
  return {
    booked: (r.booked || []).map((b) => ({ order_id: b.order_id, courier_charges: Number(b.courier_charges) || 0 })),
    failed: (r.failed || []).map((f) => ({ order_id: f.order_id, kind: f.kind || 'other', title: f.title || '', error: String(f.error || '').slice(0, 160) })),
    skipped: (r.skipped || []).map((s) => ({ order_id: s.order_id, kind: s.kind || '', reason: String(s.reason || '').slice(0, 160) })),
  };
}

/** Pure: the price-check chunks -> what to book, what goes to NimbusPost, the rest. */
function tally(chunks) {
  const book = [], np = [], other = [];
  let freight = 0, skipped = 0;
  for (const r of chunks || []) {
    for (const b of r.booked || []) { book.push(String(b.order_id)); freight += Number(b.courier_charges) || 0; }
    for (const f of r.failed || []) (UNSERVICEABLE.has(f.kind) ? np : other).push(f);
    skipped += (r.skipped || []).length;
  }
  return {
    book_ids: [...new Set(book)],
    np_ids: [...new Set(np.map((f) => String(f.order_id)))],
    counts: {
      serviceable: new Set(book).size, freight: Math.round(freight * 100) / 100,
      unserviceable: new Set(np.map((f) => f.order_id)).size,
      no_pincode: np.filter((f) => f.kind === 'pincode').length, no_surface: np.filter((f) => f.kind === 'no_service').length,
      other_failed: other.length, already: skipped,
      other: other.slice(0, 100).map((f) => ({ order_id: f.order_id, kind: f.kind, title: f.title, error: f.error })),
    },
  };
}

/** Wallet check and, if short, a recharge from COD remittance. Never throws. */
async function fund({ freight, dryRun }, deps = {}) {
  const out = { freight: Math.round(Number(freight) || 0), buffer: BUFFER, dry_run: !!dryRun };
  const w = deps.wallet || wallet;
  try {
    const call = deps.call || require('./admin-xpressbees-labels').lib.makeCaller({});
    out.balance = await w.balance(call);
    out.due = await w.remittanceDue(call);
    Object.assign(out, w.rechargeAmount({ freight, balance: out.balance, due: out.due, buffer: BUFFER }));
    if (!out.amount) return out;
    const pv = await w.rechargePreview(call, out.amount);
    out.preview_ok = pv.ok;
    out.credit = pv.credit;
    out.remittance_awbs = pv.awbs;
    out.preview_message = pv.message;
    if (!pv.ok) { out.error = `XpressBees refused the recharge preview: ${pv.message || 'no reason given'}`; return out; }
    if (dryRun) return out;
    const r = await w.recharge(call, out.amount);
    out.recharge_message = r.message;
    out.balance_after = await w.balance(call).catch(() => null);
    // A timed-out call can still have gone through: the balance says.
    out.recharged = r.ok || (out.balance_after != null && out.balance_after >= out.balance + out.amount * 0.9);
    if (!out.recharged) out.error = `Recharge from COD remittance failed: ${r.message || 'no reason given'}`;
    return out;
  } catch (e) {
    out.error = String(e.message || e);
    return out;
  }
}

async function pushNp(ids, { dryRun }, deps = {}) {
  if (dryRun) return { would_push: ids.length };
  const handler = deps.npHandler || require('./nimbuspost-order-push').handler;
  const call = (body) => handler({
    httpMethod: 'POST', path: '/.netlify/functions/nimbuspost-order-push',
    headers: { 'content-type': 'application/json', 'x-admin-key': process.env.ADMIN_SECRET || '' },
    body: JSON.stringify(body),
  }).catch((e) => ({ statusCode: 500, body: JSON.stringify({ error: e.message }) }));
  const parse = (res) => { try { return JSON.parse(res.body || '{}') || {}; } catch { return {}; } };

  // A courier-cancelled order NimbusPost has seen before cannot go in under
  // its own number (NimbusPost calls it a duplicate and the push skips it as
  // already pushed): those go through the suffix push, -c then -c2, -c3.
  let again = [];
  try { again = await (deps.repushIds || repushIds)(ids); } catch (e) { console.warn('[auto-ship] re-ship lookup failed:', e.message); }
  const plain = ids.filter((id) => !again.includes(id));
  const out = { pushed: 0, skipped: 0, not_pushed: [], errors: [] };

  if (plain.length) {
    const res = await call({ order_ids: plain, xb_unserviceable: true });
    const d = parse(res);
    if (res.statusCode !== 200) out.errors.push(d.error || `HTTP ${res.statusCode}`);
    else {
      const s = d.summary || d;          // the push answers { summary: {...}, errors, warning }
      out.pushed += Number(s.pushed) || 0;
      out.skipped += Number(s.skipped) || 0;
      out.not_pushed.push(...[...(s.booked_elsewhere || []), ...(s.held_preorders || [])].map(String));
      out.errors.push(...(s.errors || d.errors || []).map((e) => (typeof e === 'string' ? e : JSON.stringify(e))));
    }
  }

  let left = again;
  for (const suffix of ['-c', '-c2', '-c3']) {
    if (!left.length) break;
    const res = await call({ order_ids: left, suffix, dry_run: false, xb_unserviceable: true });
    const d = parse(res);
    if (res.statusCode !== 200) { out.errors.push(`re-ship push ${suffix}: ${d.error || `HTTP ${res.statusCode}`}`); break; }
    out.pushed += Number(d.pushed) || 0;
    for (const r of d.results || []) if (!r.ok) out.errors.push(`${r.order}: ${String(r.error || '').slice(0, 200)}`);
    const sk = d.skipped || {};
    const taken = (sk.suffix_taken || []).map((n) => String(n).slice(0, -suffix.length));
    for (const [kind, list] of Object.entries(sk)) {
      if (kind === 'suffix_taken') continue;
      for (const x of list || []) out.not_pushed.push(`${x} (re-ship: ${kind.replace(/_/g, ' ')})`);
    }
    left = taken;
  }
  for (const id of left) out.not_pushed.push(`${id} (re-ship: -c, -c2 and -c3 all used)`);
  return out;
}

/** Which of these orders are courier-cancelled re-ships NimbusPost already has a draft for. */
async function repushIds(ids) {
  if (!ids.length) return [];
  const { awaitingReship } = require('./utils/courier-reship');
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data, error } = await db.from('orders')
    .select('razorpay_order_id, status, tracking_id, previous_tracking_ids, nimbus_pushed_at')
    .in('razorpay_order_id', ids);
  if (error) throw new Error(error.message);
  return (data || []).filter((o) => awaitingReship(o) && o.nimbus_pushed_at).map((o) => String(o.razorpay_order_id));
}

function mergeNp(a = {}, b = {}) {
  return {
    would_push: (a.would_push || 0) + (b.would_push || 0),
    pushed: (a.pushed || 0) + (b.pushed || 0), skipped: (a.skipped || 0) + (b.skipped || 0),
    not_pushed: [...(a.not_pushed || []), ...(b.not_pushed || [])].slice(0, 100),
    errors: [...(a.errors || []), ...(b.errors || [])].slice(0, 30),
  };
}

/**
 * One alarm's worth of the run. `io` is the Durable Object's side: storage
 * for the chunk results and the booking call. Returns { job, done }.
 */
async function step(job, io, deps = {}) {
  const dryRun = !!job.dry_run;
  const j = { ...job, auto: { ...(job.auto || {}) }, attempts: 0, last_error: '' };
  const a = j.auto;
  switch (job.phase) {
    case 'clear':
      a.clear = await (deps.clear || clear)({ dryRun });
      j.phase = 'list';
      return { job: j };
    case 'list': {
      const c = await (deps.candidates || candidates)();
      Object.assign(j, { preview_ids: c.ids, held: c.held, pcursor: 0, pchunks: 0 });
      a.checked = c.ids.length;
      if (!c.ids.length) { j.phase = 'np'; j.ncursor = 0; return { job: j }; }
      j.phase = 'preview';
      return { job: j };
    }
    case 'preview': {
      const ids = j.preview_ids.slice(j.pcursor, j.pcursor + CHUNK.preview);
      if (ids.length) {
        const r = await io.processOrders(ids, { dry_run: true });
        await io.savePreview(j.pchunks, slim(r));
        j.pcursor += ids.length; j.pchunks += 1;
        if ((r.failed || []).some((f) => f.kind === 'auth')) { j.stop_reason = 'auth'; j.phase = 'done'; return { job: j, done: true }; }
        if (j.pcursor < j.preview_ids.length) return { job: j };
      }
      const t = tally(await io.loadPreviews());
      Object.assign(a, t.counts);
      j.book_ids = t.book_ids; j.np_ids = t.np_ids;
      j.phase = 'fund';
      return { job: j };
    }
    case 'fund':
      if (job.fund_started && !a.fund) {
        a.fund = { error: 'The recharge step was interrupted and is not retried, so the wallet is never recharged twice. Check the XpressBees wallet.', interrupted: true };
      } else if (j.book_ids.length) {
        await io.save({ ...j, fund_started: true });
        a.fund = await (deps.fund || fund)({ freight: a.freight, dryRun });
      } else {
        a.fund = { freight: 0, amount: 0, reason: 'nothing_to_book' };
      }
      j.fund_started = true;
      if (dryRun || !j.book_ids.length) { j.phase = 'np'; j.ncursor = 0; return { job: j }; }
      Object.assign(j, { phase: 'book', order_ids: j.book_ids, cursor: 0, chunks: 0 });
      return { job: j };
    case 'book': {
      const ids = j.order_ids.slice(j.cursor, j.cursor + CHUNK.book);
      if (ids.length) {
        const r = await io.processOrders(ids, { dry_run: false, panel_ship: true });
        await io.saveBook(j.chunks, r);
        j.cursor += ids.length; j.chunks += 1;
        const failed = r.failed || [];
        // Owner, 29 Nov: a booking refused for the pincode (the panel Ship can
        // say so even when the price check did not) goes to NimbusPost too.
        const late = failed.filter((f) => UNSERVICEABLE.has(f.kind)).map((f) => String(f.order_id));
        if (late.length) { j.np_ids = [...new Set([...(j.np_ids || []), ...late])]; a.late_unserviceable = (a.late_unserviceable || 0) + late.length; }
        // A panel Ship that answered an error may still have booked (29 Nov:
        // 19 of 19 did, the AWB showing minutes later). Checked in 'verify'.
        const odd = failed.filter((f) => !UNSERVICEABLE.has(f.kind) && !['wallet', 'auth', 'address', 'phone'].includes(f.kind)
          && /panel Ship|did not answer/i.test(String(f.error || ''))).map((f) => String(f.order_id));
        if (odd.length) j.recheck_ids = [...new Set([...(j.recheck_ids || []), ...odd])];
        const stop = failed.some((f) => f.kind === 'wallet') ? 'wallet' : failed.some((f) => f.kind === 'auth') ? 'auth' : '';
        if (stop) j.stop_reason = stop;
        if (!stop && j.cursor < j.order_ids.length) return { job: j };
      }
      j.book_done_at = Date.now();
      j.phase = 'np'; j.ncursor = 0;
      return { job: j };
    }
    case 'np': {
      const all = j.np_ids || [];
      const ids = dryRun ? all : all.slice(j.ncursor || 0, (j.ncursor || 0) + CHUNK.np);
      if (ids.length) a.np = mergeNp(a.np, await (deps.pushNp || pushNp)(ids, { dryRun }));
      j.ncursor = (j.ncursor || 0) + ids.length;
      if (ids.length && j.ncursor < all.length) return { job: j };
      // Then ship what waits in NimbusPost (owner, 30 Nov). Orders pushed just
      // now take a minute or two to show in its New tab.
      j.phase = 'np_list';
      return { job: j, delay: !dryRun && (a.np && a.np.pushed) ? NP_WAIT : 0 };
    }
    case 'np_list':
    case 'np_quote':
    case 'np_fund':
    case 'np_book': {
      try {
        const r = await npStep(j, io, deps);
        if (r) return r;
      } catch (e) {
        a.np_error = `${j.phase}: ${String(e && e.message || e).slice(0, 200)}`;
      }
      return afterNp(j);
    }
    case 'verify': {
      const r = await (deps.recover || recover)(j.recheck_ids || []);
      a.recovered = (r.results || []).filter((x) => x.ok).map((x) => ({ order_id: x.order_id, awb: x.awb, notified: !!x.notified }));
      a.recheck = (j.recheck_ids || []).length;
      j.phase = 'done';
      return { job: j, done: true };
    }
    default:
      return { job: { ...j, phase: 'done' }, done: true };
  }
}

// ── NimbusPost: list → quote → fund → book (utils/np-auto-ship) ──────────────

function npDeps(deps) {
  if (deps.np) return deps.np;
  const lib = require('./utils/np-auto-ship');
  const v2 = require('./utils/nimbuspost-v2');
  const { createClient } = require('@supabase/supabase-js');
  const { bookingGuard } = require('./utils/booking-guard');
  return {
    ...lib,
    ctx: () => ({ call: v2.makeV2Caller(), supabase: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY) }),
    listDeps: { listCandidates: require('./xpressbees-ship').listCandidates, guard: () => bookingGuard({ courier: 'nimbuspost' }) },
  };
}

/** One NimbusPost step; null = this part is over (afterNp). */
async function npStep(j, io, deps) {
  const np = npDeps(deps);
  const a = j.auto;
  const dryRun = !!j.dry_run;
  const cx = np.ctx();
  switch (j.phase) {
    case 'np_list': {
      const r = await np.listShippable(cx, np.listDeps);
      j.npq = r.list; j.npr = []; j.nqcursor = 0;
      a.npl = {
        new_in_np: r.new_in_np, ready: r.list.length,
        not_ready: r.skipped.not_ready.length, duplicate: r.skipped.duplicate.length,
        blocked: r.skipped.blocked.length, blocked_eg: r.skipped.blocked.slice(0, 5),
        amazon: r.amazon || 0, amazon_before: (r.skipped.amazon_before || []).length,
      };
      if (!r.list.length) return null;
      j.np_pickup = await np.pickupPincode(cx.call);
      j.phase = 'np_quote';
      return { job: j };
    }
    case 'np_quote': {
      const rows = (j.npq || []).slice(j.nqcursor, j.nqcursor + CHUNK.npq);
      const q = await np.quoteChunk(cx.call, rows, { pickup: j.np_pickup });
      j.npr = [...(j.npr || []), ...q.map((x) => ({ np_id: x.np_id, order_id: x.order_id, couriers: x.couriers, none: x.none, error: x.error, ...(x.amazon ? { amazon: true } : {}), ...(x.avoid ? { avoid: x.avoid } : {}) }))];
      j.nqcursor += rows.length;
      if (j.nqcursor < (j.npq || []).length) return { job: j };
      const ok = j.npr.filter((x) => x.couriers && x.couriers.length);
      const first = {};
      for (const x of ok) first[x.couriers[0].key] = (first[x.couriers[0].key] || 0) + 1;
      a.npq = { quoted: j.npr.length, shippable: ok.length, first, none: j.npr.filter((x) => x.none).map((x) => x.order_id), errors: j.npr.filter((x) => x.error).map((x) => `${x.order_id}: ${x.error}`).slice(0, 10), freight: np.freightOf(ok) };
      j.npq = undefined;
      if (!ok.length) return null;
      j.phase = 'np_fund';
      return { job: j };
    }
    case 'np_fund': {
      const interrupted = !!j.np_fund_started;
      if (!dryRun && !interrupted) { j.np_fund_started = Date.now(); await io.save(j); }
      a.npf = await np.fundNp(cx.call, { freight: a.npq.freight, dryRun, interrupted, uuid: `autoship-${j.started_at || ''}-np` });
      if (dryRun) return null;
      j.npb_ids = j.npr.filter((x) => x.couriers && x.couriers.length).map((x) => x.order_id);
      j.nbcursor = 0; a.npb = { booked: [], failed: [] };
      j.phase = 'np_book';
      return { job: j };
    }
    case 'np_book': {
      const byId = new Map((j.npr || []).map((x) => [x.order_id, x]));
      const ids = (j.npb_ids || []).slice(j.nbcursor, j.nbcursor + CHUNK.npb);
      for (const id of ids) {
        const r = await np.bookChunk(cx, [byId.get(id)], { sleep: deps.sleep });
        a.npb.booked.push(...r.booked); a.npb.failed.push(...r.failed);
        j.nbcursor += 1;
        await io.save(j);                       // a retry never books a row twice
        if (r.stop) { a.npb.stop = r.stop; a.npb.not_sent = (j.npb_ids || []).length - j.nbcursor; return null; }
      }
      if (j.nbcursor < (j.npb_ids || []).length) return { job: j };
      return null;
    }
    default:
      return null;
  }
}

/** After NimbusPost: the late-AWB re-check (3 min after XpressBees booking), then done. */
function afterNp(j) {
  if ((j.recheck_ids || []).length && !j.dry_run) {
    j.phase = 'verify';
    return { job: j, delay: Math.max(0, (j.book_done_at || Date.now()) + VERIFY_DELAY - Date.now()) };
  }
  j.phase = 'done';
  return { job: j, done: true };
}

// ── the owner's email ───────────────────────────────────────────────────────

const rs = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const RED = (s) => `<b style="color:#b42318">${s}</b>`;

/** Pure: why bookings failed, grouped, e.g. "10 pincode not served (→ NimbusPost), 6 address". */
function failReasons(failed) {
  const groups = new Map();
  for (const f of failed || []) {
    const key = f.kind === 'returned_courier' ? 'XpressBees returned it before (→ NimbusPost, another courier)'
      : UNSERVICEABLE.has(f.kind) ? (f.kind === 'capacity' ? 'XpressBees is full there today (→ NimbusPost)' : 'XpressBees does not deliver there (→ NimbusPost)')
      : f.kind === 'other' ? String(f.error || 'unknown').replace(/^XpressBees (panel Ship|booking) failed:\s*/i, '').slice(0, 80)
      : (f.title || f.kind || 'unknown');
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  return [...groups.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${esc(k)}`).join('; ');
}

/** Pure: one line per step, for the email and the admin card. */
function summaryLines(job) {
  const a = job.auto || {};
  const c = a.clear || {}, f = a.fund || {}, n = a.np || {};
  const dry = !!job.dry_run;
  const out = [];
  if (!a.clear) out.push('1. Panel clean-up: not reached.');
  else if (!c.ok) out.push(`1. Panel clean-up: ${RED('failed')} (${esc(c.error)}) — carried on.`);
  else out.push(`1. Panel clean-up: ${dry ? `would remove ${c.to_cancel}` : `removed ${c.cleared}`} cancelled / shipped-elsewhere row(s) from XpressBees Pending${c.failed ? `, ${c.failed} could not be removed` : ''}.`);
  out.push(`2. Checked ${a.checked || 0} order(s) on Surface / Air 0.5 kg: <b>${a.serviceable || 0}</b> serviceable (${rs(a.freight)} freight), ${a.unserviceable || 0} not serviceable${a.unserviceable ? ` (${a.no_pincode || 0} XpressBees does not deliver to, ${a.no_surface || 0} where neither 0.5 kg service is offered)` : ''}, ${a.other_failed || 0} with another problem${a.already ? `, ${a.already} already booked` : ''}${(job.held || []).length ? `, ${job.held.length} held (pre-order / handling time / just placed)` : ''}.`);
  if (!a.fund) out.push('3. Wallet: not reached.');
  else if (f.reason === 'nothing_to_book') out.push('3. Wallet: nothing to book, not checked.');
  else if (f.interrupted) out.push(`3. Wallet: ${RED(esc(f.error))}`);
  else if (f.balance == null) out.push(`3. Wallet: ${RED(esc(f.error || 'could not be read'))}${dry ? '' : ' — booked until the wallet ran out'}.`);
  else if (!f.amount) out.push(`3. Wallet ${rs(f.balance)} for ${rs(f.freight)} + ${rs(f.buffer)} buffer: ${f.reason === 'remittance_too_low' ? RED(`short by ${rs(f.need)}, but the COD remittance due (${rs(f.due)}) is under the ₹1,000 minimum — no recharge`) : 'enough, no recharge'}.`);
  else {
    const verb = dry ? (f.preview_ok ? 'would recharge' : RED('XpressBees refused the preview for')) : (f.recharged ? '<b>recharged</b>' : RED('could NOT recharge'));
    out.push(`3. Wallet ${rs(f.balance)}, needed ${rs(f.freight)} + ${rs(f.buffer)} buffer → ${verb} ${rs(f.amount)} from COD remittance${f.due != null ? ` (due ${rs(f.due)})` : ''}${f.remittance_awbs ? `, paid from ${f.remittance_awbs} COD parcels' remittance` : ''}${f.credit != null && Math.round(f.credit) !== Math.round(f.amount) ? `, ${rs(f.credit)} credited` : ''}${f.reason === 'capped_by_remittance' ? ' — all the remittance due, less than needed' : ''}${f.balance_after != null ? `; balance now ${rs(f.balance_after)}` : ''}${f.error ? ` — ${esc(f.error)}` : ''}.`);
  }
  if (dry) out.push('4. Booking: dry run, nothing booked.');
  else {
    const stop = { wallet: 'stopped, the wallet ran out', auth: 'stopped, could not sign in to XpressBees', error: `stopped on an error: ${esc(job.error || '')}` }[job.stop_reason];
    const viaPanel = (job.booked || []).filter((b) => b.via === 'panel').length;
    const markReady = (job.booked || []).filter((b) => b.needs_mark_ready).map((b) => b.order_id);
    out.push(`4. Booked <b>${(job.booked || []).length}</b>${viaPanel ? ` (${viaPanel} shipped from the panel's Pending, where the Sales Channel had put them)` : ''}${(job.failed || []).length ? `, ${(job.failed || []).length} failed — ${failReasons(job.failed)}` : ''}${(job.not_attempted || []).length ? `, ${job.not_attempted.length} not sent` : ''}${stop ? ` — ${RED(stop)}` : ''}.`);
    if (markReady.length) out.push(`4b. ${RED(`${markReady.length} need Mark Ready`)} in the XpressBees panel (Ready to Ship): the panel would not take an automatic pickup for ${esc(markReady.slice(0, 20).join(', '))}${markReady.length > 20 ? ' …' : ''}.`);
  }
  if (dry) out.push(`5. NimbusPost: would push ${n.would_push || 0} unserviceable order(s).`);
  else if (!(job.np_ids || []).length) out.push('5. NimbusPost: nothing to push.');
  else out.push(`5. NimbusPost: pushed <b>${n.pushed || 0}</b> of ${(job.np_ids || []).length} unserviceable order(s)${a.late_unserviceable ? ` (${a.late_unserviceable} found at booking)` : ''}${n.skipped ? `, ${n.skipped} were already there` : ''}${(n.not_pushed || []).length ? `, ${n.not_pushed.length} held back (${esc(n.not_pushed.slice(0, 5).join('; '))})` : ''}${(n.errors || []).length ? ` — ${RED('errors')}: ${esc(n.errors.slice(0, 3).join('; '))}` : ''}.`);
  out.push(...npLines(job));
  if (a.recheck) out.push(`9. Re-checked ${a.recheck} order(s) whose panel Ship answered an error: <b>${(a.recovered || []).length}</b> had shipped after all — AWB saved, customer told${(a.recovered || []).length < a.recheck ? `; ${a.recheck - (a.recovered || []).length} really not shipped` : ''}.`);
  return out;
}

const NP_NAMES = { dt: 'Delhivery Surface DT', dtdc: 'DTDC Surface', ekart: 'Ekart', sfx: 'Shadowfax', dts: 'Delhivery Surface DT Stressed' };
const byCourier = (counts) => Object.entries(counts || {}).map(([k, n]) => `${NP_NAMES[k] || k} ${n}`).join(', ');

/** Pure: lines 6-8, the NimbusPost half. */
function npLines(job) {
  const a = job.auto || {};
  const dry = !!job.dry_run;
  const l = a.npl, q = a.npq, f = a.npf, b = a.npb;
  const out = [];
  if (!l) { out.push(`6. NimbusPost shipping: ${a.np_error ? RED(esc(a.np_error)) : 'not reached'}.`); return out; }
  const skip = [l.not_ready && `${l.not_ready} not ours / already shipped / held / cancelled`, l.duplicate && `${l.duplicate} duplicate copies`, l.blocked && `${l.blocked} blocked by the booking guard (${esc((l.blocked_eg || []).join('; '))})`].filter(Boolean).join(', ');
  out.push(`6. NimbusPost: ${l.new_in_np} order(s) waiting in New, <b>${l.ready}</b> ready to ship${l.amazon ? ` incl. ${l.amazon} Amazon (never Ekart)` : ''}${skip ? ` (left: ${skip})` : ''}${q ? `; priced ${q.shippable}: ${byCourier(q.first)}${q.none.length ? `, ${RED(`${q.none.length} not served by DT/DTDC/Ekart/Shadowfax/DT Stressed`)} (${esc(q.none.slice(0, 8).join(', '))})` : ''}${q.errors.length ? `, ${q.errors.length} price check failed` : ''} — ${rs(q.freight)} with GST` : ''}.`);
  if (!f) { if (a.np_error) out.push(`7. NimbusPost: ${RED(esc(a.np_error))}`); return out; }
  if (f.balance == null) out.push(`7. NimbusPost wallet: ${RED(esc(f.error || 'could not be read'))}.`);
  else if (f.interrupted) out.push(`7. NimbusPost wallet: ${RED(esc(f.error))}`);
  else if (!f.amount) out.push(`7. NimbusPost wallet ${rs(f.balance)} for ${rs(f.freight)} + ${rs(f.buffer)} buffer: ${f.reason === 'no_remittance' ? RED('short, and no COD remittance to recharge from') : 'enough, no recharge'}.`);
  else {
    const verb = dry ? 'would recharge' : (f.recharged ? '<b>recharged</b>' : RED('could NOT recharge'));
    out.push(`7. NimbusPost wallet ${rs(f.balance)}, needed ${rs(f.freight)} + ${rs(f.buffer)} buffer → ${verb} ${rs(f.amount)} from COD remittance${f.available != null ? ` (available ${rs(f.available)})` : ''}${f.raised_to_minimum ? ' — raised to NimbusPost\'s minimum' : ''}${f.reason === 'capped_by_remittance' ? ' — all the remittance available, less than needed' : ''}${f.balance_after != null ? `; balance now ${rs(f.balance_after)}` : ''}${f.error ? ` — ${esc(f.error)}` : ''}.`);
  }
  if (dry) { out.push('8. NimbusPost booking: dry run, nothing booked.'); return out; }
  if (!b) { if (a.np_error) out.push(`8. NimbusPost booking: ${RED(esc(a.np_error))}`); return out; }
  const keys = {};
  for (const x of b.booked) keys[x.key] = (keys[x.key] || 0) + 1;
  const unsaved = b.booked.filter((x) => !x.saved && !x.amazon);
  const amz = b.booked.filter((x) => x.amazon).length;
  const reasons = new Map();
  for (const x of b.failed.filter((y) => y.kind !== 'not_sent')) { const k = String(x.error || x.kind).replace(/^.*?: /, '').slice(0, 70); reasons.set(k, (reasons.get(k) || 0) + 1); }
  out.push(`8. NimbusPost booked <b>${b.booked.length}</b>${amz ? ` (incl. ${amz} Amazon)` : ''} (${byCourier(keys) || '—'})${b.booked.some((x) => x.fallback) ? `, ${b.booked.filter((x) => x.fallback).length} on a later choice after a refusal` : ''}${unsaved.length ? ` — ${RED(`${unsaved.length} AWB(s) not saved here`)}: ${esc(unsaved.slice(0, 5).map((x) => `${x.order_id} ${x.awb}`).join(', '))}` : ''}${reasons.size ? `; ${[...reasons].reduce((s, [, n]) => s + n, 0)} failed — ${esc([...reasons].map(([k, n]) => `${n} ${k}`).join('; '))}` : ''}${b.stop ? ` — ${RED(`stopped, the NimbusPost wallet ran out (${b.not_sent || 0} not sent)`)}` : ''}${a.np_error ? ` — ${RED(esc(a.np_error))}` : ''}.`);
  return out;
}

const TD = (c) => `<td style="padding:4px 8px;border-bottom:1px solid #eee;">${c}</td>`;
/** The NimbusPost bookings and what was left there, as tables for the email. */
function npTables(a) {
  const b = a.npb || { booked: [], failed: [] };
  const none = (a.npq && a.npq.none) || [];
  let h = '';
  if (b.booked.length) h += `<h3>NimbusPost booked (${b.booked.length})</h3><table style="border-collapse:collapse;font-size:13px;">`
    + `<tr>${['Order', 'AWB', 'Courier', 'Charge', 'Customer told'].map((x) => TD(`<b>${x}</b>`)).join('')}</tr>`
    + b.booked.map((x) => `<tr>${[esc(x.order_id), esc(x.awb), esc(x.courier), x.price != null ? rs(x.price) : '', x.saved ? (x.notified ? 'yes' : RED('NO')) : RED('AWB not saved')].map(TD).join('')}</tr>`).join('') + '</table>';
  const failed = b.failed.filter((x) => x.kind !== 'not_sent');
  if (failed.length) h += `<h3>NimbusPost not booked (${failed.length})</h3>` + failed.map((x) => `${esc(x.order_id)} — ${esc(String(x.error || x.kind).slice(0, 200))}`).join('<br>');
  if (none.length) h += `<p><b>Left in NimbusPost New, no Delhivery DT / DTDC / Ekart / Shadowfax / DT Stressed there</b> (no courier delivers; ship by hand): ${esc(none.join(', '))}</p>`;
  return h;
}

function summaryHtml(job) {
  const a = job.auto || {};
  const other = a.other || [];
  return `<p><b>${job.dry_run ? 'Auto-ship DRY RUN' : 'Auto-ship'}</b> — ${esc(new Date(job.started_at || Date.now()).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))} IST</p>`
    + `<div style="font-size:14px;line-height:1.55">${summaryLines(job).map((l) => `<div>${l}</div>`).join('')}</div>`
    + (other.length ? `<p><b>Not booked, needs you</b> (address / phone / other):<br>${other.slice(0, 60).map((o) => `${esc(o.order_id)} — ${esc(o.title || o.kind)}`).join('<br>')}</p>` : '')
    + npTables(a)
    + '<hr style="border:0;border-top:1px solid #eee;margin:14px 0">';
}

/** Called by the Durable Object when the run ends. */
async function finished(job, deps = {}) {
  const brief = {
    at: new Date().toISOString(), dry_run: !!job.dry_run, by: job.by || '',
    lines: summaryLines(job), booked: (job.booked || []).length,
    recharged: job.auto && job.auto.fund && job.auto.fund.recharged ? job.auto.fund.amount : 0,
    np_pushed: (job.auto && job.auto.np && job.auto.np.pushed) || 0,
    np_booked: (job.auto && job.auto.npb && job.auto.npb.booked.length) || 0,
    np_recharged: job.auto && job.auto.npf && job.auto.npf.recharged ? job.auto.npf.amount : 0,
  };
  await (deps.store || kv()).setJSON(KEY_LAST, brief).catch(() => {});
  if (job.dry_run) return { skipped: 'dry run' };
  const ship = deps.ship || require('./xpressbees-ship');
  const subject = `Auto-ship summary: XpressBees ${brief.booked} booked`
    + (brief.recharged ? ` (${rs(brief.recharged)} recharged)` : '')
    + `, NimbusPost ${brief.np_booked} booked`
    + (brief.np_recharged ? ` (${rs(brief.np_recharged)} recharged)` : '')
    + (brief.np_pushed ? `, ${brief.np_pushed} pushed to NimbusPost` : '')
    + (job.stop_reason || (job.auto && job.auto.np_error) ? ' — check it' : '');
  return ship.jobFinished({ ...job, mode: 'book' }, { ...deps, preface: summaryHtml(job), subject });
}

// ── HTTP + cron ─────────────────────────────────────────────────────────────

function start({ dryRun, by }, deps = {}) {
  const ship = deps.ship || require('./xpressbees-ship');
  return ship.jobCall({ action: 'start', job: { mode: 'auto', dry_run: !!dryRun, order_ids: [], by } });
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (fromCron) {
    const sw = await readSwitch();
    if (!sw.on) { console.log('[auto-ship] switch is OFF, nothing done'); return json(200, { on: false }); }
    const mark = await kv().get(KEY_MANUAL, { type: 'json' }).catch(() => null);
    if (skipScheduled(mark)) {
      console.log('[auto-ship] a real run was started from the admin earlier today at', mark.at, '- 9 PM run skipped');
      return json(200, { on: true, skipped: 'manual_run_today', manual_at: mark.at });
    }
    try {
      const { status, data } = await start({ dryRun: false, by: 'schedule' });
      if (status === 200) return json(200, data);
      throw new Error(data.error || `HTTP ${status}`);
    } catch (e) {
      console.error('[auto-ship] could not start:', e.message);
      try {
        await require('./utils/email').sendEmail({ to: process.env.STORE_OWNER_EMAIL, subject: 'Auto-ship did NOT run',
          html: `<p>The 9 PM XpressBees auto-ship could not start: ${esc(e.message)}</p><p>Usually another XpressBees price check or booking was still running. Nothing was recharged or booked.</p>` });
      } catch { /* logged above */ }
      return json(500, { error: e.message });
    }
  }
  const block = requireAdmin(event, CORS); if (block) return block;
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  try {
    if (event.httpMethod === 'GET' || !body.action || body.action === 'status') {
      const sw = await readSwitch();
      const last = await kv().get(KEY_LAST, { type: 'json' }).catch(() => null);
      let job = null;
      try { const { data } = await require('./xpressbees-ship').jobCall({ action: 'status' }); job = data.job && data.job.mode === 'auto' ? data.job : null; } catch { /* runner unavailable */ }
      if (job) job = { state: job.state, phase: job.phase, dry_run: job.dry_run, by: job.by, started_at: job.started_at, finished_at: job.finished_at, last_error: job.last_error, lines: summaryLines(job), pcursor: job.pcursor || 0, checking: (job.preview_ids || []).length, cursor: job.cursor || 0, booking: job.phase === 'book' ? (job.order_ids || []).length : 0 };
      const manual = await kv().get(KEY_MANUAL, { type: 'json' }).catch(() => null);
      return json(200, { ...sw, last, job, skip_tonight: skipScheduled(manual) ? manual.at : null });
    }
    // Owner: send the finished run's summary email again (books nothing, moves no money).
    if (body.action === 'resend_email') {
      const { data } = await require('./xpressbees-ship').jobCall({ action: 'status' });
      const job = data && data.job;
      if (!job || job.mode !== 'auto' || job.state !== 'done') return json(409, { error: 'No finished auto-ship run to send.' });
      if (job.dry_run) return json(409, { error: 'That run was a dry run; there is nothing to send.' });
      return json(200, { email: await finished(job) });
    }
    // Read-only: what the panel holds for one order number, its couriers and warehouses.
    if (body.action === 'panel_lookup') {
      const call = require('./admin-xpressbees-labels').lib.makeCaller({});
      const pick = (r, keys) => Object.fromEntries(keys.filter((k) => r && r[k] !== undefined).map((k) => [k, r[k]]));
      const recs = (o) => { const d = o.data && o.data.data; return (d && (d.records || d.data)) || (Array.isArray(d) ? d : []); };
      const qs = String(body.qs || `search=${encodeURIComponent(String(body.order_number || ''))}&limit=10`).replace(/[^\w=&%.,:-]/g, '');
      const o = await call(`${body.bucket ? '/order/list/bucket' : '/order/list'}?${qs}`);
      const c = await call('/courier/list');
      const w = await call('/warehouse/list?limit=100&page=1');
      return json(200, {
        order_list: { http: o.httpStatus, rows: recs(o).map((r) => ({ keys: Object.keys(r).slice(0, 80), ...pick(r, ['id', '_id', 'order_number', 'order_id', 'fulfillment_status', 'status', 'order_status', 'warehouse_id', 'pickup_warehouse_id', 'rto_warehouse_id', 'awb_number', 'awb_numbers', 'courier_id', 'courier_name', 'payment_type', 'order_amount', 'shipping_zip']) })) },
        couriers: { http: c.httpStatus, rows: recs(c).slice(0, 30).map((r) => pick(r, ['id', 'name', 'courier_name', 'status', 'mode', 'weight'])) },
        warehouses: { http: w.httpStatus, rows: recs(w).map((r) => pick(r, ['id', 'name', 'warehouse_name', 'zip', 'pincode', 'is_default', 'is_primary'])) },
      });
    }
    if (body.action === 'set') {
      const on = body.on === true;
      await kv().setJSON(KEY, { on, at: new Date().toISOString() });
      return json(200, { on });
    }
    if (body.action === 'start') {
      const dryRun = body.dry_run !== false;
      const { status, data } = await start({ dryRun, by: 'admin' });
      if (status !== 200) return json(status, data);
      const mark = dryRun ? null : manualMark();
      if (mark) await kv().setJSON(KEY_MANUAL, mark, { ttl: 2 * 24 * 3600 }).catch((e) => console.error('[auto-ship] could not record the manual run:', e.message));
      return json(200, { started: true, dry_run: dryRun, skip_tonight: mark ? mark.at : null });
    }
    return json(400, { error: 'Unknown action' });
  } catch (e) {
    return json(500, { error: e.message });
  }
};

exports.lib = { VERIFY_DELAY, NP_WAIT, npLines, failReasons, step, clear, candidates, fund, pushNp, tally, slim, finished, summaryLines, summaryHtml, readSwitch, BUFFER, manualMark, skipScheduled, istDay };

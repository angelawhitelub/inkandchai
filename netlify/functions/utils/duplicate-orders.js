/**
 * Duplicate orders: hold the later copy so only one parcel ships.
 *
 * Owner, 1 Dec 2026: "stop duplicate orders from shipping". The RTO analysis
 * found 28 of the 83 repeat COD refusers had ordered the same books twice
 * within a day and BOTH parcels shipped (63 returned parcels), e.g. one number
 * with five identical Rs 619 orders on 4 Nov, all shipped, all refused. The
 * cod-order idempotency guard only catches a re-submit inside 10 minutes with
 * the same amount.
 *
 * RULE: an order is a possible duplicate when the same phone (last 10 digits)
 * has an EARLIER live order with the same books placed less than WINDOW_H
 * hours before it. The earlier one ships; the later one is held by
 * (when the two addresses differ, BOTH are held: the repeat is usually an
 * address correction, so neither ships until the wrong one is cancelled)
 * utils/booking-guard (every courier path) and left out of the XpressBees
 * feed, until someone cancels it or presses "Not a duplicate" in admin
 * (KV catalog `dup-allowed`).
 *
 * PAID ORDERS ALWAYS SHIP (owner, 25 Dec 2026): "if customer places two orders
 * one cod and second prepaid or first prepaid or second cod then only prepaid
 * shall be booked not cod and if both are prepaid both should be booked."
 *   both paid online      -> neither is held, whatever the addresses
 *   one paid, one COD     -> the COD one is held, whichever came first
 *   both COD / part COD   -> the rule above
 * Part COD, an unpaid Pay Later and a payment not collected count as COD here:
 * money is still to come, so the fully paid order goes first.
 *
 * Not compared (they legitimately repeat an order's books): replacements
 * (IC-R-, replacement_pending, isReplacementOrder), clones (-N2), split
 * children (-S2). Dead siblings (cancelled, refunded, RTO, unpaid) do not
 * count, so a re-order after a cancel or a failed delivery ships normally.
 *
 * Reading fails OPEN (nothing held): the panel check in booking-guard stays
 * fail-closed; a duplicate costs one parcel, a stuck queue costs every order.
 */

const WINDOW_H = 72;
const ALLOW_KEY = 'dup-allowed';
const CACHE_MS = 90 * 1000;
/** Same delivery address: same pincode and mostly the same words. */
function addrTokens(a) {
  return new Set(String(a || '').toLowerCase().replace(/\b\d{6}\b/g, ' ').split(/[^a-z0-9]+/).filter((t) => t.length > 2 || /\d/.test(t)));
}
function sameAddress(a, b) {
  const pin = (x) => (String(x || '').match(/\b\d{6}\b/g) || []).pop() || '';
  if (pin(a) !== pin(b)) return false;
  const A = addrTokens(a); const B = addrTokens(b);
  if (!A.size || !B.size) return A.size === B.size;
  let n = 0; for (const t of A) if (B.has(t)) n += 1;
  return n / (A.size + B.size - n) >= 0.5;
}

const UNSHIPPED = ['paid', 'confirmed', 'cod_pending', 'partial_cod_pending', 'cod_awaiting_confirmation'];

const last10 = (s) => String(s || '').replace(/\D/g, '').slice(-10);
const idOf = (o) => String((o && (o.razorpay_order_id || o.id)) || '').toUpperCase();

/** Dead orders never make a later one a duplicate. partially_refunded still ships. */
function isLive(status) {
  const s = String(status || '').toLowerCase();
  if (!s || s === 'partially_refunded') return !!s;
  // 'fail' anywhere: payment_failed (never paid) and delivery_failed (parcel
  // coming back; a re-order then is the customer still wanting the book).
  return !/^(cancel|refund|rto|return|pending_|created|abandon|expire|replacement_pending)|fail|undeliver/.test(s);
}

function isBaseOrder(o) {
  const id = idOf(o);
  if (!id || /^IC-R-/.test(id) || /-(S|N)\d+$/.test(id)) return false;
  const items = Array.isArray(o.cart_items) ? o.cart_items : [];
  if (items.some((i) => i && (i.isReplacementOrder || i._replacement))) return false;
  return true;
}

/** Placed after the checkout's duplicate warning ("Place it anyway"): cod-order stamps cart[0]._dup_ack. */
function isAcked(o) {
  const items = Array.isArray(o && o.cart_items) ? o.cart_items : [];
  return items.some((i) => i && typeof i === 'object' && i._dup_ack === true);
}

/** The whole amount is with us. Anything uncertain is not "paid". */
function isPaidOnline(o) {
  if (require('./pay-later-kind').isUnpaidPayLater(o)) return false;
  const items = Array.isArray(o.cart_items) ? o.cart_items : [];
  const kind = String(o.shipment_payment_type || '').toLowerCase();
  const status = String(o.status || '').toLowerCase();
  if (kind === 'cod' || kind === 'partial_cod' || /^(partial_cod|cod_)/.test(status)) return false;
  if (items.some((i) => i && i._payment && i._payment.mode === 'partial_cod')) return false;
  return kind === 'prepaid' || status === 'paid' || !!String(o.razorpay_payment_id || '').trim();
}

/** Same books = same set of normalised titles (qty ignored: x1 then x1 again is still a repeat). */
function bookKey(o) {
  const items = Array.isArray(o && o.cart_items) ? o.cart_items : [];
  const titles = [...new Set(items
    .filter((i) => i && typeof i === 'object' && (i.title || i.name))
    .map((i) => String(i.title || i.name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 50))
    .filter(Boolean))].sort();
  return titles.length ? titles.join(' | ') : null;
}

/**
 * Pure. orders: any mix (unshipped + their siblings). Returns Map of
 * ORDER_ID -> { of, of_status, hours } for every order to hold. prepaid_ships:
 * `of` is the paid copy, which goes out.
 */
function findDuplicates(orders, { windowH = WINDOW_H } = {}) {
  const groups = new Map();
  const seen = new Set();
  for (const o of orders || []) {
    const id = idOf(o);
    if (!o || seen.has(id) || !isBaseOrder(o) || !isLive(o.status)) continue;
    seen.add(id);
    const p = last10(o.customer_phone);
    const k = bookKey(o);
    const t = Date.parse(o.created_at);
    if (p.length !== 10 || !k || !Number.isFinite(t)) continue;
    const g = `${p}#${k}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ o, id, t, paid: isPaidOnline(o) });
  }
  const out = new Map();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1));
    // A paid copy within the window, before or after: that one ships, not this.
    for (const x of list) {
      if (x.paid || isAcked(x.o)) continue;
      const near = list.filter((y) => y.paid && Math.abs(y.t - x.t) / 3600e3 <= windowH).sort((a, b) => Math.abs(a.t - x.t) - Math.abs(b.t - x.t))[0];
      if (near) out.set(x.id, { of: near.id, of_status: near.o.status, hours: Math.round((Math.abs(near.t - x.t) / 3600e3) * 10) / 10, prepaid_ships: true });
    }
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].paid || out.has(list[i].id)) continue;
      // The customer was warned at checkout and chose "Place it anyway"
      // (owner, 8 Dec 2026): it ships, and it holds nothing else either.
      if (isAcked(list[i].o)) continue;
      // Nearest earlier order in the window (chains A, B, C all point back).
      for (let j = i - 1; j >= 0; j -= 1) {
        const hours = (list[i].t - list[j].t) / 3600e3;
        if (hours > windowH) break;
        const hrs = Math.round(hours * 10) / 10;
        if (sameAddress(list[i].o.customer_address, list[j].o.customer_address)) {
          out.set(list[i].id, { of: list[j].id, of_status: list[j].o.status, hours: hrs });
        } else {
          // Same books to a DIFFERENT address: usually the customer correcting
          // it. Holding only the later one would ship the wrong address, so
          // both wait (an already-shipped earlier one is simply not held).
          out.set(list[i].id, { of: list[j].id, of_status: list[j].o.status, hours: hrs, address_differs: true });
          if (!out.has(list[j].id)) out.set(list[j].id, { of: list[i].id, of_status: list[i].o.status, hours: hrs, address_differs: true, later: true });
        }
        break;
      }
    }
  }
  return out;
}

function kv(store) {
  try { return store || require('@netlify/blobs').getStore('catalog'); } catch { return null; }
}

async function readAllowed(store) {
  try {
    const s = kv(store);
    const v = s && await s.get(ALLOW_KEY, { type: 'json' });
    return new Set(Array.isArray(v && v.ids) ? v.ids.map((x) => String(x).toUpperCase()) : []);
  } catch (e) {
    console.warn('[duplicate-orders] allow list read failed:', e.message);
    return new Set();
  }
}

async function setAllowed(id, allow, store) {
  const s = kv(store);
  if (!s) throw new Error('KV unavailable');
  const cur = await readAllowed(s);
  const key = String(id || '').trim().toUpperCase();
  if (!key) throw new Error('order_id required');
  if (allow) cur.add(key); else cur.delete(key);
  await s.setJSON(ALLOW_KEY, { ids: [...cur].slice(-2000), at: new Date().toISOString() });
  resetCache();
  return cur;
}

function supabaseClient() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return null;
  return require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
}

const SELECT = 'id, razorpay_order_id, customer_phone, customer_address, status, created_at, cart_items, tracking_id, razorpay_payment_id, shipment_payment_type';

/** Every unshipped order plus its same-phone siblings around it, from the database. */
async function loadCandidates(db) {
  const since = new Date(Date.now() - 150 * 86400e3).toISOString();
  const { data: open, error } = await db.from('orders').select(SELECT)
    .in('status', UNSHIPPED).is('tracking_id', null).gte('created_at', since)
    .order('created_at', { ascending: false }).limit(3000);
  if (error) throw new Error(error.message);
  const rows = [...(open || [])];
  const phones = [...new Set(rows.map((o) => last10(o.customer_phone)).filter((p) => p.length === 10))];
  if (!phones.length) return rows;
  const oldest = rows.reduce((m, o) => Math.min(m, Date.parse(o.created_at) || m), Date.now());
  const from = new Date(oldest - WINDOW_H * 3600e3).toISOString();
  for (let i = 0; i < phones.length; i += 150) {
    const chunk = phones.slice(i, i + 150);
    const variants = chunk.flatMap((p) => [p, `91${p}`, `+91${p}`, `0${p}`, `+91 ${p}`]);
    const { data, error: e2 } = await db.from('orders').select(SELECT)
      .in('customer_phone', variants).gte('created_at', from).limit(5000);
    if (e2) throw new Error(e2.message);
    rows.push(...(data || []));
  }
  return rows;
}

let _cache = null;
let _cacheAt = 0;
let _inflight = null;
function resetCache() { _cache = null; _cacheAt = 0; }

/**
 * ORDER_ID -> { of, of_status, hours } for unshipped orders being held, minus
 * the ones admin released. Cached ~90 s. Throws on a read error (callers
 * decide to fail open).
 */
async function duplicateHolds({ db, store, now } = {}) {
  if (!db && _cache && Date.now() - _cacheAt < CACHE_MS) return _cache;
  const run = async () => {
    const client = db || supabaseClient();
    if (!client) return new Map();
    const rows = await loadCandidates(client);
    const open = new Set(rows.filter((o) => UNSHIPPED.includes(String(o.status)) && !o.tracking_id).map(idOf));
    const all = findDuplicates(rows);
    const allowed = await readAllowed(store);
    const out = new Map();
    for (const [id, d] of all) if (open.has(id) && !allowed.has(id)) out.set(id, d);
    return out;
  };
  if (db) return run();
  if (!_inflight) {
    _inflight = run().then((m) => { _cache = m; _cacheAt = Date.now(); return m; }).finally(() => { _inflight = null; });
  }
  return _inflight;
}

function holdReason(d) {
  if (d.prepaid_ships) return `cash on delivery, and the customer also paid online for the same books in ${d.of} (${d.hours} h apart); only the paid order ships. Cancel this one, or press "Not a duplicate" in admin to ship both`;
  if (d.address_differs) return `same books as ${d.of} (same phone, ${d.hours} h apart) but a DIFFERENT address; cancel the wrong one, or press "Not a duplicate" in admin to ship it`;
  return `possible duplicate of ${d.of} (same phone, same books, ${d.hours} h apart); cancel it, or press "Not a duplicate" in admin to ship it`;
}

module.exports = {
  findDuplicates, bookKey, sameAddress, isLive, isBaseOrder, isAcked, isPaidOnline, duplicateHolds, holdReason,
  readAllowed, setAllowed, resetCache, ALLOW_KEY, WINDOW_H, UNSHIPPED,
};

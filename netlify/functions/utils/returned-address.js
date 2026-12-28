/**
 * What our returned (RTO) parcels teach the Cash on Delivery check.
 *
 * Owner, 29 Dec 2026: "further utilise the daily rto orders or rto orders
 * addresses delivered till now however, there are many instances where
 * customers do put correct address but delivery partners do not attempt the
 * delivery at all ... found via ndr do not block cod for such addresses."
 *
 * Once a day (rto-address-learn-scheduled) every returned COD parcel is read
 * with XpressBees' own scans, the failed-delivery remarks our hourly NDR job
 * saw (noteNdrs; NimbusPost wipes its history once a parcel is back, so these
 * are written down while it is still out) and the customer's answers, and sorted:
 *   courier   the courier never really tried -> forgotten: neither the address
 *             nor the phone / email (utils/cod-risk codBlockedForCustomer) is
 *             held against the customer;
 *   customer  refused, cancelled, not there, wrong address;
 *   unknown   nothing left to read (NimbusPost before 29 Dec 2026) -> counted, as before.
 * The addresses of the last two are remembered, and the same address ordered
 * again gets no full COD (10% now or online stays open).
 *
 * Measured on 24,900 finished COD orders, May - Dec 2026:
 *   - of 503 customers who answered about a failed delivery, 159 (32%) said
 *     nobody came;
 *   - "same address" has to be strict: 14 more orders caught in 8 months, 43%
 *     came back (all COD 25%). Loose matching (same area, 45% same words) 32%,
 *     a pincode with many returns 26 - 32%: not used, they stop good customers;
 *   - a model trained on returned vs delivered addresses did no better than
 *     the short-address rule (utils/cod-weak-address), so there is none here.
 *
 * KV store `cod-returned`: `scans` { awb: compact scan facts, 0 = none to be
 * had }, `ndr` { awb: the remarks noted } and `index` { built_at, counts, courier: [order ids], pins: { pin:
 * [[order id, numbers, words, name]] } }. Words are stored as short hashes, not
 * as readable addresses. Every read error fails OPEN.
 */
'use strict';

const { thinAddress } = require('./address-thin');
const { ruleReason } = require('./ndr-manager');

const STORE = 'cod-returned';
const INDEX_KEY = 'index';
const SCANS_KEY = 'scans';
const NOTES_KEY = 'ndr';
const NOTE_DAYS = 120;
const QUICK_MIN = 10;          // "failed" this soon after leaving the branch: nobody went
const XB_PER_RUN = 100;
const XB_GAP_MS = 1300;        // XpressBees' firewall blocked us for minutes at ~6 a second (29 Dec 2026)

const GENERIC = new Set('road street lane gali main plot flat floor sector ward colony apartment apartments building number hno via mandal taluk taluka police station thana landmark'.split(' '));

// ── addresses ────────────────────────────────────────────────────────────────
const hash = (s) => {
  let h = 0x811c9dc5;
  for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
};
const pinOf = (address) => (String(address || '').match(/\b\d{6}\b/g) || []).pop() || '';

/** Pure: { pin, nums:[..], words:[..], name } with hashed parts; '' name when it has fewer than one real word. */
function addressKey(address, name) {
  const left = thinAddress(address).left.split(' ').filter(Boolean);
  const nums = left.filter((w) => /\d/.test(w) && !/\d{7,}/.test(w)).map((w) => w.replace(/^0+(?=.)/, ''));
  const text = left.filter((w) => !/\d/.test(w) && w.length >= 3 && !GENERIC.has(w));
  const person = String(name || '').normalize('NFKC').toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length >= 3);
  return {
    pin: pinOf(address),
    nums: [...new Set(nums.map(hash))].sort(),
    words: [...new Set(text.map(hash))].sort(),
    name: person.length ? `${Math.min(person.length, 9)}${hash([...new Set(person)].sort().join(' '))}` : '',
  };
}

/** Pure: is this the same door (or the same person in the same pincode)? */
function sameAddress(a, b) {
  if (!a || !b || !a.pin || a.pin !== b.pin) return false;
  const common = a.words.filter((w) => b.words.includes(w)).length;
  const alike = common ? common / (a.words.length + b.words.length - common) : 0;
  const sameName = !!a.name && a.name === b.name;
  if (sameName && Number(a.name[0]) >= 2) return true;
  if (sameName && alike >= 0.3) return true;
  if (a.nums.length || b.nums.length) return a.nums.length > 0 && a.nums.join() === b.nums.join() && alike >= 0.5;
  return common >= 3 && alike >= 0.75;
}

// ── the courier's scans ──────────────────────────────────────────────────────
const minutes = (t) => Date.parse(`${String(t).trim().slice(0, 16).replace(' ', 'T')}:00Z`) / 60000;

/**
 * Pure: XpressBees history -> the few facts the verdict needs, or 0 when there
 * is nothing to read. Times stay IST text, as the courier gives them.
 *   { n: failed attempts, o: went out for delivery, r: last refusal, c: a
 *     remark that is the courier's own ("not attempted", misrouted ...),
 *     a: an address problem, q: every attempt failed within QUICK_MIN }
 */
function scanFacts(history) {
  const list = (Array.isArray(history) ? history : [])
    .map((h) => ({ t: String((h && h.event_time) || '').trim().slice(0, 16), code: String((h && h.status_code) || '').toUpperCase().trim(), text: String((h && (h.message || h.status)) || '').trim() }))
    .filter((h) => /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(h.t))
    .sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : 0));
  if (!list.length) return 0;
  const f = { n: 0, o: 0, r: '', c: 0, a: 0, q: 0 };
  let out = null;
  let quick = 0;
  const seen = new Set();
  for (const h of list) {
    if (/^RT($|-)|^RTO/.test(h.code) || /\brto\b|return/i.test(h.text)) continue;    // pickup ("RT") and the way back
    if (h.code === 'OFD' || /^out for delivery$/i.test(h.text)) { if (out !== h.t) f.o += 1; out = h.t; continue; }
    if (!FAILED_CODE.test(h.code)) continue;
    if (seen.has(h.t)) continue;       // the same failure is listed twice
    seen.add(h.t);
    f.n += 1;
    const why = kindOf(h.text);
    if (why === 'refused') f.r = h.t;
    if (why === 'courier_issue') f.c = 1;
    if (why === 'address_issue') f.a = 1;
    if (out && minutes(h.t) - minutes(out) < QUICK_MIN) quick += 1;
  }
  f.q = f.n > 0 && quick === f.n ? 1 : 0;
  return f;
}
const FAILED_CODE = /^(EX|UD|NDR)/;
// The AI read keeps the courier's reason and puts the customer's word in its summary.
const NOBODY_CAME = /no ?(body|one) (came|called|visited)|(was|were) not attempted|never (came|called|visited|attempted)|did ?n[o'’]t (come|visit|attempt)/i;
const kindOf = (remark) => (/dispute/i.test(remark) ? 'courier_issue' : ruleReason(remark));

const istText = (iso) => (Date.parse(iso) ? new Date(Date.parse(iso) + 330 * 60000).toISOString().slice(0, 16).replace('T', ' ') : '');

/**
 * Pure: the hourly NDR rows (ndr-manager build) added to the notes.
 *   { t: last seen, n: attempts, r: day of the last refusal, c: a courier-side
 *     remark, a: an address problem, s: day the customer wrote that the courier
 *     was at fault, x: the customer wrote to cancel }
 */
function addNotes(notes, rows, now = Date.now()) {
  const today = istText(new Date(now).toISOString()).slice(0, 10);
  const oldest = istText(new Date(now - NOTE_DAYS * 86400e3).toISOString()).slice(0, 10);
  const out = Object.fromEntries(Object.entries(notes || {}).filter(([, v]) => v && v.t >= oldest));
  for (const row of rows || []) {
    if (!row || !row.awb) continue;
    const v = { n: 0, r: '', c: 0, a: 0, s: '', x: 0, ...out[row.awb], t: today };
    const day = /^\d{4}-\d\d-\d\d$/.test(row.event_date || '') ? row.event_date : today;
    const kind = kindOf(row.remark);
    v.n = Math.max(v.n, Number(row.attempts) || 1);
    if (kind === 'refused' && day > v.r) v.r = day;
    if (kind === 'address_issue') v.a = 1;
    if (kind === 'courier_issue') v.c = 1;
    if (row.ai) {
      if (NOBODY_CAME.test(row.ai.summary || '')) v.s = v.s || today;
      else if (row.ai.reason === 'courier_issue') v.c = 1;
      v.x = row.ai.wants === 'cancel' ? 1 : 0;
    }
    out[row.awb] = v;
  }
  return out;
}

/** Called by the hourly NDR job. Never throws: the NDR work must go on. */
async function noteNdrs(rows, { store, now = Date.now() } = {}) {
  try {
    const s = store || require('@netlify/blobs').getStore(STORE);
    const before = (await s.get(NOTES_KEY, { type: 'json' })) || {};
    const after = addNotes(before, rows, now);
    if (JSON.stringify(after) !== JSON.stringify(before)) await s.setJSON(NOTES_KEY, after);
    return Object.keys(after).length;
  } catch (e) {
    console.warn('[returned-address] NDR remarks not noted:', e.message);
    return null;
  }
}

/** Pure: whose fault was this return? 'courier' | 'customer' | 'unknown'. */
function verdict(order, scan, note) {
  const o = order || {};
  // The scans are complete where we have them; the notes stand in elsewhere.
  const facts = note && !(scan && scan.n) ? { n: note.n, o: 1, r: note.r, c: note.c, a: note.a, q: 0 } : scan;
  const xb = /^1434[45]/.test(String(o.tracking_id || '').trim());
  if (o.delivery_failed_choice === 'cancel' || (note && note.x)) return 'customer';
  // "Nobody came" stands unless they refused a parcel brought after that answer.
  const said = o.delivery_failed_reason === 'nobody_came' ? istText(o.delivery_failed_answered_at) : (note && note.s ? `${note.s} 23:59` : '');
  if (said || o.delivery_failed_reason === 'nobody_came') return facts && facts.r && facts.r > said ? 'customer' : 'courier';
  if (!facts) return 'unknown';
  if (facts.r || facts.a) return 'customer';
  // No attempt and never out: turned back unseen. Only XpressBees' scans can say so.
  if (!facts.o && !facts.n) return xb ? 'courier' : 'unknown';
  if (facts.c || facts.q) return 'courier';
  return 'customer';
}

// ── the daily read ───────────────────────────────────────────────────────────
const COLUMNS = 'razorpay_order_id, created_at, customer_name, customer_address, tracking_id, razorpay_payment_id, '
  + 'delivery_failed_choice, delivery_failed_reason, delivery_failed_answered_at, pay_mode:cart_items->0->_payment->>mode';

/** Every returned order with a cash part (the ones utils/cod-risk counts), newest first. */
async function returnedOrders(db) {
  const rows = [];
  for (let from = 0; from < 60000; from += 1000) {
    const { data, error } = await db.from('orders').select(COLUMNS).eq('status', 'rto')
      .order('created_at', { ascending: false }).order('razorpay_order_id').range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows.filter((o) => !o.razorpay_payment_id || o.pay_mode === 'partial_cod');
}

/** Pure: the index the checkout reads. */
function buildIndex(orders, scans, now = Date.now(), notes = {}) {
  const counts = { returned: orders.length, courier: 0, customer: 0, unknown: 0, addresses: 0 };
  const courier = [];
  const pins = {};
  for (const o of orders) {
    const awb = String(o.tracking_id || '').trim();
    const v = verdict(o, scans[awb] || 0, notes[awb]);
    counts[v] += 1;
    if (v === 'courier') { courier.push(o.razorpay_order_id); continue; }
    const k = addressKey(o.customer_address, o.customer_name);
    if (!k.pin || !(k.words.length || k.nums.length || k.name)) continue;
    (pins[k.pin] = pins[k.pin] || []).push([o.razorpay_order_id, k.nums.join(' '), k.words.join(' '), k.name]);
    counts.addresses += 1;
  }
  return { built_at: new Date(now).toISOString(), counts, courier, pins };
}

const BLOCKED = /HTTP 403|HTTP 429|web page/i;

/** deps: { db, store, xbTrack(awb), courierFor(awb), sleep(ms) }. */
async function run(deps, { now = Date.now(), xbMax = XB_PER_RUN, dryRun = false } = {}) {
  const orders = await returnedOrders(deps.db);
  const scans = (await deps.store.get(SCANS_KEY, { type: 'json' })) || {};
  const notes = (await deps.store.get(NOTES_KEY, { type: 'json' })) || {};
  const todo = orders.map((o) => String(o.tracking_id || '').trim())
    .filter((awb) => awb && scans[awb] === undefined && deps.courierFor(awb) === 'xpressbees');
  let read = 0;
  let stopped = '';
  for (const awb of dryRun ? [] : todo.slice(0, xbMax)) {
    try { scans[awb] = scanFacts(((await deps.xbTrack(awb)) || {}).history); read += 1; } catch (e) {
      if (BLOCKED.test(e.message)) { stopped = 'XpressBees refused more lookups for now'; break; }
      if (!/timed out|HTTP 5\d\d|fetch failed/i.test(e.message)) { scans[awb] = 0; read += 1; }     // else: tomorrow again
    }
    await deps.sleep(XB_GAP_MS);
  }
  const index = buildIndex(orders, scans, now, notes);
  if (!dryRun) {
    await deps.store.setJSON(SCANS_KEY, scans);
    await deps.store.setJSON(INDEX_KEY, index);
  }
  return { ...index.counts, pincodes: Object.keys(index.pins).length, ndr_notes: Object.keys(notes).length, read, left: todo.length - read, stopped };
}

// ── at the checkout ──────────────────────────────────────────────────────────
let _index = null;
let _indexAt = 0;
/** The daily index, kept 10 minutes; null when it cannot be read. */
async function readIndex(store) {
  if (!store && _index && Date.now() - _indexAt < 10 * 60e3) return _index;
  try {
    const v = await (store || require('@netlify/blobs').getStore(STORE)).get(INDEX_KEY, { type: 'json' });
    if (!v || !v.pins) return null;
    if (!store) { _index = v; _indexAt = Date.now(); }
    return v;
  } catch (e) {
    console.error('[returned-address] index read failed (failing open):', e.message);
    return null;
  }
}

/** Order ids whose return was the courier's doing (Set, empty when unknown). */
async function courierFaultIds(store) {
  const i = await readIndex(store);
  return new Set((i && i.courier) || []);
}

/** { kind:'returned', why } when an earlier COD parcel to this address came back and none was ever delivered there; else null. */
async function returnedAddress(db, { address, name } = {}, deps = {}) {
  const index = deps.index !== undefined ? deps.index : await readIndex();
  const k = addressKey(address, name);
  const near = (index && k.pin && index.pins[k.pin]) || [];
  const hit = near.find(([, nums, words, person]) => sameAddress(k, { pin: k.pin, nums: nums ? nums.split(' ') : [], words: words ? words.split(' ') : [], name: person }));
  if (!hit) return null;
  const { data, error } = await db.from('orders').select('customer_name, customer_address').eq('status', 'delivered')
    .ilike('customer_address', `%${k.pin}%`).limit(500);
  if (error) throw new Error(error.message);
  if ((data || []).some((o) => sameAddress(k, addressKey(o.customer_address, o.customer_name)))) return null;
  return { kind: 'returned', why: `an earlier parcel to this address came back (${hit[0]})` };
}

module.exports = { STORE, INDEX_KEY, SCANS_KEY, NOTES_KEY, XB_PER_RUN, addNotes, noteNdrs, addressKey, sameAddress, scanFacts, verdict, buildIndex, returnedOrders, run, readIndex, courierFaultIds, returnedAddress };

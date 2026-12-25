'use strict';

/**
 * A courier cancelled the AWB of an order that is still open here: put the
 * order back in Unshipped so it is booked again (owner, 6 Dec 2026: "if awb is
 * cancelled it should be pushed or shipped again" ... "make it automatic").
 *
 * Before this, an XpressBees cancel on a prepaid order only emailed the owner,
 * and a NimbusPost cancel only recorded the courier's word, so 35 paid and COD
 * orders sat at "shipped" on dead AWBs for up to a month (5-26 Nov).
 *
 * What "back in Unshipped" means: the dead AWB is filed in
 * previous_tracking_ids (same write), tracking fields are cleared, and a
 * `shipped` status goes back to its unshipped one (paid / cod_pending /
 * partial_cod_pending). The next booking (the 21:00 auto-ship, or by hand)
 * gives it a new AWB. No customer message, no refund.
 *
 * While an order waits like that it is NOT a sale (owner, same day: "it should
 * not count for revenue or profit"): awaitingReship() is what every revenue
 * and profit figure checks. It counts again once it has a new AWB.
 */

const UNSHIPPED = ['paid', 'confirmed', 'cod_pending', 'partial_cod_pending'];
const OPEN = ['shipped', ...UNSHIPPED];

const isReplacement = (o) => String((o && o.source) || '').toLowerCase() === 'replacement'
  || /^IC-R-/i.test(String((o && o.razorpay_order_id) || ''));

/**
 * previous_tracking_ids is a TEXT column (sql/orders_previous_awbs.sql). The
 * AWB sync writes "a,b"; array writes land as '["a","b"]'. Read all three.
 */
function prevAwbs(v) {
  if (Array.isArray(v)) return v.map((x) => String(x || '').trim()).filter(Boolean);
  const t = String(v || '').trim();
  if (!t) return [];
  if (t.startsWith('[')) {
    try { const a = JSON.parse(t); if (Array.isArray(a)) return a.map((x) => String(x || '').trim()).filter(Boolean); } catch { /* below */ }
  }
  return t.replace(/[[\]"]/g, '').split(',').map((x) => x.trim()).filter(Boolean);
}

/** The column's own format: comma-separated, like the AWB sync writes it. */
const prevAwbsText = (list) => [...new Set(list.filter(Boolean).map(String))].join(',').slice(0, 500);

/** Back in Unshipped after a courier cancel, waiting for a new AWB. Pure. */
function awaitingReship(o) {
  if (!o || String(o.tracking_id || '').trim()) return false;
  const prev = prevAwbs(o.previous_tracking_ids);
  return prev.length > 0 && UNSHIPPED.includes(String(o.status || '').toLowerCase());
}

/** The status an unshipped copy of this order has (a free replacement keeps 'shipped'). */
function unshippedStatus(o) {
  const s = String(o.status || '').toLowerCase();
  // 'rto' here only ever means rtoNeverMoved below: a booking that never left.
  if (s !== 'shipped' && s !== 'rto') return s;
  // A never-picked rto is a shipped order the carrier feed relabelled: read its
  // payment as one. Old COD rows carry no payment marker, and the COD check
  // only knows that signature on shipped/delivered, so as 'rto' they read as
  // prepaid and would have gone back as 'paid' (G5LIK, 6N7ZK, 21 Dec dry run).
  const kind = require('./not-picked-up').paymentLabel(s === 'rto' ? { ...o, status: 'shipped' } : o);
  return kind === 'partial_cod' ? 'partial_cod_pending' : kind === 'cod' ? 'cod_pending' : kind === 'replacement' ? 'shipped' : 'paid';
}

/** What the row itself says about its current AWB. Pure; used to pick candidates. */
function rowSaysCancelled(o) {
  const awb = String(o.tracking_id || '').trim();
  if (!awb) return false;
  if (o.courier_cancelled_at && String(o.courier_cancelled_awb || '') === awb) return true;
  const said = (s) => {
    const t = String(s || '').trim().toLowerCase();
    return !!t && /\bcancell?ed\b/.test(t) && !/cancellation\s+requested|rto|return/.test(t);
  };
  return said(o.last_courier_status) || said(o.last_nimbuspost_status);
}

/**
 * An order marked RTO whose parcel we never saw move (owner, 21 Dec 2026).
 *
 * NimbusPost gives up on a booking it cannot pick up in ~10 days. Its own API
 * then calls the AWB cancelled and puts the order back in its New tab, but the
 * carrier's feed (DTDC, Bluedart) says "RTO - In Transit", and that is what the
 * webhook and reconcile wrote here. IC-CW-20261210-YA8Y2: paid ₹2,953, DTDC
 * "Seller Not Available" on 16-18 Dec, "RTO - In Transit" on 21 Dec with no
 * location; NimbusPost v2 showed awb '' and picked_at null. 53 orders from
 * 25 Oct to 10 Dec sat at rto like that, customers waiting, nothing refunded.
 *
 * Pure: only says the row is worth asking about. The courier must still say,
 * LIVE, that this AWB is cancelled before anything moves (a real RTO answers
 * "RTO In Transit" and is left alone). Never when money went back, the parcel
 * is recorded back with us, or the RTO re-ship offer already went out.
 */
function rtoNeverMoved(o) {
  if (!o || String(o.status || '').toLowerCase() !== 'rto') return false;
  if (!String(o.tracking_id || '').trim()) return false;
  if (o.shipment_moved_at || o.rto_back_at || o.rto_offer_state) return false;
  return !(Number(o.refund_amount_paise || 0) > 0);
}

/**
 * Clear the dead AWB and put the order back in Unshipped.
 * Conditional on the AWB still being the order's, so a re-book landing at the
 * same moment wins. Returns { outcome: 'reshipping' | 'raced' | 'failed', ... }.
 */
async function reshipOrder(sb, o, { awb, status, now = new Date() } = {}) {
  const next = status || unshippedStatus(o);
  const prev = prevAwbs(o.previous_tracking_ids);
  const patch = {
    tracking_id: null, courier_name: null, tracking_url: null, awb_assigned_at: null,
    last_courier_status: null, last_courier_status_at: null, last_nimbuspost_status: null,
    courier_cancelled_at: null, courier_cancelled_awb: null,
    // The mark belongs to the dead parcel: left on, the XpressBees re-booking
    // read it as "already told" and the customer never got the new number.
    shipped_notified_at: null,
    previous_tracking_ids: prevAwbsText([...prev, awb]),
    ...(next !== String(o.status || '').toLowerCase() ? { status: next } : {}),
  };
  let res = await sb.from('orders').update(patch).eq('id', o.id).eq('tracking_id', awb).select('id');
  if (res.error && /courier_cancelled_a/.test(res.error.message || '')) {
    delete patch.courier_cancelled_at; delete patch.courier_cancelled_awb;
    res = await sb.from('orders').update(patch).eq('id', o.id).eq('tracking_id', awb).select('id');
  }
  if (res.error) return { outcome: 'failed', reason: res.error.message };
  if (!res.data || !res.data.length) return { outcome: 'raced', reason: 'AWB changed meanwhile' };
  console.log(`[courier-reship] ${o.razorpay_order_id || o.id}: dead AWB ${awb} cleared, ${o.status} -> ${next} (${now.toISOString()})`);
  return { outcome: 'reshipping', status_to: next };
}

// ── Live NimbusPost bookings of orders waiting to be re-shipped ─────────────
//
// 7 of the first 35 orders moved back to Unshipped (6 Dec) already had a live
// NimbusPost re-booking that never wrote back, and XTYZS / IOIA5 / 7W88H were
// three more. Booking such an order again ships it twice, so before anything
// books a re-ship it asks NimbusPost by order number (plain and the push
// suffixes -C, -C1..-C3). XpressBees is covered by the booking guard, which
// reads the panel under the base number.

const NP_DEAD = /cancel|void/i;
// NimbusPost's search is case-sensitive and hand re-pushes go in as '-c'.
const NP_SUFFIXES = ['', '-C', '-C1', '-C2', '-C3', '-c', '-c1', '-c2', '-c3'];
const NP_LOOKBACK_DAYS = 89;
const npBase = (n) => String(n || '').trim().toUpperCase().replace(/-C\d{0,2}$/, '');

/**
 * Map base order number -> [{ awb, status, courier, number }] of NimbusPost
 * shipments that are not cancelled and not one of the order's dead AWBs.
 * Throws when NimbusPost cannot be read: callers must not book blind.
 */
async function npLiveShipments(orders, deps = {}) {
  const v2 = require('./nimbuspost-v2');
  const call = deps.call || v2.makeV2Caller(deps);
  const list = deps.listOrders || v2.listOrders;
  const now = deps.now || Date.now();
  const dead = new Map();
  for (const o of orders || []) {
    const prev = prevAwbs(o.previous_tracking_ids);
    dead.set(String(o.razorpay_order_id || o.id).trim().toUpperCase(), new Set(prev.map((a) => String(a).trim().toUpperCase())));
  }
  const ids = [...dead.keys()];
  const out = new Map();
  for (let i = 0; i < ids.length; i += 20) {
    const numbers = ids.slice(i, i + 20).flatMap((id) => NP_SUFFIXES.map((s) => id + s));
    const rows = await list(call, {
      order_number: numbers.join(','),
      date_from: new Date(now - NP_LOOKBACK_DAYS * 86400e3).toISOString(),
      date_to: new Date(now).toISOString(),
    }, { max: 500, pageSize: 200 });
    for (const r of rows || []) {
      const s = v2.toShipment(r);
      const base = npBase(r.order_number);
      const awb = String(s.awb_number || '').trim();
      if (!awb || !dead.has(base) || NP_DEAD.test(s.ship_status)) continue;
      if (dead.get(base).has(awb.toUpperCase())) continue;
      const have = out.get(base) || [];
      if (!have.some((h) => h.awb === awb)) have.push({ awb, status: s.ship_status, courier: s.courier_name || 'NimbusPost', number: String(r.order_number || '') });
      out.set(base, have);
    }
  }
  return out;
}

/**
 * Point a waiting order at its live NimbusPost shipment: AWB + shipped, only
 * while it still has no AWB and is unshipped. No customer message (the order
 * was announced when first shipped; shipped_at is kept).
 */
async function attachLive(sb, o, hit, { now = new Date() } = {}) {
  const at = now.toISOString();
  const patch = {
    status: 'shipped',
    tracking_id: hit.awb,
    courier_name: hit.courier || 'NimbusPost',
    tracking_url: require('./tracking-url').buildTrackingUrl({ courier: hit.courier || 'NimbusPost', awb: hit.awb, orderNumber: o.razorpay_order_id }),
    awb_assigned_at: at,
    last_nimbuspost_status: hit.status || null,
    ...(o.shipped_at ? {} : { shipped_at: at }),
  };
  const res = await sb.from('orders').update(patch).eq('id', o.id).is('tracking_id', null).in('status', UNSHIPPED).select('id');
  if (res.error) return { outcome: 'failed', reason: res.error.message };
  if (!res.data || !res.data.length) return { outcome: 'raced', reason: 'order changed meanwhile' };
  console.log(`[courier-reship] ${o.razorpay_order_id || o.id}: attached live NimbusPost AWB ${hit.awb} (${hit.status})`);
  return { outcome: 'attached', awb: hit.awb, courier: patch.courier_name };
}

// Orders the owner voided at the courier in order to CANCEL them
// (courier-void-stuck). Their courier cancel is not a reason to ship again.
const KEY_CANCEL_INTENT = 'courier-cancel:intent';

async function readIdSet(key, deps = {}) {
  try {
    const store = deps.store || require('@netlify/blobs').getStore('catalog');
    const list = await store.get(key, { type: 'json' });
    return new Set((Array.isArray(list) ? list : []).map((x) => String(x).trim().toUpperCase()));
  } catch {
    return new Set();
  }
}

async function addIds(key, ids, deps = {}) {
  const store = deps.store || require('@netlify/blobs').getStore('catalog');
  const cur = await readIdSet(key, { store });
  for (const id of ids || []) if (id) cur.add(String(id).trim().toUpperCase());
  await store.setJSON(key, [...cur].slice(-2000));
}

module.exports = { prevAwbs, prevAwbsText, npLiveShipments, attachLive, npBase, KEY_CANCEL_INTENT, readIdSet, addIds, awaitingReship, unshippedStatus, rowSaysCancelled, rtoNeverMoved, reshipOrder, isReplacement, UNSHIPPED, OPEN };

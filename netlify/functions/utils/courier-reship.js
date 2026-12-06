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

/** Back in Unshipped after a courier cancel, waiting for a new AWB. Pure. */
function awaitingReship(o) {
  if (!o || String(o.tracking_id || '').trim()) return false;
  const prev = Array.isArray(o.previous_tracking_ids) ? o.previous_tracking_ids.filter(Boolean) : [];
  return prev.length > 0 && UNSHIPPED.includes(String(o.status || '').toLowerCase());
}

/** The status an unshipped copy of this order has (a free replacement keeps 'shipped'). */
function unshippedStatus(o) {
  const s = String(o.status || '').toLowerCase();
  if (s !== 'shipped') return s;
  const kind = require('./not-picked-up').paymentLabel(o);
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
 * Clear the dead AWB and put the order back in Unshipped.
 * Conditional on the AWB still being the order's, so a re-book landing at the
 * same moment wins. Returns { outcome: 'reshipping' | 'raced' | 'failed', ... }.
 */
async function reshipOrder(sb, o, { awb, now = new Date() } = {}) {
  const next = unshippedStatus(o);
  const prev = Array.isArray(o.previous_tracking_ids) ? o.previous_tracking_ids : [];
  const patch = {
    tracking_id: null, courier_name: null, tracking_url: null, awb_assigned_at: null,
    last_courier_status: null, last_courier_status_at: null, last_nimbuspost_status: null,
    courier_cancelled_at: null, courier_cancelled_awb: null,
    previous_tracking_ids: prev.includes(awb) ? prev : [...prev, awb],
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

module.exports = { KEY_CANCEL_INTENT, readIdSet, addIds, awaitingReship, unshippedStatus, rowSaysCancelled, reshipOrder, isReplacement, UNSHIPPED, OPEN };

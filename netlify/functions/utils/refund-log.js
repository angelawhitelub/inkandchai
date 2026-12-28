'use strict';

/**
 * Who issued each refund, who cancelled each order, when, and by which route
 * (owner, 28 Dec 2026). Kept in the REFUND_LOG Durable Object
 * (worker/refund-log.js), read by admin-refund-log.js (owner only).
 *
 * Nothing has to remember to write here. worker/index.js runs every function
 * and every timed job inside run(), and its fetch patch passes each request to
 * describe(): a request to a payment company for a refund, or an order being
 * set to cancelled, is recorded with whoever started that run. The function
 * that started it wins: a customer's cancel that goes through
 * update-order-status is still the customer's cancel.
 *
 * Functions add the parts only they know with tag() / scope():
 *   how       a sentence, e.g. "The courier had not picked it up 9 days after ordering"
 *   reason    why, in the customer's or the admin's words
 *   customer  true when the customer decided it, whatever code ran it
 *
 * Money returned by hand (UPI, a gateway's own website) makes no request we can
 * see; those places call note().
 *
 * A log must never stop a refund or a cancel: every failure is swallowed.
 */

const { AsyncLocalStorage } = require('node:async_hooks');
const bindings = require('../../../worker/shims/runtime-bindings');

const store = new AsyncLocalStorage();
const flat = (s, max = 300) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
const ORDER_NO = /\bIC-[A-Z0-9]+(?:-[A-Z0-9]+)*/i;
const orderNo = (s) => ((String(s || '').match(ORDER_NO) || [])[0] || '').toUpperCase();

// ── Where it was done ────────────────────────────────────────────────────────
// customer: the customer's own action, even if an admin is signed in on that browser.
// auto:     no person, ever. Everything else: the signed-in person, else automatic.
const C = 'customer'; const A = 'auto';
const ROUTES = {
  'cancel-order':                    ['Cancel button in My Orders', C],
  'cancel-unpicked-order':           ['Cancel button in My Orders', C],
  'cancel-prepaid-order':            ['Cancel button in My Orders', C],
  'order-help':                      ['Order help page (link in our message)', C],
  'rto-answer':                      ['Returned parcel page (link in our email)', C],
  'whatsapp-bot':                    ['WhatsApp chat', C],
  'wrong-cod-refund':                ['Refund button on the tracking page', C],
  'admin-issue-store-credit':        ['Store credit button in the admin'],
  'support-ticket-ai-scheduled':     ['Support ticket', A],
  'razorpay-refund':                 ['Refund button in the admin'],
  'phonepe-refund':                  ['Refund button in the admin'],
  'update-order-status':             ['Order status changed in the admin'],
  'bulk-update-orders':              ['Bulk status update in the admin'],
  'admin-not-picked-up-cancel':      ['Not Picked Up page in the admin'],
  'admin-cancel-stale-backlog':      ['Old orders clean-up in the admin'],
  'admin-nimbuspost-order-cancel':   ['Double booking cancelled in the admin'],
  'process-return':                  ['Returns page in the admin'],
  'cancel-replacement':              ['Replacement cancelled in the admin'],
  'mark-refund-upi-paid':            ['Marked as paid by UPI in the admin'],
  'admin-refund-notice':             ['Refund message sent from the admin'],
  'courier-void-stuck':              ['Stuck parcel cancelled in the admin'],
  'admin-pay-later':                 ['Pay Later page in the admin'],
  'phonepe-retry-refunds-background':['Refund retry'],
  'phonepe-retry-refunds-scheduled': ['Refund retry', A],
  'phonepe-reconcile-refunds-scheduled': ['Refund check', A],
  'unpicked-auto-cancel-scheduled':  ['Automatic cancel of orders not picked up', A],
  'auto-cancel-stale-cod':           ['Automatic cancel of old orders with no courier'],
  'address-ask-scheduled':           ['Automatic cancel: no full address given', A],
  'rto-auto-refund-scheduled':       ['Automatic refund of returned parcels', A],
  'return-tracking-scheduled':       ['Return parcel check', A],
  'xpressbees-status-sync-background': ['XpressBees status check'],
  'xpressbees-webhook':              ['XpressBees update', A],
  'nimbuspost-webhook':              ['NimbusPost update', A],
  'phonepe-webhook':                 ['Payment company update', A],
};
const routeOf = (fn) => ROUTES[fn] || [];
function routeLabel(fn) {
  if (!fn) return '';
  return routeOf(fn)[0] || fn.replace(/-(scheduled|background)$/, '').replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

// ── Who is running ───────────────────────────────────────────────────────────
function run(ctx, fn) { return store.getStore() ? fn() : store.run({ ...ctx, tags: {} }, fn); }
function cleanTags(t) {
  const out = {};
  for (const k of ['how', 'reason']) if (t && k in t) out[k] = flat(t[k]);
  if (t && 'customer' in t) out.customer = !!t.customer;
  return out;
}
/** Add to what is known about the current run. */
function tag(t) { try { const s = store.getStore(); if (s) Object.assign(s.tags, cleanTags(t)); } catch { /* only a log */ } }
/** The same for one piece of work only (one order of a list). */
function scope(t, fn) {
  const s = store.getStore() || { tags: {} };
  return store.run({ ...s, tags: { ...s.tags, ...cleanTags(t) } }, fn);
}

/** { by, via, how, reason } of the current run. by: customer | automatic | owner | owner-key | <staff email> */
function current() {
  const s = store.getStore();
  if (!s) return { by: 'automatic', via: '', how: '', reason: '' };
  const kind = routeOf(s.fn)[1];
  let by = 'automatic';
  if (s.tags.customer || kind === C) by = 'customer';
  else if (kind !== A && !s.cron && s.event) {
    try {
      const auth = require('./admin-auth');
      const payload = auth.getAdminPayload(s.event);
      if (payload) by = require('./ticket-team').personOf(payload) || 'automatic';
      else if (auth.isAdminAuthed(s.event)) by = 'owner-key';
    } catch { /* unknown stays automatic */ }
  }
  return { by, via: s.fn || '', how: s.tags.how || '', reason: s.tags.reason || '' };
}

// ── The log itself ───────────────────────────────────────────────────────────
async function call(body, ms = 3000) {
  const ns = bindings.get('REFUND_LOG');
  if (!ns) return null;
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('timed out')), ms); });
  try {
    const res = await Promise.race([ns.get(ns.idFromName('main')).fetch('https://refund-log.internal/', { method: 'POST', body: JSON.stringify(body) }), late]);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}
async function add(rows) {
  try { if (rows.length) await call({ op: 'add', rows }); } catch (e) { console.error('[refund-log] not recorded:', e.message); }
}

// A payment that failed is not a cancelled order: nothing was bought.
const PAYMENT_JOBS = /^(phonepe|cashfree)-(webhook|verify|reconcile|status)|^(verify-payment|webhook)$/;

/** What this request is about to do, or null when it is neither a refund nor a cancel. Cheap: runs on every fetch. */
function describe(input, init) {
  try {
    const method = String((init && init.method) || 'GET').toUpperCase();
    if ((method !== 'POST' && method !== 'PATCH') || typeof init.body !== 'string') return null;
    const url = new URL(typeof input === 'string' ? input : input.url);
    const path = url.pathname.replace(/\/+$/, '');
    let m;
    if (method === 'POST') {
      if (url.host === 'api.razorpay.com' && (m = /\/payments\/(pay_\w+)\/refund$/.exec(path))) {
        const b = JSON.parse(init.body); const n = b.notes || {};
        return { kind: 'refund', gateway: 'Razorpay', payment_id: m[1], amount: Number(b.amount) || 0, order_no: orderNo(n.order_id || n.order) };
      }
      if (/\/pg\/(payments\/v2|v1)\/refund$/.test(path)) {
        const b = JSON.parse(init.body);
        return { kind: 'refund', gateway: 'PhonePe', refund_id: flat(b.merchantRefundId, 80), amount: Number(b.amount) || 0, order_no: orderFromRefund(b.merchantRefundId) || orderNo(b.originalMerchantOrderId) };
      }
      if (/(^|\.)cashfree\.com$/.test(url.host) && (m = /\/orders\/([^/]+)\/refunds$/.exec(path))) {
        const b = JSON.parse(init.body);
        return { kind: 'refund', gateway: 'Cashfree', refund_id: flat(b.refund_id, 80), amount: Math.round((Number(b.refund_amount) || 0) * 100), order_no: orderNo(decodeURIComponent(m[1])) };
      }
      return null;
    }
    if (!path.endsWith('/rest/v1/orders') || !init.body.includes('cancelled')) return null;
    const b = JSON.parse(init.body);
    if (b.status !== 'cancelled' || b.cancellation_reason === 'payment_failed') return null;
    if (PAYMENT_JOBS.test((store.getStore() || {}).fn || '')) return null;
    const list = (key) => { const v = url.searchParams.get(key) || ''; return v.startsWith('eq.') ? [v.slice(3)] : v.startsWith('in.(') ? v.slice(4, -1).split(',').map((x) => x.replace(/^"|"$/g, '')) : []; };
    const ids = list('id').slice(0, 200); const nos = list('razorpay_order_id').slice(0, 200);
    if (!ids.length && !nos.length) return null;
    return { kind: 'cancel', ids, nos, reason: flat(b.cancellation_reason) };
  } catch { return null; }
}
const orderFromRefund = (id) => ((/^REFUND-(.+)-(?:A\d+|\d{13})$/.exec(String(id || '')) || [])[1] || '').toUpperCase();

/** Gateway words → sent | done | failed */
function stateOf(word) {
  const s = String(word || '').toUpperCase();
  if (/^(PROCESSED|COMPLETED|SUCCESS)$/.test(s)) return 'done';
  if (/^(FAILED|CANCELLED|REJECTED)$/.test(s)) return 'failed';
  return 'sent';
}

/** Record it with the answer. res null = the request itself failed (no answer). */
async function record(act, res, now = Date.now()) {
  try {
    const me = current();
    const base = { at: now, by: me.by, via: me.via, how: me.how, reason: act.reason || me.reason };
    if (act.kind === 'cancel') {
      if (!res || !res.ok) return;
      const rows = res.status === 204 ? null : await res.json().catch(() => null);
      const hit = Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? [rows] : null;
      if (hit && !hit.length) return;                         // a guarded update that matched nothing
      const ids = act.ids.length ? act.ids : act.nos;
      const list = hit ? hit.map((r) => ({ order_uuid: r.id || (ids.length === 1 && act.ids[0]) || '', order_no: r.razorpay_order_id || (ids.length === 1 && act.nos[0]) || '' }))
        : ids.map((v) => (act.ids.length ? { order_uuid: v } : { order_no: v }));
      await add(list.map((o) => ({ ...base, kind: 'cancel', ok: 1, ...o })));
      return;
    }
    const d = res ? await res.json().catch(() => ({})) : {};
    const ok = !!(res && res.ok);
    const err = ok ? '' : !res ? 'No answer from the payment company' : flat((d.error && d.error.description) || d.message || (d.data && d.data.message) || `HTTP ${res.status}`, 200);
    const amount = act.gateway === 'Cashfree' ? Math.round((Number(d.refund_amount) || 0) * 100) : Number(d.amount) || 0;
    await add([{ ...base, kind: 'refund', order_no: act.order_no, gateway: act.gateway, payment_id: act.payment_id || '',
      amount: act.amount || amount, refund_id: act.refund_id || flat(d.id, 80), ok: ok ? 1 : 0,
      state: ok ? stateOf(d.status && act.gateway === 'Razorpay' ? d.status : d.refund_status || d.state) : 'failed', error: err }]);
  } catch (e) { console.error('[refund-log] not recorded:', e.message); }
}

/**
 * Record something no request shows: money returned by hand, or a customer's
 * cancel of a paid order that goes straight to "refund pending".
 * e: { kind:'refund'|'cancel', order, amount?, gateway?, refund_id?, how?, reason?, state? }
 */
async function note(e) {
  try {
    const me = current(); const o = e.order || {};
    await add([{ at: e.at || Date.now(), by: me.by, via: me.via, how: flat(e.how) || me.how, reason: flat(e.reason) || me.reason,
      kind: e.kind, order_no: orderNo(o.razorpay_order_id) || flat(o.razorpay_order_id, 60), order_uuid: flat(o.id, 60), ok: 1,
      amount: Math.round(Number(e.amount) || 0), gateway: flat(e.gateway, 40), refund_id: flat(e.refund_id, 80), state: e.kind === 'refund' ? (e.state || 'done') : '' }]);
  } catch (err) { console.error('[refund-log] not recorded:', err.message); }
}

/** What a refund button paid back: the whole order, or which books / how much of it. */
function paidBack({ full, items, amountPaise, totalPaise, rto }) {
  const books = (Array.isArray(items) ? items : []).map((i) => flat(i && (i.title || i.name), 60)).filter(Boolean);
  const part = books.length ? `Part refund for ${books.join(', ')}` : `Part refund, ₹${Math.round(amountPaise / 100)} of ₹${Math.round(totalPaise / 100)}`;
  return `${full ? 'Full refund' : part}${rto ? '; the parcel came back undelivered' : ''}`;
}

const keysOf = (o) => ({ no: orderNo(o && o.razorpay_order_id) || String((o && o.razorpay_order_id) || ''), uuid: String((o && o.id) || ''), pay: String((o && o.razorpay_payment_id) || '') });
/** Every event of one order, oldest first. */
async function forOrder(order) { const r = await call({ op: 'order', ...keysOf(order) }, 6000); return (r && r.rows) || []; }
/** Events between two times, newest first. */
async function list(from, to, limit = 3000) { const r = await call({ op: 'list', from, to, limit }, 10000); return r || { rows: [], since: 0 }; }

// ── In plain words ───────────────────────────────────────────────────────────
function whoText(by) {
  if (by === 'customer') return 'Customer';
  if (by === 'owner') return 'You (owner login)';
  if (by === 'owner-key') return 'You (owner key, for example through Claude)';
  if (!by || by === 'automatic') return 'Automatic (no person)';
  return `Employee: ${by}`;
}

/** Who and how for the owner's refund email: this order's last refund on record, else the run we are in. */
async function lastRefund(order) {
  try {
    const rows = await forOrder(order);
    const last = rows.filter((r) => r.kind === 'refund' && r.ok).pop();
    const cancel = rows.filter((r) => r.kind === 'cancel').pop();
    const me = last || current();
    return { who: whoText(me.by), via: routeLabel(me.via), how: me.how || (cancel && cancel.how) || '', reason: me.reason || (cancel && cancel.reason) || '',
      cancelledBy: cancel ? whoText(cancel.by) : '', cancelVia: cancel ? routeLabel(cancel.via) : '' };
  } catch (e) { console.error('[refund-log] unreadable:', e.message); return null; }
}

// ── Refunds from before the log ──────────────────────────────────────────────
const DAY = 86400000;
/** "within 30 minutes" / "9 days after ordering" */
function ageText(order, at) {
  const ms = Date.parse(at) - Date.parse(order.created_at);
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms <= 30 * 60000) return 'within 30 minutes of ordering';
  if (ms < 2 * 3600000) return `${Math.round(ms / 60000)} minutes after ordering`;
  if (ms < DAY) return `${Math.round(ms / 3600000)} hours after ordering`;
  const d = Math.floor(ms / DAY);
  return `${d} day${d === 1 ? '' : 's'} after ordering`;
}

const customerWords = (r) => { const s = flat(r); return s === 'customer_request' || s === 'Customer asked to cancel' ? '' : s.replace(/^Customer asked to cancel: /, ''); };
/**
 * What the order itself still says about its cancel or refund. Used for orders
 * from before the log. by is '' when nothing recorded it.
 * @returns {{ by, how, reason }}
 */
function explainOld(o) {
  const src = String(o.cancellation_source || ''); const why = customerWords(o.cancellation_reason); const n = String(o.cancellation_request_note || '');
  const at = o.cancellation_requested_at || o.cancelled_at || o.late_cancel_at || '';
  const age = at ? ageText(o, at) : '';
  const c = (how) => ({ by: 'customer', how: age ? `${how}, ${age}` : how, reason: why });
  if (o.late_cancel_at || src === 'customer_late') return { ...c('Customer cancelled after the courier picked it up; the shipping charge was kept'), reason: '' };
  if (n.startsWith('Customer cancel: not picked up')) {
    if (/stock notice/i.test(n)) return c('Customer cancelled after our out-of-stock message');
    if (/on WhatsApp/i.test(n)) return c('Customer cancelled on WhatsApp before pickup');
    if (/\d\+ days after ordering/i.test(n)) return c('Customer cancelled because the courier had not picked it up in 7+ days');
    return c('Customer cancelled before the courier picked it up');
  }
  if (src === 'customer') return c('Customer cancelled it');
  if (src === 'courier_xpressbees') return { by: 'automatic', how: 'The courier cancelled the shipment', reason: why };
  if (/^(no_awb_|stale_)/.test(src) || o.auto_cancelled_at) return { by: 'automatic', how: 'Cancelled automatically: no courier movement', reason: why };
  if (/^admin/.test(src)) return { by: '', how: 'Cancelled in the admin', reason: why };
  if (o.wrong_cod_refund_at) return { by: 'automatic', how: 'Customer had paid online and was charged again at the door', reason: '' };
  if (o._return) return { by: '', how: 'Refund for a returned book', reason: flat(o._return.reason) };
  if (o.rto_back_at || o.rto_requested_at || /^rto/i.test(String(o.status || '')) || /\brto\b|return(ed)? to origin/i.test(String(o.last_courier_status || ''))) return { by: '', how: 'Parcel came back undelivered', reason: '' };
  if (Array.isArray(o.refund_items) && o.refund_items.length && o.status !== 'refunded') return { by: '', how: 'Part refund', reason: flat(o.refund_items.map((i) => i && (i.title || i.name)).filter(Boolean).join(', '), 200) };
  if (o.delivered_at) return { by: '', how: 'Refund after delivery', reason: why };
  return { by: '', how: why ? 'Cancelled' : '', reason: why };
}

module.exports = { run, tag, scope, current, describe, record, note, paidBack, forOrder, list, lastRefund, whoText, routeLabel, explainOld, ageText, stateOf, ROUTES };

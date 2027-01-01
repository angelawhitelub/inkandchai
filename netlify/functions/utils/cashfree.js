'use strict';

/**
 * Cashfree Payment Gateway, API version 2023-08-01 (owner, 22 Dec 2026).
 * Docs: cashfree.com/docs/api-reference/payments/previous/v2023-08-01/overview
 *
 * The answers here are turned into PhonePe's shape ({ state, amount in paise,
 * paymentDetails[], splitInstruments[] }) so the paid, clean-up and refund code
 * written for PhonePe serves both. What differs is only who is asked, and that
 * is decided in one place: gatewayFor().
 *
 * How a Cashfree order is known:
 *   paid      orders.razorpay_payment_id = cf_<Cashfree payment id>
 *   not paid  cart_items[0]._gateway = 'cashfree' (status is pending_phonepe,
 *             the shop's "awaiting online payment", which every report,
 *             courier push and stock count already leaves out)
 *
 * Secrets: CASHFREE_APP_ID, CASHFREE_SECRET_KEY (scripts/set-cashfree-keys.sh).
 * Vars:    CASHFREE_CHECKOUT = "on" shows it at checkout (wrangler.toml);
 *          CASHFREE_ENV = "sandbox" for test keys.
 */
const crypto = require('crypto');

const API_VERSION = '2023-08-01';
const PID = 'cf_';
const ORDER_MINUTES = 20;                       // same life as a PhonePe page

const configured = () => !!(process.env.CASHFREE_APP_ID && process.env.CASHFREE_SECRET_KEY);
const checkoutOn = () => configured() && String(process.env.CASHFREE_CHECKOUT || '').toLowerCase() === 'on';
const mode = () => (process.env.CASHFREE_ENV === 'sandbox' ? 'sandbox' : 'production');
const host = () => (mode() === 'sandbox' ? 'https://sandbox.cashfree.com/pg' : 'https://api.cashfree.com/pg');

const isCashfreeId = (pid) => String(pid || '').startsWith(PID);
const toPaise = (rs) => Math.round((Number(rs) || 0) * 100);

/** 'razorpay' | 'phonepe' | 'cashfree' for an order row (or a bare payment id). */
function gatewayOf(orderOrPid) {
  const row = orderOrPid && typeof orderOrPid === 'object' ? orderOrPid : { razorpay_payment_id: orderOrPid };
  const pid = String(row.razorpay_payment_id || '');
  if (pid.startsWith('pay_')) return 'razorpay';
  if (isCashfreeId(pid)) return 'cashfree';
  if (pid && !/^(prepaid|manual|cod|plink)\s*:/i.test(pid)) return 'phonepe';
  const first = Array.isArray(row.cart_items) ? row.cart_items[0] : null;
  return first && first._gateway === 'cashfree' ? 'cashfree' : 'phonepe';
}
const gatewayLabel = (o) => ({ razorpay: 'Razorpay', cashfree: 'Cashfree', phonepe: 'PhonePe' }[gatewayOf(o)]);

// Which gateway holds an order, by order number. Never changes, so remembered.
const known = new Map();
function remember(order) {
  const id = String((order && order.razorpay_order_id) || '');
  if (!id) return;
  if (known.size > 5000) known.clear();
  known.set(id, gatewayOf(order));
}
/** Throws when the order cannot be read: guessing the gateway on a refund is not safe. */
async function gatewayFor(orderId, deps = {}) {
  const id = String(orderId || '');
  if (!configured() || !id || require('./phonepe-link').isLinkPayment(id)) return 'phonepe';
  if (known.has(id)) return known.get(id);
  const db = deps.db || require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data, error } = await db.from('orders').select('razorpay_order_id, razorpay_payment_id, cart_items').eq('razorpay_order_id', id).limit(1);
  if (error) throw new Error(`could not read which gateway ${id} used: ${error.message}`);
  const row = data && data[0];
  if (!row) return 'phonepe';
  remember(row);
  return known.get(id);
}
/** REFUND-<order>-A0 (or the old REFUND-<order>-<13 digits>) → <order> */
const orderOfRefund = (refundId) => (/^REFUND-(.+)-(?:A\d+|\d{13})$/.exec(String(refundId || '')) || [])[1] || '';

// ── The API ─────────────────────────────────────────────────────────────────
async function call(method, path, body) {
  const res = await fetch(`${host()}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json', 'x-api-version': API_VERSION,
      'x-client-id': process.env.CASHFREE_APP_ID, 'x-client-secret': process.env.CASHFREE_SECRET_KEY,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
const reason = (r) => r.data.message || r.data.code || `HTTP ${r.status}`;

/** Cashfree insists on the phone number. A name or email it would refuse is left out. */
function customerFields({ name, phone, email }) {
  const customer = { customer_phone: String(phone) };
  const n = String(name || '').trim().slice(0, 100);
  if (n.length >= 3) customer.customer_name = n;
  const e = String(email || '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 100) customer.customer_email = e;
  return customer;
}

/** Opens an order at Cashfree; the browser opens the payment page with the session id. */
async function createOrder({ orderId, amountPaise, name, phone, email, returnUrl, notifyUrl }) {
  const customer = { customer_id: `c${String(phone).replace(/\D/g, '')}`, ...customerFields({ name, phone, email }) };
  const r = await call('POST', '/orders', {
    order_id: orderId,
    order_amount: amountPaise / 100,
    order_currency: 'INR',
    customer_details: customer,
    order_meta: { return_url: returnUrl, notify_url: notifyUrl },
    order_expiry_time: new Date(Date.now() + ORDER_MINUTES * 60000).toISOString(),
    order_note: `Ink and Chai order ${orderId}`,
  });
  if (!r.ok || !r.data.payment_session_id) throw new Error(reason(r));
  return { sessionId: r.data.payment_session_id, cfOrderId: r.data.cf_order_id, mode: mode() };
}

/**
 * Where an order's payment stands, in PhonePe's shape.
 * A failed try leaves a Cashfree order open for another, so only an expired or
 * closed order counts as FAILED. detail 'NOT_PAID' = open, nothing in progress.
 */
async function getOrderStatus(orderId) {
  const path = `/orders/${encodeURIComponent(orderId)}`;
  const r = await call('GET', path);
  if (!r.ok) return { ok: false, status: r.status, data: r.data };
  const st = String(r.data.order_status || '').toUpperCase();
  const pays = await call('GET', `${path}/payments`).catch(() => ({ ok: false, data: [] }));
  const list = pays.ok && Array.isArray(pays.data) ? pays.data : [];
  const at = (s) => list.find((p) => String(p.payment_status || '').toUpperCase() === s);
  const data = { orderId: r.data.cf_order_id, amount: toPaise(r.data.order_amount), paymentDetails: [] };
  if (st === 'PAID') {
    const p = at('SUCCESS');
    data.state = 'COMPLETED';
    data.paymentDetails = [{
      state: 'COMPLETED', transactionId: p ? `${PID}${p.cf_payment_id}` : `${PID}order_${r.data.cf_order_id}`,
      rail: { utr: (p && p.bank_reference) || '' },
    }];
  } else if (at('PENDING') || !pays.ok) {
    data.state = 'PENDING';
  } else if (['EXPIRED', 'TERMINATED'].includes(st)) {
    data.state = 'FAILED';
  } else {
    data.state = 'PENDING'; data.detail = 'NOT_PAID';
  }
  return { ok: true, status: 200, data };
}

function refundShape(d) {
  const st = String(d.refund_status || '').toUpperCase();
  const state = st === 'SUCCESS' ? 'COMPLETED' : ['CANCELLED', 'REJECTED', 'FAILED'].includes(st) ? 'FAILED' : st ? 'PENDING' : '';
  return {
    state, refundId: d.cf_refund_id != null ? String(d.cf_refund_id) : null, amount: toPaise(d.refund_amount),
    message: d.status_description || '',
    splitInstruments: d.refund_arn ? [{ state, rail: { utr: String(d.refund_arn) } }] : [],
  };
}

/** Same id twice = same refund at Cashfree, so a repeat cannot pay twice. */
async function issueRefund({ orderId, refundId, amountPaise }) {
  const r = await call('POST', `/orders/${encodeURIComponent(orderId)}/refunds`, {
    refund_id: refundId, refund_amount: amountPaise / 100, refund_note: `Refund for order ${orderId}`, refund_speed: 'STANDARD',
  });
  const data = r.ok ? refundShape(r.data) : r.data;
  return { ok: r.ok, status: r.status, state: data.state || '', data };
}

/** Throws unless Cashfree gives a clear answer (including "no such refund"). */
async function getRefundStatus(refundId) {
  const orderId = orderOfRefund(refundId);
  if (!orderId) return { ok: false, status: 404, state: '', data: { code: 'REFUND_NOT_FOUND' } };
  const r = await call('GET', `/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}`);
  if (r.status === 404) return { ok: false, status: 404, state: '', data: { ...r.data, code: 'REFUND_NOT_FOUND' } };
  if (!r.ok) throw new Error(`Cashfree refund status: ${reason(r)}`);
  const data = refundShape(r.data);
  return { ok: true, status: 200, state: data.state, data };
}

/** Every refund Cashfree holds for an order, straight from Cashfree (reads only). */
async function listRefunds(orderId) {
  const r = await call('GET', `/orders/${encodeURIComponent(orderId)}/refunds`);
  if (!r.ok) throw new Error(`Cashfree refunds: ${reason(r)}`);
  return (Array.isArray(r.data) ? r.data : []).map((d) => ({ refund_id: d.refund_id, gateway_state: d.refund_status, processed_at: d.processed_at || null, ...refundShape(d) }));
}

// ── Payment links ───────────────────────────────────────────────────────────
// A page hosted by Cashfree where one customer pays one amount, for anything
// (owner, 2 Jan 2027; made and remembered by utils/payment-links).
const LINK_STATE = { ACTIVE: 'open', PARTIALLY_PAID: 'open', PAID: 'paid', EXPIRED: 'expired', CANCELLED: 'cancelled' };
const linkPath = (id) => `/links/${encodeURIComponent(id)}`;
function linkShape(r) {
  if (!r.ok) throw new Error(reason(r));
  const state = LINK_STATE[String(r.data.link_status || '').toUpperCase()];
  if (!state) throw new Error(`Cashfree gave an unknown link state: ${r.data.link_status || 'none'}`);
  return { id: r.data.link_id, url: r.data.link_url || '', state, paidPaise: toPaise(r.data.link_amount_paid) };
}

/** until = when it stops working (ms). Cashfree texts or emails the customer only when asked to. */
async function createLink({ linkId, amountPaise, purpose, name, phone, email, until, notifyUrl, sms, mail }) {
  const link = linkShape(await call('POST', '/links', {
    link_id: linkId,
    link_amount: amountPaise / 100,
    link_currency: 'INR',
    link_purpose: purpose,
    customer_details: customerFields({ name, phone, email }),
    link_partial_payments: false,
    link_auto_reminders: false,
    link_notify: { send_sms: !!sms, send_email: !!mail },
    link_expiry_time: new Date(until).toISOString(),
    link_meta: { notify_url: notifyUrl },
  }));
  if (!/^https:\/\//.test(link.url)) throw new Error('Cashfree sent no link');
  return link;
}
const getLink = async (linkId) => linkShape(await call('GET', linkPath(linkId)));
/** Cashfree refuses this unless the link is still open. */
const cancelLink = async (linkId) => linkShape(await call('POST', `${linkPath(linkId)}/cancel`));
/** The payment behind a paid link, or null. A refund at Cashfree names `order`. */
async function linkPayment(linkId) {
  const rows = (r) => (r.ok && Array.isArray(r.data) ? r.data : []);
  const is = (v, want) => String(v || '').toUpperCase() === want;
  const order = rows(await call('GET', `${linkPath(linkId)}/orders?status=PAID`)).find((o) => is(o.order_status, 'PAID'));
  if (!order) return null;
  const p = rows(await call('GET', `/orders/${encodeURIComponent(order.order_id)}/payments`)).find((x) => is(x.payment_status, 'SUCCESS')) || {};
  return { order: order.order_id, payment: String(p.cf_payment_id || ''), utr: String(p.bank_reference || ''), at: Date.parse(p.payment_completion_time || p.payment_time || '') || 0 };
}

// What Cashfree has sent us, per kind of event: how many, when, and what came
// of the last one. The only way to see that a webhook set up in the Cashfree
// dashboard really arrives (owner, 25 Dec 2026). Never stops the event itself.
const hookStore = () => require('@netlify/blobs').getStore('cashfree');
let lastBad = 0;
async function noteHook(kind, { order = '', result = '' } = {}) {
  if (kind === 'BAD_SIGNATURE') {                // anyone can post rubbish: one note a minute
    if (Date.now() - lastBad < 60000) return;
    lastBad = Date.now();
  }
  try {
    const store = hookStore();
    const all = (await store.get('hooks', { type: 'json' })) || {};
    const key = String(kind).slice(0, 60);
    if (!all[key] && Object.keys(all).length >= 40) return;
    all[key] = { count: ((all[key] && all[key].count) || 0) + 1, last: new Date().toISOString(), order: String(order).slice(0, 60), result: String(result).slice(0, 120) };
    await store.setJSON('hooks', all);
  } catch (e) { console.warn('[cashfree] hook note:', e.message); }
}
const hooksSeen = async () => (await hookStore().get('hooks', { type: 'json' })) || {};

// ── Webhook ─────────────────────────────────────────────────────────────────
/** base64(HMAC-SHA256(timestamp + raw body, secret key)) */
function verifySignature(rawBody, headers = {}) {
  const key = process.env.CASHFREE_SECRET_KEY || '';
  const ts = String(headers['x-webhook-timestamp'] || ''); const got = String(headers['x-webhook-signature'] || '');
  if (!key || !ts || !got) return false;
  const want = Buffer.from(crypto.createHmac('sha256', key).update(ts + rawBody).digest('base64'));
  const have = Buffer.from(got);
  return want.length === have.length && crypto.timingSafeEqual(want, have);
}

/** A Cashfree event as the PhonePe event phonepe-webhook handles, or null to ignore. */
function toPhonePeEvent(body) {
  const d = (body && body.data) || {};
  if (body.type === 'PAYMENT_SUCCESS_WEBHOOK' && d.order && d.payment && d.payment.payment_status === 'SUCCESS') {
    return { event: 'checkout.order.completed', payload: {
      merchantOrderId: d.order.order_id, state: 'COMPLETED', amount: toPaise(d.order.order_amount),
      paymentDetails: [{ state: 'COMPLETED', transactionId: `${PID}${d.payment.cf_payment_id}` }],
    } };
  }
  if (body.type === 'REFUND_STATUS_WEBHOOK' && d.refund) {
    const s = refundShape(d.refund);
    return { event: `pg.refund.${s.state === 'COMPLETED' ? 'completed' : s.state === 'FAILED' ? 'failed' : 'pending'}`, payload: {
      ...s, merchantRefundId: d.refund.refund_id, originalMerchantOrderId: d.refund.order_id,
    } };
  }
  return null;   // a failed or dropped try (the customer can try again), charges, auto-refunds
}

module.exports = {
  configured, checkoutOn, mode, isCashfreeId, gatewayOf, gatewayLabel, gatewayFor, remember, orderOfRefund,
  createLink, getLink, cancelLink, linkPayment,
  createOrder, getOrderStatus, issueRefund, getRefundStatus, listRefunds, noteHook, hooksSeen, verifySignature, toPhonePeEvent, ORDER_MINUTES,
  _forget: () => known.clear(),
};

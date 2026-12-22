'use strict';

/**
 * PhonePe payment links (owner, 22 Dec 2026: "move both to phonepe too").
 * For WhatsApp-bot prepaid orders and Pay Later; both used Razorpay links.
 *
 * A PhonePe payment page dies after 20 minutes, so what the customer gets is
 * OUR link, https://inkandchai.in/pay/<order id>/<signature> (pay-link.js),
 * which opens a fresh PhonePe page when they press Pay.
 *
 * Each payment page needs its own PhonePe order id: <order id>_L1, _L2 …
 * They are never the plain order id, on purpose: phonepe-webhook, -verify-status
 * and the sweep read a plain id as a checkout order and would mark a delivered
 * Pay Later order "paid" or, when a page expires, "cancelled".
 *
 * ONE page is live at a time. Before opening another we ask PhonePe about the
 * last one: paid → settle; still pending → send them back to the same page;
 * only a failed or expired one is replaced. So nobody can pay twice.
 *
 * The state is one string, kept where the Razorpay link id was kept
 * (bot_order_requests.razorpay_payment_link_id / the Pay Later link_id):
 *   phonepe:0                              link sent, never opened
 *   phonepe:<PhonePe order id>|<ms>|<url>  last page opened
 * Refunds need the PhonePe order id, not ours: refundOrderId() below.
 */
const crypto = require('crypto');

const PREFIX = 'phonepe:';
const UNOPENED = `${PREFIX}0`;
const SITE = 'https://inkandchai.in';
const PAGE_SECONDS = 1200;                 // same as checkout
const REUSE_MS = (PAGE_SECONDS - 120) * 1000;
const BOT_LINK_DAYS = 7;                   // prices move; a bot order's link stops after this
const MOID_RE = /^(.+)_L\d{1,3}$/;
const LABEL = 'pay-link:v1:';

const isLinkPayment = (moid) => MOID_RE.test(String(moid || ''));
/** IC-W-…_L2 → IC-W-…; any other id comes back unchanged. */
const baseOrderId = (moid) => { const m = MOID_RE.exec(String(moid || '')); return m ? m[1] : String(moid || ''); };
const isPhonePeState = (s) => String(s || '').startsWith(PREFIX);

function parseState(s) {
  if (!isPhonePeState(s) || s === UNOPENED) return { moid: '', n: 0, at: 0, url: '' };
  const [moid, at, ...rest] = String(s).slice(PREFIX.length).split('|');
  return { moid, n: Number((/_L(\d+)$/.exec(moid) || [])[1]) || 0, at: Number(at) || 0, url: rest.join('|') };
}
const buildState = (moid, at, url = '') => `${PREFIX}${moid}|${at}|${url}`;

// ── The signed link ─────────────────────────────────────────────────────────
const secret = () => process.env.PAY_LINK_SECRET || process.env.REVIEW_LINK_SECRET || process.env.ADMIN_SECRET || '';
function sign(orderId) {
  const key = secret(); const id = String(orderId || '').trim();
  if (!key || !id) return '';
  return crypto.createHmac('sha256', key).update(LABEL + id).digest('base64url').slice(0, 24);
}
function verify(orderId, token) {
  const want = sign(orderId); const got = String(token || '');
  if (!want || want.length !== got.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got)); } catch { return false; }
}
const linkUrl = (orderId) => `${SITE}/pay/${encodeURIComponent(orderId)}/${sign(orderId)}`;

/** Same shape as the Razorpay helper it replaces: { id, short_url }. No call to PhonePe yet. */
async function createPhonePeLink({ amountPaise, orderId, referenceId } = {}) {
  const id = String(orderId || referenceId || '').trim();
  if (!id) throw new Error('Payment link needs an order id');
  if (!(Math.round(Number(amountPaise) || 0) >= 100)) throw new Error('amountPaise must be >= 100');
  if (!sign(id)) throw new Error('Payment link secret is not configured');
  return { id: UNOPENED, short_url: linkUrl(id), status: 'created' };
}

// ── Asking PhonePe ──────────────────────────────────────────────────────────
/** @returns {{ state:'COMPLETED'|'PENDING'|'FAILED'|'NONE', paymentId, amountPaise }} throws when PhonePe gives no clear answer */
async function pageStatus(moid, deps = {}) {
  const r = await (deps.getOrderStatus || require('./phonepe-core').getOrderStatus)(moid);
  const d = r.data || {};
  if (!r.ok) {
    if (r.status === 404 || /ORDER_NOT_FOUND|no entry found/i.test(`${d.code || ''} ${d.message || ''}`)) return { state: 'NONE', paymentId: null, amountPaise: 0 };
    throw new Error(`PhonePe status ${r.status}: ${d.message || d.code || 'no answer'}`);
  }
  const state = String(d.state || '').toUpperCase();
  if (state === 'COMPLETED') {
    const legs = Array.isArray(d.paymentDetails) ? d.paymentDetails : [];
    const leg = legs.find((x) => String(x.state || '').toUpperCase() === 'COMPLETED') || legs[0] || {};
    return { state, paymentId: leg.transactionId || leg.paymentId || d.orderId || moid, amountPaise: Number(d.amount) || 0 };
  }
  if (['FAILED', 'DECLINED', 'CANCELLED', 'EXPIRED'].includes(state)) return { state: 'FAILED', paymentId: null, amountPaise: 0 };
  if (state === 'PENDING') return { state, paymentId: null, amountPaise: 0 };
  throw new Error(`PhonePe gave an unknown state: ${state || 'none'}`);
}

/** Drop-in for razorpay-payment-link's fetchPaymentLinkStatus, for either gateway's link id. */
async function fetchLinkStatus(linkId, deps = {}) {
  if (!isPhonePeState(linkId)) return require('./razorpay-payment-link').fetchPaymentLinkStatus(linkId);
  const { moid } = parseState(linkId);
  if (!moid) return { status: 'created', paymentId: null, amountPaise: null };
  const s = await pageStatus(moid, deps);
  return s.state === 'COMPLETED'
    ? { status: 'paid', paymentId: s.paymentId, amountPaise: s.amountPaise }
    : { status: 'created', paymentId: null, amountPaise: null };
}

async function createPage({ moid, amountPaise, name, phone, message, returnUrl }) {
  const core = require('./phonepe-core');
  const res = await fetch(`${core.phonePeHost()}/pg/checkout/v2/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: await core.getAccessToken() },
    body: JSON.stringify({
      merchantOrderId: moid,
      amount: amountPaise,
      expireAfter: PAGE_SECONDS,
      metaInfo: { udf1: String(name || '').slice(0, 80), udf2: String(phone || '').slice(0, 20), udf4: 'payment_link' },
      paymentFlow: { type: 'PG_CHECKOUT', message, merchantUrls: { redirectUrl: returnUrl } },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.redirectUrl) throw new Error(`PhonePe pay ${res.status}: ${data.message || data.code || 'no payment page'}`);
  return data.redirectUrl;
}

// ── What a link is for ──────────────────────────────────────────────────────
const titlesOf = (items) => (Array.isArray(items) ? items : []).map((i) => i && (i.title || i.name)).filter(Boolean).join(', ');

/** The order behind a link, or null. closed = why it cannot be paid (shown to the customer). */
async function loadTarget(db, orderId, deps = {}) {
  const id = String(orderId || '').trim();
  if (/^IC-W-/i.test(id)) {
    const { data, error } = await db.from('bot_order_requests').select('*').eq('order_id', id).limit(1);
    if (error) throw new Error(error.message);
    const row = data && data[0];
    if (row && isPhonePeState(row.razorpay_payment_link_id)) {
      const paid = row.payment_status === 'paid';
      const age = (deps.now || Date.now()) - Date.parse(row.created_at || 0);
      return {
        kind: 'bot', id, row, paid, due: Math.round(Number(row.amount_paise) || 0), state: row.razorpay_payment_link_id,
        name: row.customer_name, phone: row.customer_phone, books: row.books,
        closed: paid ? '' : row.customer_cancelled_at || /cancel|discard/i.test(row.status || '') ? 'This order was cancelled.'
          : row.order_pushed_id ? 'This order is already confirmed, so nothing needs to be paid here.'
          : age > BOT_LINK_DAYS * 86400000 ? 'This payment link has expired.' : '',
      };
    }
    return null;
  }
  const PL = require('./pay-later-kind');
  const { data, error } = await db.from('orders').select('*').eq('razorpay_order_id', id).limit(1);
  if (error) throw new Error(error.message);
  const row = data && data[0];
  const meta = PL.payLaterMeta(row);
  if (!meta || !isPhonePeState(meta.link_id)) return null;
  const paid = !PL.isUnpaidPayLater(row);
  return {
    kind: 'pay_later', id, row, paid, due: Math.round(Number(row.amount_paise) || 0), state: meta.link_id,
    name: row.customer_name, phone: row.customer_phone, books: titlesOf(row.cart_items),
    closed: !paid && /cancel|refund|rto|reject/i.test(row.status || '') ? 'This order was cancelled or returned.' : '',
  };
}

/** Saves the new state only if nobody changed it since we read it. */
async function swapState(db, target, from, to) {
  let q;
  if (target.kind === 'bot') {
    q = db.from('bot_order_requests').update({ razorpay_payment_link_id: to }).eq('id', target.row.id).eq('razorpay_payment_link_id', from);
  } else {
    const items = target.row.cart_items.map((it, i) => (i === 0 ? { ...it, _payment: { ...it._payment, link_id: to } } : it));
    q = db.from('orders').update({ cart_items: items }).eq('id', target.row.id).is('razorpay_payment_id', null)
      .eq('cart_items->0->_payment->>link_id', from);
    target = Object.assign(target, { row: { ...target.row, cart_items: items } });
  }
  const { data, error } = await q.select('id');
  if (error) throw new Error(error.message);
  return !!(data && data.length);
}

// ── Paid ────────────────────────────────────────────────────────────────────
async function settle(db, target, s, deps = {}) {
  if (target.paid) return { ok: true, already: true };
  if (s.amountPaise && s.amountPaise < target.due) {
    const alert = deps.ownerAlert || require('./pay-later-notify').ownerAlert;
    await alert(`⚠️ ${target.id}: PhonePe has ₹${s.amountPaise / 100} against ₹${target.due / 100} due. Not marked paid, please check it.`);
    return { ok: false, error: 'short payment' };
  }
  if (target.kind === 'bot') return (deps.settleBotPayment || require('./bot-payment').settleBotPayment)(db, target.row, deps);
  return (deps.markPayLaterPaid || require('./pay-later-link').markPayLaterPaid)(db, target.row, { paymentId: s.paymentId, how: 'link' }, deps);
}

/** The webhook's path: a payment page (…_L1) reported something. Always asks PhonePe itself. */
async function settleByPage(db, moid, deps = {}) {
  const target = await loadTarget(db, baseOrderId(moid), deps);
  if (!target) return { ok: false, error: 'no order for this link' };
  const current = parseState(target.state).moid === moid;
  if (target.paid && current) return { ok: true, already: true };
  const s = await pageStatus(moid, deps);
  if (s.state !== 'COMPLETED') return { ok: true, state: s.state };
  if (target.paid) {
    // An older page came through after the order was already paid.
    const alert = deps.ownerAlert || require('./pay-later-notify').ownerAlert;
    await alert(`⚠️ ${target.id} may have been paid twice: PhonePe also has ₹${s.amountPaise / 100} on ${moid} (${s.paymentId}). Please check it in the PhonePe dashboard.`);
    return { ok: true, duplicate: true, state: s.state };
  }
  // Refunds name the page in the saved state, so it must be the one that was paid.
  if (!current) await swapState(db, target, target.state, buildState(moid, deps.now || Date.now()));
  return { ...(await settle(db, target, s, deps)), state: s.state };
}

/** Where the last page stands; marks the order paid if it was. */
async function check(db, target, deps = {}) {
  if (target.paid) return 'paid';
  const st = parseState(target.state);
  if (!st.moid) return 'unopened';
  const s = await pageStatus(st.moid, deps);
  if (s.state === 'COMPLETED') { const r = await settle(db, target, s, deps); return r.ok ? 'paid' : 'review'; }
  return s.state === 'PENDING' ? 'pending' : 'failed';
}

/** The customer pressed Pay. @returns {{ redirect } | { paid } | { wait } | { review }} */
async function openPage(db, target, deps = {}) {
  const now = deps.now || Date.now();
  const last = parseState(target.state);
  const where = await check(db, target, deps);
  if (where === 'paid') return { paid: true };
  if (where === 'review') return { review: true };
  if (where === 'pending') return last.url && now - last.at < REUSE_MS ? { redirect: last.url } : { wait: true };
  // A claim whose page is still being made by a tap a moment ago.
  if (last.moid && !last.url && now - last.at < 30000) return { wait: true };

  const moid = `${target.id}_L${last.n + 1}`;
  const claim = buildState(moid, now);
  if (!(await swapState(db, target, target.state, claim))) return { wait: true };
  const url = await (deps.createPage || createPage)({
    moid, amountPaise: target.due, name: target.name, phone: target.phone,
    message: `Ink & Chai order ${target.id}`, returnUrl: `${linkUrl(target.id)}?back=1`,
  });
  await swapState(db, target, claim, buildState(moid, now, url));
  return { redirect: url };
}

/**
 * The id PhonePe knows a paid order by. Refunds must name it. Checkout orders
 * use our own id; link orders were paid as <id>_L<n>. If the lookup fails we
 * return our id: PhonePe then refuses the refund, it cannot pay a wrong order.
 */
async function refundOrderId(displayId, deps = {}) {
  const id = String(displayId || '');
  try {
    const db = deps.db || require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const target = await loadTarget(db, id, deps);
    return (target && parseState(target.state).moid) || id;
  } catch (e) {
    console.warn(`[phonepe-link] refund id lookup ${id}: ${e.message}`);
    return id;
  }
}

module.exports = {
  createPhonePeLink, fetchLinkStatus, isPhonePeState, isLinkPayment, baseOrderId, parseState, buildState,
  sign, verify, linkUrl, loadTarget, settleByPage, check, openPage, refundOrderId, pageStatus,
  createPage, UNOPENED, BOT_LINK_DAYS,
};

'use strict';

/**
 * Payment links made by hand in the admin (owner, 2 Jan 2027: "payment link
 * generator … for me and my employee via which any amount value link could be
 * generated for any customer").
 *
 * The customer gets OUR link, https://inkandchai.in/pay/PL-7K3MQ9XA/<signature>
 * (pay-link.js). Pressing Pay there opens an ordinary Cashfree order, because
 * this account may not make Cashfree's own links ("link_creation_api is not
 * enabled or approved", tried on 2 Jan 2027). Not Razorpay: its account was under
 * review with payouts on hold.
 *
 * A Cashfree order lives 20 minutes, so a link may need several: PL-7K3MQ9XA_1,
 * _2 … ONE can be paid at a time: before the next is opened the last one is asked
 * about and closed. The first is opened while the link is being made, so that an
 * amount or a number Cashfree refuses is seen by us and never by the customer.
 *
 * A link stands on its own: being paid changes no order and no sales report. The
 * order number on it only says what the money is for. Only Cashfree decides that
 * it is paid; a webhook or a visit just makes us ask.
 *
 * All links are one strongly consistent document (utils/doc-list): two people may
 * make links at once, and a customer may open one a second after it was made.
 *   state  open | paid | cancelled   (open and past `until` = expired)
 *   n      number of its last Cashfree order;  sid, sat: its page, and since when
 *   live   that order may still be paid
 */
const crypto = require('crypto');
const cf = require('./cashfree');
const { indianMobile } = require('./indian-mobile');
const { docList } = require('./doc-list');
const { linkUrl } = require('./phonepe-link');

const WEBHOOK = 'https://inkandchai.in/.netlify/functions/cashfree-webhook';
const DAYS = [1, 3, 7, 15, 30];
const KEEP = 1500;                 // the newest
const ASK = 30;                    // links asked about when the admin page is opened
const REUSE_MS = (cf.ORDER_MINUTES - 5) * 60000;
const MAKING_MS = 60000;           // a press whose Cashfree order may still be on its way
const DAY = 86400000;
const IST = 5.5 * 3600000;

const list = docList('payment-links', (doc) => (Array.isArray(doc && doc.items) ? doc.items : []), { mirror: false });
const find = async (id) => (await list.readList()).find((l) => l.id === id) || null;
/** Changes one link; returns it as saved. */
const patch = async (id, change) => (await list.update((all) => all.map((l) => (l.id === id ? change(l) : l)))).find((l) => l.id === id) || null;

const isLink = (id) => /^PL-[2-9A-HJ-NP-Z]{8}$/.test(String(id || ''));
/** PL-7K3MQ9XA_2 → PL-7K3MQ9XA; '' for the shop's own orders. */
const linkOf = (cfOrder) => { const [id, n] = String(cfOrder || '').split('_'); return isLink(id) && /^\d+$/.test(n || '') ? id : ''; };
const lastOrder = (l) => `${l.id}_${l.n}`;

const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const dateIST = (ms) => new Date(ms).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric' });
/** 11:59 PM in India, that many days from today. */
const endsAt = (days, now) => (Math.floor((now + IST) / DAY) + days + 1) * DAY - IST - 60000;

/** "1,299.50" → 129950. 0 when it is not an amount. */
function paiseOf(raw) {
  const m = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(String(raw == null ? '' : raw).replace(/[₹,\s]/g, ''));
  return m ? Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0')) : 0;
}
/** 10 digits in India. A number of another country only when it was written with its + or 00. */
function phoneOf(raw) {
  const s = String(raw == null ? '' : raw).replace(/[^\d+]/g, '').replace(/^00/, '+');
  const abroad = /^\+(?!91)(\d{8,15})$/.exec(s);
  return abroad ? `+${abroad[1]}` : indianMobile(s) || '';
}

/** What was typed → { link } or { error }. */
function parse(body, now) {
  const amount = paiseOf(body.amount);
  if (amount < 100) return { error: 'Enter the amount in rupees, for example 499 or 499.50. The smallest is ₹1.' };
  const phone = phoneOf(body.phone);
  if (!phone) return { error: 'Enter the customer’s 10-digit mobile number. Cashfree takes no payment without it. For a number outside India, start with + and the country code.' };
  const order = clean(body.order, 40).toUpperCase();
  if (order && !/^IC-[A-Z0-9-]+$/.test(order)) return { error: 'That order number does not look right. Correct it or leave it empty.' };
  const what = clean(body.purpose, 200);
  const days = DAYS.includes(Number(body.days)) ? Number(body.days) : 7;
  return { link: {
    amount, phone, name: clean(body.name, 100), order,
    purpose: what ? (order && !what.toUpperCase().includes(order) ? `${what} (order ${order})` : what) : order ? `Order ${order}` : 'Payment to Ink and Chai',
    until: endsAt(days, now),
  } };
}

/** Opens the link's nth Cashfree order; gives the session its payment page needs. */
async function openOrder(l, n) {
  const orderId = `${l.id}_${n}`;
  try {
    return (await cf.createOrder({
      orderId, amountPaise: l.amount, name: l.name, phone: l.phone, note: l.purpose,
      returnUrl: `${linkUrl(l.id)}?back=1`, notifyUrl: WEBHOOK,
    })).sessionId;
  } catch (e) {
    // Two presses at the same moment ask for the same order: the second gets the first one's page.
    const sid = await cf.orderSession(orderId).catch(() => '');
    if (!sid) throw e;
    return sid;
  }
}

async function create(body, by, deps = {}) {
  const now = deps.now || Date.now();
  const p = parse(body || {}, now);
  if (p.error) return p;
  const abc = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const id = `PL-${Array.from({ length: 8 }, () => abc[crypto.randomInt(abc.length)]).join('')}`;
  const link = { id, state: 'open', at: now, by, ...p.link, n: 1, sat: now, live: true };
  link.sid = await openOrder(link, 1);               // refused: nothing is saved
  await list.update((all) => [link, ...all].slice(0, KEEP));
  return { link };
}

// ── Asking Cashfree ─────────────────────────────────────────────────────────
function ownerEmail(l, twice) {
  const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const row = (k, v) => (v ? `<tr><td style="padding:5px 16px 5px 0;color:#6b6257;vertical-align:top">${k}</td><td style="padding:5px 0"><strong>${esc(v)}</strong></td></tr>` : '');
  return {
    subject: twice ? `Paid twice: ${rupees(l.amount)} by payment link ${l.id}` : `${rupees(l.amount)} received by payment link${l.name ? ` from ${l.name}` : ''}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;color:#2b2118;font-size:15px;line-height:1.5">
<p>${twice ? `This link was paid a second time (Cashfree order ${esc(twice)}). Please refund one of the two payments in the Cashfree dashboard.` : 'A payment link was paid.'}</p>
<table style="border-collapse:collapse;font-size:15px">${row('Amount', rupees(l.amount))}${row('Customer', [l.name, l.phone].filter(Boolean).join(', '))}${row('For', l.purpose)}${row('Link made by', l.by === 'owner' ? 'you' : l.by)}${row('Cashfree payment', l.payment)}${row('Bank reference', l.utr)}</table>
<p style="color:#6b6257">${l.order ? 'The order itself was not changed. ' : ''}All links: inkandchai.in/admin/#paylinks</p></div>`,
  };
}

/** Saves a payment. The owner gets one email for it, however often we hear of it. */
async function settle(id, cfOrder, leg, deps) {
  let news;
  const l = await patch(id, (x) => {
    news = null;
    if (x.state !== 'paid') {
      news = { twice: '' };
      return { ...x, state: 'paid', paid_as: cfOrder, payment: String(leg.transactionId || '').replace(/^cf_/, ''), utr: (leg.rail && leg.rail.utr) || '', ended: leg.at || deps.now || Date.now(), live: false, sid: '' };
    }
    if (x.paid_as === cfOrder || (x.also || []).includes(cfOrder)) return x;
    news = { twice: cfOrder };
    return { ...x, also: [...(x.also || []), cfOrder] };
  });
  const to = process.env.STORE_OWNER_EMAIL;
  if (l && news && to) {
    try { await (deps.sendEmail || require('./email').sendEmail)({ to, ...ownerEmail(l, news.twice) }); }
    catch (e) { console.error('[payment-links] owner email:', id, e.message); }
  }
  return l;
}

/**
 * Where one Cashfree order of a link stands; saves what changed.
 * @returns {{ link, where: 'paid'|'pending'|'open'|'dead' } | null} null = not one of our links.
 * Throws when Cashfree gives no clear answer.
 */
async function check(cfOrder, deps = {}, known = null) {
  const id = linkOf(cfOrder);
  const l = known || (id && await find(id));
  if (!l) return null;
  if (l.paid_as === cfOrder) return { link: l, where: 'paid' };
  const r = await cf.getOrderStatus(cfOrder);
  const none = !r.ok && (r.status === 404 || /does not exist/i.test(r.data.message));      // the press failed before Cashfree had it
  if (!r.ok && !none) throw new Error(r.data.message || `HTTP ${r.status}`);
  const d = none ? { state: 'FAILED' } : r.data;
  if (d.state === 'COMPLETED') return { link: await settle(l.id, cfOrder, d.paymentDetails[0] || {}, deps) || l, where: 'paid' };
  if (d.state !== 'FAILED') return { link: l, where: d.detail === 'NOT_PAID' ? 'open' : 'pending' };
  const over = (x) => (x.live && lastOrder(x) === cfOrder ? { ...x, live: false, sid: '' } : x);
  return { link: l.live ? await patch(l.id, over) || over(l) : l, where: 'dead' };
}

/** A genuine Cashfree event, in PhonePe's shape (cf.toPhonePeEvent). null = not about a link. */
async function onEvent(payload, deps = {}) {
  if (!payload.originalMerchantOrderId) {
    const r = await check(payload.merchantOrderId, deps);
    return r && { link: r.link.id, where: r.where };
  }
  // Refunds of a link are made by the owner in the Cashfree dashboard.
  const id = linkOf(payload.originalMerchantOrderId);
  if (!id || !(await find(id))) return null;
  const ref = payload.refundId || payload.merchantRefundId;
  if (payload.state === 'COMPLETED') await patch(id, (l) => ({ ...l, refunds: { ...l.refunds, [ref]: payload.amount } }));
  return { link: id, refund: payload.state };
}

// ── The customer's page ─────────────────────────────────────────────────────
/** @returns {{ link, where: 'open'|'pending'|'paid'|'cancelled'|'expired' } | null} */
async function look(id, deps = {}) {
  const now = deps.now || Date.now();
  let link = await find(id);
  if (!link) return null;
  if (link.live && (link.sid || now - link.sat > MAKING_MS)) {
    const r = await check(lastOrder(link), deps, link);
    if (r.where === 'pending') return r;
    link = r.link;
  }
  return { link, where: link.state === 'open' && now > link.until ? 'expired' : link.state };
}

/** Pay was pressed. Adds { session } when there is a page to open. */
async function press(id, deps = {}) {
  const now = deps.now || Date.now();
  const seen = await look(id, deps);
  if (!seen || seen.where !== 'open') return seen;
  const l = seen.link;
  const fresh = l.live && now - l.sat < REUSE_MS;
  const pressed = l.pressed || now;
  if (fresh && l.sid) {
    if (!l.pressed) await patch(id, (x) => ({ ...x, pressed }));
    return { ...seen, session: l.sid };
  }
  let n = l.n;
  if (!fresh) {
    if (l.live) await cf.closeOrder(lastOrder(l));
    n += 1;
    // Saved first, so that no payment can arrive on an order we do not know.
    await patch(id, (x) => (x.n < n ? { ...x, n, sat: now, sid: '', live: true, pressed } : x));
  }
  const sid = await openOrder(l, n);
  await patch(id, (x) => (x.n === n && x.live ? { ...x, sid, pressed } : x));
  return { ...seen, session: sid };
}

// ── The admin page ──────────────────────────────────────────────────────────
const view = (l, now = Date.now()) => ({
  id: l.id, url: linkUrl(l.id), state: l.state === 'open' && now > l.until ? 'expired' : l.state,
  at: l.at, by: l.by, amount: l.amount, phone: l.phone, name: l.name, order: l.order, purpose: l.purpose, until: l.until,
  pressed: l.pressed || 0, ended: l.ended || 0, cancelled_by: l.cancelled_by || '', payment: l.payment || '', utr: l.utr || '',
  refunded: Object.values(l.refunds || {}).reduce((s, n) => s + n, 0), twice: !!(l.also && l.also.length),
});

/** Every link, newest first, after asking about those that may have been paid. */
async function readAll(deps = {}) {
  const now = deps.now || Date.now();
  const all = await list.readList();
  const ask = all.filter((l) => l.live && (l.sid || now - l.sat > MAKING_MS)).slice(0, ASK);
  if (!ask.length) return all;
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let l = ask.shift(); l; l = ask.shift()) {
      try { await check(lastOrder(l), deps, l); } catch (e) { console.warn('[payment-links] could not check', l.id, e.message); }
    }
  }));
  return list.readList();
}

/** Stops an unpaid link, also for a customer who has the payment page open. */
async function cancel(id, by, deps = {}) {
  const seen = await look(id, deps);
  if (!seen) return { error: 'This link is not in the list.' };
  if (seen.where === 'pending') return { error: 'The customer is paying right now. Please look again in a few minutes.' };
  if (seen.link.state !== 'open') return { link: seen.link };
  if (seen.link.live) await cf.closeOrder(lastOrder(seen.link));
  return { link: await patch(id, (x) => (x.state === 'open' ? { ...x, state: 'cancelled', live: false, sid: '', ended: deps.now || Date.now(), cancelled_by: by } : x)) };
}

/** Takes a cancelled or expired link off the list. Never one that was, or may still be, paid. */
async function remove(id, deps = {}) {
  const seen = await look(id, deps);
  if (!seen) return { removed: id };
  const may = (l) => !l.live && !l.paid_as && (l.state === 'cancelled' || (deps.now || Date.now()) > l.until);
  if (!may(seen.link)) return { error: seen.link.paid_as ? 'A paid link stays in the list.' : 'Cancel this link first.' };
  await list.update((all) => all.filter((l) => l.id !== id || !may(l)));
  return { removed: id };
}

module.exports = { DAYS, isLink, parse, create, check, onEvent, look, press, view, readAll, cancel, remove, rupees, dateIST, endsAt, ownerEmail };

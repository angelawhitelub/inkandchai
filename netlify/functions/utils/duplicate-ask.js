/**
 * Duplicate orders: ask the customer on WhatsApp which one they want.
 *
 * Owner, 3 Dec 2026: "auto message customers to either cancel any one order if
 * they have ordered a duplicate order". utils/duplicate-orders already holds the
 * repeat (same phone, same books, within 72 h) so only one parcel ships; until
 * now the hold waited for someone in admin. This asks the customer instead:
 *
 *   "You placed 2 orders for the same books.
 *    Order 1: IC-…-JUM7N, ₹569 cash on delivery, 2 Dec 7:45 PM
 *    Order 2: IC-…-VPSB8, ₹569 cash on delivery, 2 Dec 7:51 PM"
 *      [Keep order 1 only] [Keep order 2 only] [I want both orders]
 *
 * The answer is acted on in code (the AI never decides it):
 *   keep N / cancel N  -> every OTHER order (or order N) is cancelled, but only
 *                         if it is cash on delivery, not shipped and not booked
 *                         on the XpressBees panel: update-order-status
 *                         'cancelled', reason customer_request, which also
 *                         cancels NimbusPost and clears XB Pending. Cancelling
 *                         one releases the other's hold by itself.
 *   paid online / part paid / Pay Later / shipped
 *                      -> nothing is cancelled; the chat goes to the Bot Inbox
 *                         agent queue (owner, 3 Dec: "COD only; prepaid to
 *                         team"), since a refund is a person's decision.
 *   both               -> "Not a duplicate" for every held order of the group
 *                         (KV dup-allowed), so both ship.
 *
 * Sending: WHATSAPP_DUPLICATE_ORDER_TEMPLATE (an approved UTILITY template,
 * {{1}} first name, {{2}} books, {{3}} the orders on one line, quick replies
 * worded exactly as KEEP_BUTTON(1), KEEP_BUTTON(2), BOTH_BUTTON). Without it,
 * only customers who messaged us in the last 23 h are asked (free text with
 * reply buttons is delivered only inside WhatsApp's 24 h window; outside it
 * Meta accepts and then silently drops it).
 *
 * State: one KV key per phone in the "dup-ask" store
 *   { phone, orders: [ids oldest first], asked_at, via, state: asked|closed,
 *     answer, answered_at, result }
 * A group is asked once; a new order joining it later is asked again.
 */
'use strict';

const STORE = 'dup-ask';
const SETTLE_MS = 15 * 60e3;      // the newest order is at least this old: they may still be ordering
const OPEN_MS = 72 * 3600e3;      // an answer later than this is about something else
const WINDOW_MS = 23 * 3600e3;    // WhatsApp's 24 h service window, with a margin
const MAX_PER_RUN = 40;

const KEEP_BUTTON = (n) => `Keep order ${n} only`;
const BOTH_BUTTON = 'I want both orders';
const OWN_BUTTONS = new Set([KEEP_BUTTON(1), KEEP_BUTTON(2), KEEP_BUTTON(3), BOTH_BUTTON].map((b) => b.toLowerCase()));

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const idOf = (o) => String((o && (o.razorpay_order_id || o.id)) || '');
const upper = (s) => String(s || '').toUpperCase();

function askTemplate() {
  return String(process.env.WHATSAPP_DUPLICATE_ORDER_TEMPLATE || '').trim();
}

function kvStore(deps = {}) {
  if (deps.store) return deps.store;
  return require('@netlify/blobs').getStore(STORE);
}

async function getEntry(phone, deps = {}) {
  const k = last10(phone);
  if (k.length !== 10) return null;
  try { return (await kvStore(deps).get(k, { type: 'json' })) || null; } catch { return null; }
}

async function putEntry(entry, deps = {}) {
  await kvStore(deps).setJSON(last10(entry.phone), entry, { ttl: 30 * 86400 });
}

function isOwnButton(label) {
  return OWN_BUTTONS.has(String(label || '').trim().toLowerCase());
}

// ── Describing the orders ────────────────────────────────────────────────────
const SHIPPED = /^(shipped|out_for_delivery|delivered|in_transit)/;
const DEAD = /^(cancel|refund|rto|return|pending_|created|abandon|expire)|fail|undeliver/;
const COD_OPEN = ['cod_pending', 'cod_awaiting_confirmation'];

function isShipped(o) {
  return !!String(o.tracking_id || '').trim() || SHIPPED.test(String(o.status || '').toLowerCase());
}
function isDead(o) { return DEAD.test(String(o.status || '').toLowerCase()); }

function isPayLater(o) {
  try { return require('./pay-later-kind').isPayLater(o); } catch { return false; }
}

/** Cash on delivery with nothing paid: the only kind cancelled without a person. */
function isPlainCod(o) {
  return COD_OPEN.includes(String(o.status || '').toLowerCase())
    && !String(o.razorpay_payment_id || '').trim()
    && !isPayLater(o);
}

function payLabel(o) {
  const s = String(o.status || '').toLowerCase();
  if (s === 'partial_cod_pending') return 'part paid, rest on delivery';
  if (isPlainCod(o)) return 'cash on delivery';
  if (isPayLater(o)) return 'Pay Later';
  return 'paid online';
}

function whenIST(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s?(am|pm)$/i, (m) => m.toUpperCase());
}

/** "Sector 5, Noida 201301": the end of the address, enough to tell two apart. */
function shortAddress(o) {
  const a = String(o.customer_address || '').replace(/\s+/g, ' ').trim();
  const pin = (a.match(/\b[1-9]\d{5}\b/g) || []).pop() || '';
  const parts = a.replace(/\b[1-9]\d{5}\b/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  const head = parts.slice(0, 2).join(', ').slice(0, 45);
  return [head, pin].filter(Boolean).join(' ');
}

function booksOf(o) {
  const items = Array.isArray(o.cart_items) ? o.cart_items : [];
  const titles = [...new Set(items.filter((i) => i && (i.title || i.name)).map((i) => String(i.title || i.name).trim()))];
  if (!titles.length) return 'the same books';
  const shown = titles.slice(0, 2).join(', ');
  return (titles.length > 2 ? `${shown} and ${titles.length - 2} more` : shown).slice(0, 120);
}

function orderLine(o, n, { withAddress = false } = {}) {
  const rs = `₹${Math.round((Number(o.amount_paise) || 0) / 100).toLocaleString('en-IN')}`;
  const bits = [idOf(o), `${rs} ${payLabel(o)}`, whenIST(o.created_at)];
  if (withAddress) bits.push(`to ${shortAddress(o)}`);
  if (isShipped(o)) bits.push('already shipped');
  return `Order ${n}: ${bits.filter(Boolean).join(', ')}`;
}

function addressesDiffer(orders) {
  const { sameAddress } = require('./duplicate-orders');
  return orders.some((o) => !sameAddress(o.customer_address, orders[0].customer_address));
}

function askParams(orders) {
  const first = String(orders[0].customer_name || '').trim().split(/\s+/)[0] || 'there';
  const withAddress = addressesDiffer(orders);
  return [first, booksOf(orders[0]), orders.map((o, i) => orderLine(o, i + 1, { withAddress })).join('. ')];
}

function buttonsFor(orders) {
  return [...orders.slice(0, 2).map((_, i) => KEEP_BUTTON(i + 1)), BOTH_BUTTON];
}

/** The same question as free text (inside the 24 h window), one order per line. */
function askText(orders) {
  const [first, books] = askParams(orders);
  const withAddress = addressesDiffer(orders);
  return `Hi ${first}, you placed ${orders.length} orders for the same books (${books}):\n\n`
    + orders.map((o, i) => orderLine(o, i + 1, { withAddress })).join('\n')
    + '\n\nDid you mean to order twice? Please tell us which order to keep, so we send you only what you want. '
    + 'Until you reply, the repeat order is on hold.';
}

// ── Finding the groups ───────────────────────────────────────────────────────
/**
 * holds: Map ORDER_ID -> { of } from duplicateHolds. rows: the order rows of
 * every id involved. Returns [[orders oldest first], ...], one per customer
 * and set of books, joined through the hold links.
 */
function buildGroups(holds, rows) {
  const byId = new Map(rows.map((o) => [upper(idOf(o)), o]));
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  for (const [id, d] of holds) {
    const a = upper(id); const b = upper(d && d.of);
    if (!byId.has(a) || !byId.has(b)) continue;
    add(a); add(b);
    parent.set(find(a), find(b));
  }
  const groups = new Map();
  for (const x of parent.keys()) {
    const r = find(x);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(byId.get(x));
  }
  return [...groups.values()]
    .map((g) => g.filter((o) => !isDead(o)).sort((p, q) => Date.parse(p.created_at) - Date.parse(q.created_at)))
    .filter((g) => g.length >= 2 && last10(g[0].customer_phone).length === 10);
}

async function lastInboundAt(db, phone) {
  const t = last10(phone);
  const { data, error } = await db.from('bot_messages').select('created_at')
    .in('customer_phone', [`91${t}`, t, `+91${t}`]).eq('role', 'user')
    .order('created_at', { ascending: false }).limit(1);
  if (error || !data || !data[0]) return 0;
  return Date.parse(data[0].created_at) || 0;
}

/**
 * deps { db, holds(), send({to, template, params}), sendButtons(to, text, titles),
 *        isOptedOut(db, phone), logMessage(phone, text), store, now() }
 */
async function sendAsks(deps, opts = {}) {
  const { db } = deps;
  const now = deps.now ? deps.now() : Date.now();
  const template = opts.template != null ? opts.template : askTemplate();
  const dryRun = !!opts.dryRun;
  const summary = { dry_run: dryRun, template: template || null, sent: [], would_send: [], skipped: [], failed: [] };

  const holds = await deps.holds();
  if (!holds.size) return summary;
  const ids = [...new Set([...holds].flatMap(([id, d]) => [upper(id), upper(d.of)]))];
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db.from('orders').select('*').in('razorpay_order_id', ids.slice(i, i + 100));
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
  }

  for (const orders of buildGroups(holds, rows)) {
    const gid = orders.map(idOf);
    const phone = orders[0].customer_phone;
    const skip = (reason) => summary.skipped.push({ orders: gid, reason });
    if (orders.every(isShipped)) { skip('all shipped'); continue; }
    const newest = Math.max(...orders.map((o) => Date.parse(o.created_at) || 0));
    if (now - newest < SETTLE_MS) { skip('newest order under 15 min old; next run'); continue; }

    const prev = await getEntry(phone, deps);
    if (prev && gid.every((id) => (prev.orders || []).map(upper).includes(upper(id)))) { skip(`already asked ${prev.asked_at} (${prev.state}${prev.answer ? `: ${prev.answer}` : ''})`); continue; }
    if (deps.isOptedOut && await deps.isOptedOut(db, phone)) { skip('customer opted out of WhatsApp'); continue; }

    let via = template ? 'template' : '';
    if (!via) {
      const last = await lastInboundAt(db, phone);
      if (now - last < WINDOW_MS) via = 'text';
      else { skip('no template set and no message from them in 24 h'); continue; }
    }
    const params = askParams(orders);
    if (dryRun) { summary.would_send.push({ orders: gid, via, params }); continue; }
    if (summary.sent.length + summary.failed.length >= MAX_PER_RUN) { skip('per-run cap; next run'); continue; }

    const entry = { phone: last10(phone), orders: gid, asked_at: new Date(now).toISOString(), via, state: 'asked' };
    await putEntry(entry, deps);
    const res = via === 'template'
      ? await deps.send({ to: phone, template, params })
      : await deps.sendButtons(phone, askText(orders), buttonsFor(orders));
    if (res && res.ok) {
      summary.sent.push({ orders: gid, via });
      if (deps.logMessage) await deps.logMessage(phone, askText(orders)).catch(() => {});
    } else {
      summary.failed.push({ orders: gid, error: String((res && (res.data?.error?.message || res.error || res.status)) || 'send failed').slice(0, 160) });
      // Not delivered: forget it, so the next run tries again.
      if (prev) await putEntry(prev, deps).catch(() => {});
      else await kvStore(deps).delete(last10(phone)).catch(() => {});
    }
  }
  return summary;
}

// ── Reading the answer ───────────────────────────────────────────────────────
const NUM_WORDS = { one: 1, first: 1, '1st': 1, pehla: 1, pehli: 1, two: 2, second: 2, '2nd': 2, dusra: 2, doosra: 2, dusri: 2, three: 3, third: 3, '3rd': 3, teesra: 3 };

/** Which order a phrase names: "order 2", "2", "second", or its code (whole id or last 5). */
function orderNamed(text, orders) {
  const t = String(text || '').toUpperCase();
  for (let i = 0; i < orders.length; i += 1) {
    const id = upper(idOf(orders[i]));
    if (t.includes(id) || new RegExp(`\\b${id.slice(-5)}\\b`).test(t)) return i + 1;
  }
  // "one"/"two" only after "order": "cancel the extra one" names no order.
  const m = String(text || '').toLowerCase().match(/\b(?:order\s*(?:no\.?|number|#)?\s*)?([1-9])\b|\border\s+(one|two|three)\b|\b(first|1st|pehla|pehli|second|2nd|dusra|doosra|dusri|third|3rd|teesra)\b/);
  if (!m) return 0;
  const n = m[1] ? Number(m[1]) : NUM_WORDS[m[2] || m[3]];
  return n >= 1 && n <= orders.length ? n : 0;
}

/**
 * { both } | { keep: n } | { cancel: n } | { cancelRepeat } | null
 * cancelRepeat = "cancel the extra one" without saying which.
 */
function choiceOf(text, orders) {
  const t = String(text || '').trim().toLowerCase();
  if (!t || t.length > 120) return null;
  const saysCancel = /\bcancel\b|\bdon'?t (want|need)\b|\bnot (needed|required)\b|\bremove\b|\bdelete\b|\bnahi chahiye\b|\bnhi chahiye\b/.test(t);
  const saysBoth = /\bboth\b|\bdono\b|\bdonon\b|\bsend (them )?all\b|\ball (the )?(orders|of them)\b|\bi want (all|both)\b|\bnot (a )?duplicate\b|\bon purpose\b/.test(t);
  // "Cancel both" is not an answer we act on: a person reads it.
  if (saysBoth) return saysCancel ? null : { both: true };
  // "Cancel one order" says how many, not which.
  if (saysCancel && /\b(1|one|ek) (order|of (them|these)|parcel)\b|\bone of\b/.test(t)) return { cancelRepeat: true };
  const n = orderNamed(t, orders);
  const saysKeep = /\bkeep\b|\bonly\b|\bwant\b|\bchahiye\b|\brakh/.test(t);
  if (n && saysCancel && !/\bkeep\b/.test(t)) return { cancel: n };
  if (n && (saysKeep || /^\s*(order\s*)?[1-9]\s*$/.test(t) || t.length <= 12)) return { keep: n };
  // A bare yes/no is not read: "Did you mean to order twice?" makes both ambiguous.
  if (saysCancel || /\b(by )?mistake\b|\bgalti\b|\bduplicate\b|\bextra\b|\bonly one\b|\bone is enough\b|\bek hi\b|\bjust one\b/.test(t)) return { cancelRepeat: true };
  return null;
}

/** The orders the customer is asked about, re-read now (statuses move on). */
async function freshOrders(db, entry) {
  const { data, error } = await db.from('orders').select('*').in('razorpay_order_id', entry.orders);
  if (error) throw new Error(error.message);
  const byId = new Map((data || []).map((o) => [upper(idOf(o)), o]));
  return entry.orders.map((id) => byId.get(upper(id))).filter(Boolean);
}

/** The ask this customer has not answered yet, or null. */
async function findOpen(phone, deps = {}) {
  const e = await getEntry(phone, deps);
  const now = deps.now ? deps.now() : Date.now();
  if (!e || e.state !== 'asked' || now - Date.parse(e.asked_at) > OPEN_MS) return null;
  return e;
}

/**
 * Acts on the answer. deps { db, store, cancelCod(order, note), allow(id),
 * xbBooked(order) -> bool|null, queue(reason), now() }
 * Returns { handled, reply, buttons? }.
 */
async function handleReply(deps, text, entry) {
  const { db } = deps;
  const orders = await freshOrders(db, entry);
  if (orders.length < 2) {
    await putEntry({ ...entry, state: 'closed', answer: 'gone', answered_at: new Date().toISOString() }, deps);
    return { handled: false };
  }
  const choice = choiceOf(text, orders);
  if (!choice) return { handled: false };
  const sameAddr = !addressesDiffer(orders);
  const close = async (answer, result) => putEntry({ ...entry, state: 'closed', answer, result, answered_at: new Date().toISOString() }, deps);

  if (choice.cancelRepeat && !sameAddr) {
    // Different addresses: "cancel the extra one" does not say which address is right.
    return {
      handled: true,
      reply: `Sure. These orders go to different addresses, so please tell us which one to keep:\n\n${orders.map((o, i) => orderLine(o, i + 1, { withAddress: true })).join('\n')}`,
      buttons: buttonsFor(orders),
    };
  }

  if (choice.both) {
    for (const o of orders) if (!isShipped(o)) await deps.allow(idOf(o));
    await close('both', 'released');
    return { handled: true, reply: `Done 👍 We'll send all ${orders.length} orders (${orders.map(idOf).join(', ')}) as you asked.` };
  }

  // Which orders go.
  let keepN = choice.keep || (choice.cancelRepeat ? 1 : 0);
  let cancel = choice.cancel ? [orders[choice.cancel - 1]] : orders.filter((_, i) => i !== keepN - 1);
  const kept = orders.filter((o) => !cancel.includes(o));
  const done = []; const toTeam = []; const shipped = [];
  for (const o of cancel) {
    if (isDead(o)) { done.push(o); continue; }
    if (isShipped(o)) { shipped.push(o); continue; }
    if (!isPlainCod(o)) { toTeam.push(o); continue; }
    if (o.xpressbees_feed_at) {
      const booked = await deps.xbBooked(o).catch(() => null);
      if (booked !== false) { shipped.push(o); continue; }
    }
    const note = `Duplicate order: customer kept ${kept.map(idOf).join(', ') || 'the other order'} on WhatsApp`;
    const ok = await deps.cancelCod(o, note).catch((e) => { console.error('[duplicate-ask] cancel', idOf(o), e.message); return false; });
    (ok ? done : toTeam).push(o);
  }

  const lines = [];
  if (done.length) lines.push(`Done ✅ We've cancelled ${done.map(idOf).join(', ')}. Nothing to pay for ${done.length > 1 ? 'those' : 'it'}.`);
  if (kept.length) lines.push(`${kept.map(idOf).join(', ')} stays and will ship as usual.`);
  if (shipped.length) lines.push(`${shipped.map(idOf).join(', ')} has already been handed to the courier, so it can't be cancelled from here.`);
  if (toTeam.length) lines.push(`${toTeam.map(idOf).join(', ')} was paid online, so our team will cancel it and arrange your refund.`);
  const needTeam = toTeam.length || shipped.length;
  if (needTeam) {
    lines.push('The next available agent will take up your issue and talk to you here. 🙏');
    await deps.queue(`Duplicate order: customer keeps ${kept.map(idOf).join(', ') || '?'}; please cancel ${[...toTeam, ...shipped].map((o) => `${idOf(o)} (${isShipped(o) ? 'shipped/booked' : payLabel(o)})`).join(', ')}`).catch(() => {});
  }
  await close(choice.keep ? `keep ${choice.keep}` : choice.cancel ? `cancel ${choice.cancel}` : 'cancel repeat',
    { cancelled: done.map(idOf), team: toTeam.map(idOf), shipped: shipped.map(idOf) });
  return { handled: true, reply: lines.join('\n\n'), escalated: !!needTeam };
}

/** For the AI, when the customer says something else while the question is open. */
function contextFor(entry) {
  if (!entry) return '';
  return `DUPLICATE ORDER QUESTION OPEN — we asked this customer which of these same-book orders to keep: ${entry.orders.map((id, i) => `order ${i + 1} = ${id}`).join(', ')}. `
    + `Their answer is handled automatically when they reply with "${KEEP_BUTTON(1)}", "${KEEP_BUTTON(2)}" or "${BOTH_BUTTON}". `
    + 'Answer what they asked, then remind them to choose. Never say an order is cancelled or refunded yourself.';
}

module.exports = {
  STORE, KEEP_BUTTON, BOTH_BUTTON, SETTLE_MS, OPEN_MS,
  askTemplate, isOwnButton, isPlainCod, payLabel, orderLine, askParams, askText, buttonsFor,
  buildGroups, sendAsks, choiceOf, orderNamed, findOpen, handleReply, contextFor, getEntry,
};

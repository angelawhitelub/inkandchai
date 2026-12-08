/**
 * Thin delivery address: ask the customer for the full one, cancel if they
 * never give it.
 *
 * Owner, 9 Dec 2026 (an order to "New Delhi 110062, Delhi, South Delhi, Delhi,
 * 110062"): "such type of orders should be auto confirmed from the customer
 * and auto cancelled if they dont respond in a specific time frame by
 * providing complete address."
 *
 *   1. An open, unbooked order whose address is thin (utils/address-thin) is
 *      asked once, by WhatsApp and email, for the full address -- with the
 *      deadline and the track link where they can correct it themselves.
 *      While asked, no courier path books it (utils/booking-guard).
 *   2. Their WhatsApp reply, if it is a usable address, is saved onto the
 *      order (whatsapp-bot -> handleReply); a fix on the track page or by
 *      admin "Edit details" counts the same. The order then books as normal.
 *   3. Still thin at the deadline (ADDRESS_ASK_HOURS, default 24, and only
 *      09:00-21:00 IST): plain cash on delivery is cancelled, reason
 *      incomplete_address (which sends the address-cancellation email and
 *      WhatsApp). Anything with money paid, Pay Later, or a customer who did
 *      answer with another thin address goes to the Bot Inbox agent queue --
 *      a refund is a person's decision. Never cancelled if no message reached
 *      them.
 *
 * Switch: ADDRESS_ASK=on (Worker secret). Off: nothing is sent, nothing is
 * held, nothing is cancelled.
 *
 * WhatsApp: WHATSAPP_ADDRESS_INCOMPLETE_TEMPLATE (approved UTILITY template,
 * {{1}} first name, {{2}} order id, {{3}} the address as typed, {{4}} track
 * link). Without it WhatsApp reaches only customers who messaged us in the
 * last 23 h; the email always goes.
 *
 * State: KV store "addr-ask", key = order id:
 *   { order, phone, asked_at, deadline, via: {whatsapp, email}, state:
 *     asked|fixed|cancelled|team|unreachable, address_before, address_after,
 *     closed_at, note }
 * and "p:<last 10 digits of phone>" -> order id, for the bot.
 */
'use strict';

const { thinAddress } = require('./address-thin');

const STORE = 'addr-ask';
const SETTLE_MS = 20 * 60e3;          // let the order confirmation go first
const LOOKBACK_MS = 4 * 86400e3;      // only orders placed in the last 4 days are asked
const WINDOW_MS = 23 * 3600e3;        // WhatsApp's 24 h service window, with a margin
const MAX_PER_RUN = 30;
const OPEN_STATUSES = ['cod_pending', 'cod_awaiting_confirmation', 'paid', 'confirmed', 'processing', 'partial_cod_pending'];
const COD_OPEN = ['cod_pending', 'cod_awaiting_confirmation'];

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const idOf = (o) => String((o && (o.razorpay_order_id || o.id)) || '');
const upper = (s) => String(s || '').toUpperCase();

function enabled(raw = process.env.ADDRESS_ASK) {
  return ['on', '1', 'true', 'yes'].includes(String(raw || '').trim().toLowerCase());
}
function askHours(raw = process.env.ADDRESS_ASK_HOURS) {
  const h = Number(raw);
  return Number.isFinite(h) && h >= 2 && h <= 168 ? h : 24;
}
function askTemplate() { return String(process.env.WHATSAPP_ADDRESS_INCOMPLETE_TEMPLATE || '').trim(); }
function daytimeIST(now = Date.now()) {
  const h = new Date(now + 330 * 60000).getUTCHours();
  return h >= 9 && h < 21;
}

function kvStore(deps = {}) {
  if (deps.store) return deps.store;
  return require('@netlify/blobs').getStore(STORE);
}
async function getEntry(orderId, deps = {}) {
  if (!orderId) return null;
  try { return (await kvStore(deps).get(upper(orderId), { type: 'json' })) || null; } catch { return null; }
}
async function putEntry(entry, deps = {}) {
  const store = kvStore(deps);
  await store.setJSON(upper(entry.order), entry, { ttl: 30 * 86400 });
  if (entry.phone && entry.state === 'asked') await store.set(`p:${entry.phone}`, upper(entry.order), { ttl: 14 * 86400 });
}

function isPayLater(o) {
  try { return require('./pay-later-kind').isPayLater(o); } catch { return false; }
}
/** Cash on delivery with nothing paid: the only kind cancelled without a person. */
function isPlainCod(o) {
  return COD_OPEN.includes(String(o.status || '').toLowerCase())
    && !String(o.razorpay_payment_id || '').trim() && !isPayLater(o);
}
function isReplacement(o) {
  return /^IC-R-/i.test(idOf(o)) || String(o.source || '').toLowerCase() === 'replacement';
}
function isOpenUnbooked(o) {
  return OPEN_STATUSES.includes(String(o.status || '').toLowerCase())
    && !String(o.tracking_id || '').trim() && !o.shipped_at;
}

/** Should this order be asked now? Returns null or the reason it is skipped. */
function askable(o, now) {
  if (!isOpenUnbooked(o)) return 'not open or already booked';
  if (isReplacement(o)) return 'replacement order';
  const created = Date.parse(o.created_at) || 0;
  if (now - created < SETTLE_MS) return 'placed under 20 min ago; next run';
  if (now - created > LOOKBACK_MS) return 'placed over 4 days ago';
  if (!thinAddress(o.customer_address).thin) return 'address is complete';
  return null;
}

const firstName = (o) => String(o.customer_name || '').trim().split(/\s+/)[0] || 'there';
const trackLink = (o) => `https://inkandchai.in/track/?id=${encodeURIComponent(idOf(o))}`;
function deadlineText(iso) {
  return new Date(Date.parse(iso)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s?(am|pm)$/i, (m) => m.toUpperCase());
}
function addressShown(o) { return String(o.customer_address || '').replace(/\s+/g, ' ').trim().slice(0, 200) || '(no address)'; }

function askParams(o) { return [firstName(o), idOf(o), addressShown(o), trackLink(o)]; }

function askText(o, deadline) {
  return `Hi ${firstName(o)}, thank you for your order ${idOf(o)} from Ink & Chai.\n\n`
    + `The delivery address we have is incomplete:\n"${addressShown(o)}"\n\n`
    + 'To ship your books, please reply here with your full address: house/flat number, street, area and a nearby landmark. '
    + `You can also correct it here: ${trackLink(o)}\n\n`
    + `If we don't have the full address by ${deadlineText(deadline)}, the order will be cancelled.`;
}

function askEmail(o, deadline) {
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return {
    subject: `Action needed: your full delivery address for order ${idOf(o)}`,
    html: `<div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;color:#222;max-width:560px;line-height:1.5;">
      <p>Hi ${esc(firstName(o))},</p>
      <p>Thank you for your order <strong>${esc(idOf(o))}</strong> from Ink &amp; Chai. The delivery address we have is incomplete:</p>
      <p style="background:#f6f1e7;padding:10px 12px;border-radius:6px;">${esc(addressShown(o))}</p>
      <p>The courier needs your <strong>house/flat number, street, area and a nearby landmark</strong> to deliver your books.</p>
      <p><a href="${trackLink(o)}" style="display:inline-block;background:#3b2a20;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;">Add your full address</a></p>
      <p>Open the link, enter the phone number or email you ordered with, and choose <em>Update address</em>. You can also reply to our WhatsApp message with the full address.</p>
      <p>If we don't have the full address by <strong>${esc(deadlineText(deadline))}</strong>, the order will be cancelled.</p>
      <p>Thank you,<br>Ink &amp; Chai</p>
    </div>`,
  };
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
 * One run. deps { db, store, now(), sendTemplate({to, template, params}),
 *   sendText(to, text), sendEmail({to, subject, html}), isOptedOut(db, phone),
 *   logMessage(phone, text), cancelCod(order, note) -> bool,
 *   xbBooked(order) -> bool, queue(phone, reason, text) }
 * opts { dryRun, enabled, hours, template }
 */
async function run(deps, opts = {}) {
  const { db } = deps;
  const now = deps.now ? deps.now() : Date.now();
  const dryRun = !!opts.dryRun;
  const on = opts.enabled != null ? opts.enabled : enabled();
  const hours = opts.hours || askHours();
  const template = opts.template != null ? opts.template : askTemplate();
  const day = daytimeIST(now);
  const out = { dry_run: dryRun, enabled: on, hours, template: template || null, daytime: day, asked: [], would_ask: [], fixed: [], cancelled: [], would_cancel: [], team: [], waiting: [], skipped: [], failed: [] };
  if (!on && !dryRun) return { ...out, note: 'ADDRESS_ASK is off' };

  const since = new Date(now - LOOKBACK_MS - 10 * 86400e3).toISOString();
  const { data, error } = await db.from('orders')
    .select('id,razorpay_order_id,status,created_at,customer_name,customer_phone,customer_email,customer_address,tracking_id,shipped_at,razorpay_payment_id,source,cart_items,address_updated_by_customer_at,amount_paise')
    .in('status', OPEN_STATUSES).gte('created_at', since).order('created_at', { ascending: true }).limit(3000);
  if (error) throw new Error(`orders: ${error.message}`);

  for (const o of data || []) {
    const id = idOf(o);
    const entry = await getEntry(id, deps);

    // ── Already asked: fixed, still waiting, or past the deadline ───────────
    if (entry && entry.state === 'asked') {
      if (!thinAddress(o.customer_address).thin) {
        out.fixed.push({ order: id });
        if (!dryRun) await putEntry({ ...entry, state: 'fixed', address_after: addressShown(o), closed_at: new Date(now).toISOString() }, deps);
        continue;
      }
      if (now < Date.parse(entry.deadline)) { out.waiting.push({ order: id, deadline: entry.deadline }); continue; }
      if (!day) { out.waiting.push({ order: id, deadline: entry.deadline, note: 'deadline passed; acts at 09:00 IST' }); continue; }
      if (!isOpenUnbooked(o)) continue;
      const answered = o.address_updated_by_customer_at && Date.parse(o.address_updated_by_customer_at) > Date.parse(entry.asked_at);
      let cod = isPlainCod(o) && !answered;
      if (cod && deps.xbBooked) {
        const booked = await deps.xbBooked(o).catch(() => true);   // unreadable panel: treat as booked
        if (booked) cod = false;
      }
      if (cod) {
        if (dryRun) { out.would_cancel.push({ order: id, asked_at: entry.asked_at }); continue; }
        const ok = await deps.cancelCod(o, `No complete delivery address given within ${hours} h of asking (asked ${entry.asked_at.slice(0, 16)}Z)`);
        if (ok) {
          out.cancelled.push({ order: id });
          await putEntry({ ...entry, state: 'cancelled', closed_at: new Date(now).toISOString() }, deps);
        } else out.failed.push({ order: id, error: 'cancel failed; next run' });
      } else {
        const why = answered ? 'answered with an address that is still incomplete' : isPlainCod(o) ? 'booked on the XpressBees panel' : 'paid or part paid (a refund is your call)';
        out.team.push({ order: id, why });
        if (!dryRun) {
          if (deps.queue) await deps.queue(o.customer_phone, `Address still incomplete after ${hours} h: ${id} (${why})`, addressShown(o)).catch(() => {});
          await putEntry({ ...entry, state: 'team', note: why, closed_at: new Date(now).toISOString() }, deps);
        }
      }
      continue;
    }
    if (entry) continue;   // fixed / cancelled / team / unreachable: asked once only

    // ── Not asked yet ────────────────────────────────────────────────────────
    const skip = askable(o, now);
    if (skip) continue;
    if (!day) { out.skipped.push({ order: id, reason: 'outside 09:00-21:00 IST; next daytime run' }); continue; }
    const optedOut = deps.isOptedOut ? await deps.isOptedOut(db, o.customer_phone).catch(() => false) : false;
    let wa = '';
    if (!optedOut && last10(o.customer_phone).length === 10) {
      if (template) wa = 'template';
      else if (now - await lastInboundAt(db, o.customer_phone) < WINDOW_MS) wa = 'text';
    }
    const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(o.customer_email || '').trim()) ? String(o.customer_email).trim() : '';
    const deadline = new Date(now + hours * 3600e3).toISOString();
    if (dryRun) { out.would_ask.push({ order: id, address: addressShown(o), whatsapp: wa || null, email: !!email, cod: isPlainCod(o) }); continue; }
    if (out.asked.length + out.failed.length >= MAX_PER_RUN) { out.skipped.push({ order: id, reason: 'per-run cap; next run' }); continue; }

    const via = { whatsapp: null, email: false };
    if (wa === 'template') {
      const r = await deps.sendTemplate({ to: o.customer_phone, template, params: askParams(o) }).catch((e) => ({ ok: false, error: e.message }));
      if (r && r.ok) via.whatsapp = 'template';
    } else if (wa === 'text') {
      const r = await deps.sendText(o.customer_phone, askText(o, deadline)).catch((e) => ({ ok: false, error: e.message }));
      if (r && r.ok) via.whatsapp = 'text';
    }
    if (via.whatsapp && deps.logMessage) await deps.logMessage(o.customer_phone, askText(o, deadline)).catch(() => {});
    if (email) {
      const r = await deps.sendEmail({ to: email, ...askEmail(o, deadline) }).catch(() => ({ ok: false }));
      via.email = !!(r && r.ok !== false);
    }
    const reached = !!(via.whatsapp || via.email);
    await putEntry({
      order: id, phone: last10(o.customer_phone), asked_at: new Date(now).toISOString(), deadline, via,
      state: reached ? 'asked' : 'unreachable', address_before: addressShown(o),
    }, deps);
    if (reached) out.asked.push({ order: id, via });
    else out.failed.push({ order: id, error: 'neither WhatsApp nor email reached them; not held, not cancelled' });
  }
  return out;
}

// ── The customer's WhatsApp reply ────────────────────────────────────────────

/** The open ask for this phone, or null. */
async function findOpen(phone, deps = {}) {
  const k = last10(phone);
  if (k.length !== 10) return null;
  let id;
  try { id = await kvStore(deps).get(`p:${k}`); } catch { return null; }
  const e = id ? await getEntry(id, deps) : null;
  return e && e.state === 'asked' ? e : null;
}

/** Their message as a full address, with the city/state/pincode we already have when they left them out. */
function addressFromReply(text, oldAddress) {
  const typed = String(text || '').replace(/\s*\n+\s*/g, ', ').replace(/\s{2,}/g, ' ').replace(/(,\s*){2,}/g, ', ').replace(/^[,\s]+|[,\s]+$/g, '').trim();
  if (!typed) return '';
  if (/\b[1-9]\d{5}\b/.test(typed)) return typed.slice(0, 500);
  const parts = String(oldAddress || '').split(',').map((s) => s.trim()).filter(Boolean);
  const tail = /^\d{6}$/.test(parts[parts.length - 1] || '') ? parts.slice(-3) : [];
  return [typed, ...tail].join(', ').slice(0, 500);
}

const NOT_AN_ADDRESS = /\b(cancel|refund|return|why|who|what|kab|kyu|kyon|kaise|nahi|don'?t|dont|wrong number|stop)\b|\?/i;

/**
 * deps { db, store, now(), updateAddress(order, address) -> bool }
 * Returns { handled, reply }. Not handled: the bot answers as usual, with
 * contextFor(entry) telling the model what we are waiting for.
 */
async function handleReply(deps, text, entry) {
  const raw = String(text || '').trim();
  if (raw.length < 12 || NOT_AN_ADDRESS.test(raw)) return { handled: false };
  const { data: o, error } = await deps.db.from('orders')
    .select('id,razorpay_order_id,status,customer_address,tracking_id,shipped_at,customer_name')
    .eq('razorpay_order_id', entry.order).maybeSingle();
  if (error || !o) return { handled: false };
  if (!isOpenUnbooked(o)) return { handled: false };
  const address = addressFromReply(raw, o.customer_address);
  if (thinAddress(address).thin) {
    return { handled: true, reply: 'Thank you! That still looks incomplete. Please send the full address in one message: house/flat number, street or building, area, and a nearby landmark.' };
  }
  const ok = await deps.updateAddress(o, address);
  if (!ok) return { handled: false };
  const now = deps.now ? deps.now() : Date.now();
  await putEntry({ ...entry, state: 'fixed', address_after: address, closed_at: new Date(now).toISOString(), note: 'customer replied on WhatsApp' }, deps);
  await kvStore(deps).delete(`p:${entry.phone}`).catch(() => {});
  return { handled: true, reply: `Thank you! We've updated the delivery address for order ${idOf(o)} to:\n${address}\n\nYour order will be shipped soon.` };
}

function contextFor(entry) {
  if (!entry) return '';
  return `WAITING FOR ADDRESS: we asked this customer for their full delivery address for order ${entry.order} (the one on the order has no house/street). `
    + 'If they send an address, ask for it in one message with house/flat number, street, area and landmark. Do not promise to cancel or refund.';
}

/** For booking-guard: is this order held for its address? */
function holdReason(order, now = Date.now()) {
  if (!enabled() || !order || isReplacement(order)) return null;
  // Orders older than the ask window were never asked: booked as before.
  const created = Date.parse(order.created_at) || 0;
  if (created && now - created > LOOKBACK_MS + (askHours() + 24) * 3600e3) return null;
  if (!thinAddress(order.customer_address).thin) return null;
  return 'the delivery address has no house/street; the customer has been (or will be) asked for it -- fix it with Edit details, or wait for their reply';
}

module.exports = {
  STORE, enabled, askHours, daytimeIST, askable, askParams, askText, askEmail, run, findOpen, handleReply,
  addressFromReply, contextFor, holdReason, isPlainCod, getEntry, putEntry,
};

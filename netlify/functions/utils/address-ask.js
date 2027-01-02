/**
 * Missing, too short or fake-looking delivery address on a COD order: ask the
 * customer for the full one, hold the order, cancel it if the address does
 * not come within 24 hours.
 *
 * Owner, 9 Dec 2026 (an order to "New Delhi 110062, Delhi, South Delhi, Delhi,
 * 110062"): "it should be only be implemented for cod orders. customer shall
 * respond before order gets shipped. order shall be on hold if customer does
 * not respond. it should not be shipped. cancel it as soon 24 hours reaches.
 * also implement address checking via the existing delivered orders addresses
 * to create a smarter program to catch potential fake addresses or missing
 * addresses."
 *
 *   1. A plain COD order (nothing paid, not Pay Later, no AWB) whose address
 *      utils/address-risk calls missing / short / fake is asked once, any time
 *      of day (they have just ordered), by WhatsApp and email, with the
 *      deadline and the track link where they can correct it. Skipped when the
 *      same phone already had an order delivered to the same address.
 *      While asked, no courier path books it (utils/booking-guard).
 *   2. Their WhatsApp reply, if it is a usable address, is saved onto the
 *      order (whatsapp-bot -> handleReply); a fix on the track page or by
 *      admin "Edit details" counts the same. The order then books as normal.
 *   3. Still not fixed ADDRESS_ASK_HOURS (default 24) after asking: cancelled
 *      at once, reason incomplete_address (the address-cancellation email and
 *      WhatsApp go out). If they did answer with something still incomplete,
 *      or the order is booked on the XpressBees panel, it goes to the Bot
 *      Inbox agent queue instead. Never cancelled if no message reached them.
 *
 * Switch: ADDRESS_ASK=on (Worker secret). Off: nothing is sent, held or
 * cancelled.
 *
 * WhatsApp: WHATSAPP_ADDRESS_INCOMPLETE_TEMPLATE (approved UTILITY template,
 * {{1}} first name, {{2}} order id, {{3}} the address as typed, {{4}} track
 * link). Without it WhatsApp reaches only customers who messaged us in the
 * last 23 h; the email always goes.
 *
 * State: KV store "addr-ask": key = order id
 *   { order, phone, risk, asked_at, deadline, via: {whatsapp, email}, state:
 *     asked|fixed|cancelled|team|unreachable, address_before, address_after,
 *     closed_at, note }
 * "p:<last 10 digits>" -> order id (for the bot), "open" -> { id: deadline }
 * (for the booking guard), "model" -> the delivered-address model.
 */
'use strict';

const { thinAddress } = require('./address-thin');
const { addressRisk, buildModel, addressKey, words } = require('./address-risk');

const STORE = 'addr-ask';
const SETTLE_MS = 10 * 60e3;          // let the order confirmation go first
const MODEL_MAX_AGE_MS = 24 * 3600e3;
const LOOKBACK_MS = 4 * 86400e3;      // only orders placed in the last 4 days are asked
const WINDOW_MS = 23 * 3600e3;        // WhatsApp's 24 h service window, with a margin
const MAX_PER_RUN = 30;
const COD_OPEN = ['cod_pending', 'cod_awaiting_confirmation'];

const ASK_COLS = 'id,razorpay_order_id,status,created_at,customer_name,customer_phone,customer_email,customer_address,tracking_id,shipped_at,razorpay_payment_id,source,cart_items,address_updated_by_customer_at,amount_paise';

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
  // The orders on hold, for the booking guard. Read once per run: KV serves a
  // stale copy for up to a minute, so re-reading after each write drops entries.
  let open = deps.openCache;
  if (!open) { try { open = (await store.get('open', { type: 'json' })) || {}; } catch { open = {}; } }
  if (entry.state === 'asked' && entry.deadline) open[upper(entry.order)] = entry.deadline;
  else delete open[upper(entry.order)];
  deps.openCache = open;
  await store.setJSON('open', open, { ttl: 30 * 86400 });
}

/** Order ids held for their address right now. Empty on any error (fails open). */
async function heldOrders(deps = {}) {
  try { return new Set(Object.keys((await kvStore(deps).get('open', { type: 'json' })) || {})); } catch { return new Set(); }
}

/** The delivered-address model: from KV, rebuilt from delivered orders once a day. */
async function loadModel(deps = {}, { rebuild = true } = {}) {
  if (deps.model !== undefined) return deps.model;
  const store = kvStore(deps);
  let model = null;
  try { model = await store.get('model', { type: 'json' }); } catch { model = null; }
  const now = deps.now ? deps.now() : Date.now();
  // No `pins` = built before 17 Dec 2026 (utils/cod-weak-address needs them);
  // no `places` = before 2 Jan 2027 (the same addresses make the place list
  // utils/pincode-match reads).
  if (rebuild && deps.db && (!model || !model.pins || !model.places || now - Date.parse(model.built_at) > MODEL_MAX_AGE_MS)) {
    try {
      const addresses = [];
      for (let from = 0; from < 200000; from += 1000) {
        const { data, error } = await deps.db.from('orders').select('customer_address').eq('status', 'delivered')
          .order('created_at', { ascending: true }).range(from, from + 999);
        if (error) throw new Error(error.message);
        for (const o of data || []) addresses.push(o.customer_address);
        if (!data || data.length < 1000) break;
      }
      if (addresses.length >= 500) {
        const places = require('./pincode-match').buildPlaces(addresses, now);
        await store.setJSON('places', places, { ttl: 14 * 86400 });
        model = { ...buildModel(addresses), places: Object.keys(places.g).length };
        await store.setJSON('model', model, { ttl: 14 * 86400 });
      }
    } catch (e) { console.warn('[address-ask] model rebuild failed:', e.message); }
  }
  return model;
}

function isPayLater(o) {
  try { return require('./pay-later-kind').isPayLater(o); } catch { return false; }
}
/** Cash on delivery with nothing paid: the only kind cancelled without a person. */
function isPlainCod(o) {
  return COD_OPEN.includes(String(o.status || '').toLowerCase())
    && !String(o.razorpay_payment_id || '').trim() && !isPayLater(o);
}
/** Paid in full online and not booked yet: may be asked by the owner, never cancelled for it. */
const PAID_OPEN = ['paid', 'confirmed'];
function isPaidOpen(o) {
  return PAID_OPEN.includes(String(o.status || '').toLowerCase()) && !!String(o.razorpay_payment_id || '').trim() && !isPayLater(o);
}
function isReplacement(o) {
  return /^IC-R-/i.test(idOf(o)) || String(o.source || '').toLowerCase() === 'replacement';
}

/** Should this order be asked now? Returns null or the reason it is skipped. */
function askable(o, now, { anyAge = false } = {}) {
  if (!isPlainCod(o)) return 'not plain cash on delivery';
  if (String(o.tracking_id || '').trim() || o.shipped_at) return 'already booked';
  if (isReplacement(o)) return 'replacement order';
  const created = Date.parse(o.created_at) || 0;
  if (now - created < SETTLE_MS) return 'placed under 10 min ago; next run';
  if (!anyAge && now - created > LOOKBACK_MS) return 'placed over 4 days ago';
  return null;
}

/** Delivered to this phone at this same address before: the courier found them. */
async function deliveredHereBefore(db, o) {
  const t = last10(o.customer_phone);
  if (t.length !== 10) return false;
  const { data, error } = await db.from('orders').select('customer_address')
    .in('customer_phone', [`91${t}`, t, `+91${t}`]).eq('status', 'delivered').limit(20);
  if (error || !data) return false;
  const k = addressKey(o.customer_address);
  return data.some((d) => addressKey(d.customer_address) === k);
}

const firstName = (o) => String(o.customer_name || '').trim().split(/\s+/)[0] || 'there';
const trackLink = (o) => `https://inkandchai.in/track/?id=${encodeURIComponent(idOf(o))}`;
function deadlineText(iso) {
  return new Date(Date.parse(iso)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s?(am|pm)$/i, (m) => m.toUpperCase());
}
function addressShown(o) { return String(o.customer_address || '').replace(/\s+/g, ' ').trim().slice(0, 200) || '(no address)'; }

function askParams(o) { return [firstName(o), idOf(o), addressShown(o), trackLink(o)]; }

/** deadline null = a paid order: asked, but nothing about cancelling. */
function askText(o, deadline) {
  return `Hi ${firstName(o)}, thank you for your order ${idOf(o)} from Ink & Chai.\n\n`
    + `The delivery address we have is incomplete:\n"${addressShown(o)}"\n\n`
    + 'To ship your books, please reply here with your full address: house/flat number, street, area and a nearby landmark. '
    + `You can also correct it here: ${trackLink(o)}\n\n`
    + (deadline
      ? `If we don't have the full address by ${deadlineText(deadline)}, the order will be cancelled.\n\nTap a button below, or just type your address.`
      : 'We will ship your order as soon as we have it.');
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
      ${deadline ? `<p>If we don't have the full address by <strong>${esc(deadlineText(deadline))}</strong>, the order will be cancelled.</p>` : '<p>We will ship your order as soon as we have it.</p>'}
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
 * One run. deps { db, store, now(), model?, sendTemplate({to, template, params}),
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
  const out = { dry_run: dryRun, enabled: on, hours, template: template || null, asked: [], would_ask: [], fixed: [], cancelled: [], would_cancel: [], team: [], waiting: [], skipped: [], failed: [] };
  if (!on && !dryRun) return { ...out, note: 'ADDRESS_ASK is off' };
  const model = await loadModel(deps);
  out.model = model ? { built_at: model.built_at, addresses: model.addresses } : null;

  const since = new Date(now - LOOKBACK_MS - 10 * 86400e3).toISOString();
  const { data, error } = await db.from('orders')
    .select(ASK_COLS)
    .in('status', COD_OPEN).gte('created_at', since).order('created_at', { ascending: true }).limit(3000);
  if (error) throw new Error(`orders: ${error.message}`);
  const rows = [...(data || [])];
  // Orders asked by name (askNow) can be weeks old: without this they stayed
  // on hold for ever, never seen as answered or past the deadline (25 Dec 2026).
  const seen = new Set(rows.map((o) => upper(idOf(o))));
  const older = [...(await heldOrders(deps))].filter((id) => !seen.has(id)).slice(0, 300);
  if (older.length) {
    const { data: old, error: oldErr } = await db.from('orders').select(ASK_COLS)
      .in('razorpay_order_id', older).in('status', COD_OPEN).limit(300);
    if (oldErr) throw new Error(`older orders: ${oldErr.message}`);
    rows.push(...(old || []));
  }

  for (const o of rows) {
    const id = idOf(o);
    const entry = await getEntry(id, deps);

    // ── Already asked: fixed, still waiting, or past the deadline ───────────
    if (entry && entry.state === 'asked') {
      const r = addressRisk(o.customer_address, model);
      if (!r.risk) {
        out.fixed.push({ order: id });
        if (!dryRun) await putEntry({ ...entry, state: 'fixed', address_after: addressShown(o), closed_at: new Date(now).toISOString() }, deps);
        continue;
      }
      if (now < Date.parse(entry.deadline)) {
        // Asked by email only (no template yet then): send the WhatsApp once it is approved.
        if (template && !(entry.via && entry.via.whatsapp) && !dryRun && last10(o.customer_phone).length === 10
          && !(deps.isOptedOut && await deps.isOptedOut(db, o.customer_phone).catch(() => false))) {
          const res = await deps.sendTemplate({ to: o.customer_phone, template, params: askParams(o) }).catch((e) => ({ ok: false, error: e.message }));
          const via = { ...(entry.via || {}), whatsapp: res && res.ok ? 'template-late' : null, whatsapp_error: res && res.ok ? undefined : String((res && (res.data?.error?.message || res.error)) || 'failed').slice(0, 160) };
          if (res && res.ok && deps.logMessage) await deps.logMessage(o.customer_phone, askText(o, entry.deadline)).catch(() => {});
          if (res && res.ok) { entry.via = via; await putEntry(entry, deps); }
          out.late_whatsapp = [...(out.late_whatsapp || []), { order: id, ok: !!(res && res.ok), error: via.whatsapp_error }];
        }
        out.waiting.push({ order: id, risk: entry.risk, deadline: entry.deadline, via: entry.via });
        continue;
      }
      if (String(o.tracking_id || '').trim() || o.shipped_at) continue;
      const answered = (o.address_updated_by_customer_at && Date.parse(o.address_updated_by_customer_at) > Date.parse(entry.asked_at))
        || addressKey(o.customer_address) !== addressKey(entry.address_before);
      let why = answered ? 'they answered, but the address is still incomplete' : '';
      if (!why && isPlainCod(o) && deps.xbBooked) {
        const booked = await deps.xbBooked(o).catch(() => true);   // unreadable panel: treat as booked
        if (booked) why = 'already booked on the XpressBees panel';
      }
      if (!why && !isPlainCod(o)) why = 'no longer plain cash on delivery';
      if (!why) {
        if (dryRun) { out.would_cancel.push({ order: id, asked_at: entry.asked_at }); continue; }
        const ok = await deps.cancelCod(o, `No complete delivery address within ${hours} h of asking (asked ${entry.asked_at.slice(0, 16)}Z)`);
        if (ok) {
          out.cancelled.push({ order: id });
          await putEntry({ ...entry, state: 'cancelled', closed_at: new Date(now).toISOString() }, deps);
        } else out.failed.push({ order: id, error: 'cancel failed; next run' });
      } else {
        out.team.push({ order: id, why });
        if (!dryRun) {
          if (deps.queue) await deps.queue(o.customer_phone, `Address still incomplete after ${hours} h: ${id} (${why})`, addressShown(o)).catch(() => {});
          await putEntry({ ...entry, state: 'team', note: why, closed_at: new Date(now).toISOString() }, deps);
        }
      }
      continue;
    }
    // Closed as fixed, but the address is incomplete again (a wrong save put
    // right by the team): wait again, on hold; no second message.
    if (entry && entry.state === 'fixed' && !askable(o, now, { anyAge: true }) && addressRisk(o.customer_address, model).risk) {
      out.reopened = [...(out.reopened || []), { order: id }];
      const deadline = new Date(Math.max(Date.parse(entry.deadline) || 0, now + 12 * 3600e3)).toISOString();
      if (!dryRun) await putEntry({ ...entry, state: 'asked', deadline, reopened_at: new Date(now).toISOString() }, deps);
      continue;
    }
    if (entry) continue;   // fixed / cancelled / team / unreachable: asked once only

    // ── Not asked yet ────────────────────────────────────────────────────────
    if (askable(o, now)) continue;
    const r = addressRisk(o.customer_address, model);
    if (!r.risk) continue;
    if (await deliveredHereBefore(db, o).catch(() => false)) { out.skipped.push({ order: id, reason: 'delivered to this phone at this address before' }); continue; }
    if (!dryRun && out.asked.length + out.failed.length >= MAX_PER_RUN) { out.skipped.push({ order: id, reason: 'per-run cap; next run' }); continue; }
    await askOne(deps, o, r, { now, hours, template, dryRun }, out);
  }
  return out;
}

/** Send one ask (WhatsApp + email) and remember it. Paid orders: no deadline, no template (it says "will be cancelled"). */
async function askOne(deps, o, r, { now, hours, template, dryRun }, out) {
    const { db } = deps;
    const id = idOf(o);
    const paid = !isPlainCod(o);
    const optedOut = deps.isOptedOut ? await deps.isOptedOut(db, o.customer_phone).catch(() => false) : false;
    let wa = '';
    if (!optedOut && last10(o.customer_phone).length === 10) {
      if (template && !paid) wa = 'template';
      else if (now - await lastInboundAt(db, o.customer_phone) < WINDOW_MS) wa = 'text';
    }
    const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(o.customer_email || '').trim()) ? String(o.customer_email).trim() : '';
    const deadline = paid ? null : new Date(now + hours * 3600e3).toISOString();
    if (dryRun) { out.would_ask.push({ order: id, risk: r.risk, why: r.why, address: addressShown(o), whatsapp: wa || null, email: !!email, ...(paid ? { paid: true } : {}) }); return; }

    const via = { whatsapp: null, email: false };
    if (wa === 'template') {
      const res = await deps.sendTemplate({ to: o.customer_phone, template, params: askParams(o) }).catch((e) => ({ ok: false, error: e.message }));
      if (res && res.ok) via.whatsapp = 'template';
    } else if (wa === 'text') {
      const res = await (deps.sendButtons
        ? deps.sendButtons(o.customer_phone, askText(o, deadline), paid ? [BUTTON_ADDRESS] : [BUTTON_ADDRESS, BUTTON_CANCEL])
        : deps.sendText(o.customer_phone, askText(o, deadline))).catch((e) => ({ ok: false, error: e.message }));
      if (res && res.ok) via.whatsapp = 'text';
    }
    if (via.whatsapp && deps.logMessage) await deps.logMessage(o.customer_phone, askText(o, deadline)).catch(() => {});
    if (email) {
      const res = await deps.sendEmail({ to: email, ...askEmail(o, deadline) }).catch(() => ({ ok: false }));
      via.email = !!(res && res.ok !== false);
    }
    const reached = !!(via.whatsapp || via.email);
    await putEntry({
      order: id, phone: last10(o.customer_phone), risk: r.risk, why: r.why, asked_at: new Date(now).toISOString(), deadline, via,
      state: reached ? 'asked' : 'unreachable', address_before: addressShown(o), ...(paid ? { paid: true } : {}),
    }, deps);
    if (reached) out.asked.push({ order: id, risk: r.risk, via });
    else out.failed.push({ order: id, error: 'neither WhatsApp nor email reached them; not held, not cancelled' });
}

/**
 * The owner asks for named orders (9 Dec: "ask those 10 customers for full
 * address"), however old, paid ones too. Asked once; only orders whose address
 * is judged incomplete and that are not booked.
 */
async function askNow(deps, ids, opts = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const dryRun = opts.dryRun !== false;
  const out = { dry_run: dryRun, asked: [], would_ask: [], skipped: [], failed: [] };
  const want = [...new Set((ids || []).map(upper).filter(Boolean))].slice(0, MAX_PER_RUN);
  if (!want.length) return out;
  const model = await loadModel(deps, { rebuild: false });
  const { data, error } = await deps.db.from('orders').select(ASK_COLS).in('razorpay_order_id', want).limit(MAX_PER_RUN);
  if (error) throw new Error(`orders: ${error.message}`);
  const found = new Map((data || []).map((o) => [upper(idOf(o)), o]));
  for (const id of want) {
    const o = found.get(id);
    const skip = (reason) => out.skipped.push({ order: id, reason });
    if (!o) { skip('not found'); continue; }
    if (!isPlainCod(o) && !isPaidOpen(o)) { skip(`status ${o.status}`); continue; }
    if (String(o.tracking_id || '').trim() || o.shipped_at) { skip('already booked'); continue; }
    if (await getEntry(id, deps)) { skip('asked before'); continue; }
    const r = addressRisk(o.customer_address, model);
    if (!r.risk) { skip('the address looks complete now'); continue; }
    await askOne(deps, o, r, { now, hours: opts.hours || askHours(), template: opts.template != null ? opts.template : askTemplate(), dryRun }, out);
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

// Quick replies: on the template (owner, 9 Dec: "add buttons also na i will
// provide correct address/cancel order") and on the in-window free text.
const BUTTON_ADDRESS = 'Provide correct address';
const BUTTON_CANCEL = 'Cancel order';
const isOwnButton = (t) => [BUTTON_ADDRESS, BUTTON_CANCEL].map((b) => b.toLowerCase()).includes(String(t || '').trim().toLowerCase());

const NOT_AN_ADDRESS = /\b(cancel|refund|return|why|who|what|kab|kyu|kyon|kaise|nahi|don'?t|dont|wrong number|stop)\b|\?/i;

// "Is this trustworthy" was saved as an address (24P8N, 9 Dec): a reply counts
// as one only when it reads like one.
const PLACE_WORD = /\b(h\.?\s?no|house|flat|plot|door|room|shop|floor|building|bldg|apartments?|apt|residency|towers?|society|road|rd|street|st|lane|gali|galli|marg|chowk|cross|main|near|opp|opposite|behind|beside|next to|village|vill|gaon|gram|post|po|ps|thana|tehsil|taluka|mandal|dist|district|ward|block|sector|phase|colony|nagar|vihar|enclave|layout|puram|pura|pur|mohalla|para|bazar|bazaar|market|temple|mandir|masjid|school|college|hospital|station|office|pin ?code|landmark)\b/i;
const CHAT_WORD = /\b(is|are|am|was|it|this|that|you|your|yours|u|i|we|trust\w*|genuine|fake|fraud|scam|real|legit|safe|original|order|orders|book|books|parcel|deliver\w*|received?|send|sent|give|when|how|will|can|should|already|want|need|ok|okay|yes|thanks?|thank|hello|hi|hai|hain|kya|mera|mujhe|aap|bhai|sir|madam|paid|pay\w*|money|price|cod)\b/gi;
function readsLikeAddress(text) {
  const raw = String(text || '').trim();
  const chat = (raw.match(CHAT_WORD) || []).length;
  const place = PLACE_WORD.test(raw);
  const digit = /\d/.test(raw);
  const pieces = raw.split(/[,\n]+/).map((x) => x.trim()).filter(Boolean).length;
  if (digit && (place || pieces >= 2)) return true;       // "My address is H.No 4, ..." still counts
  if (chat >= 2) return false;
  if (digit) return chat === 0;
  if (chat) return place && pieces >= 2;
  return place || pieces >= 2;
}

/**
 * deps { db, store, now(), updateAddress(order, address) -> bool,
 *        cancelCod(order, note) -> bool, xbBooked(order) -> bool, queue(phone, reason, text) }
 * Returns { handled, reply }. Not handled: the bot answers as usual, with
 * contextFor(entry) telling the model what we are waiting for.
 */
async function handleReply(deps, text, entry) {
  const raw = String(text || '').trim();
  const button = raw.toLowerCase();
  if (button === BUTTON_ADDRESS.toLowerCase()) {
    return { handled: true, reply: 'Please type your full delivery address in one message: house/flat number, street or building, area, and a nearby landmark. We\'ll update your order as soon as we get it.' };
  }
  const tappedCancel = button === BUTTON_CANCEL.toLowerCase();
  if (!tappedCancel && (raw.length < 12 || NOT_AN_ADDRESS.test(raw))) return { handled: false };
  if (!tappedCancel && !readsLikeAddress(raw)) return { handled: false };   // the assistant answers, and still knows what we are waiting for
  const { data: o, error } = await deps.db.from('orders')
    .select('id,razorpay_order_id,status,customer_address,tracking_id,shipped_at,customer_name,razorpay_payment_id,customer_phone')
    .eq('razorpay_order_id', entry.order).maybeSingle();
  if (error || !o) return { handled: false };
  const unbooked = !String(o.tracking_id || '').trim() && !o.shipped_at;
  const open = isPlainCod(o) && unbooked;
  const now = deps.now ? deps.now() : Date.now();
  if (tappedCancel) {
    // Their own choice, on a COD order nothing was paid for: cancelled in code.
    let booked = !open;
    if (!booked && deps.xbBooked) booked = await deps.xbBooked(o).catch(() => true);
    if (booked || !deps.cancelCod) {
      if (deps.queue) await deps.queue(o.customer_phone, `Customer tapped Cancel order on the address request: ${idOf(o)} (already booked or not plain COD)`, raw).catch(() => {});
      return { handled: true, reply: `Thank you. Our team will cancel order ${idOf(o)} for you shortly.` };
    }
    const ok = await deps.cancelCod(o, 'Customer chose "Cancel order" on the delivery-address request');
    if (!ok) return { handled: true, reply: `Thank you. Our team will cancel order ${idOf(o)} for you shortly.` };
    await putEntry({ ...entry, state: 'cancelled', note: 'customer tapped Cancel order', closed_at: new Date(now).toISOString() }, deps);
    await kvStore(deps).delete(`p:${entry.phone}`).catch(() => {});
    return { handled: true, reply: `Your order ${idOf(o)} has been cancelled. Nothing was charged. You're welcome to order again any time with your full address.` };
  }
  if (!open && !(entry.paid && isPaidOpen(o) && unbooked)) return { handled: false };
  const address = addressFromReply(raw, o.customer_address);
  // Usable: nothing missing now, or it adds a house number / words the old one did not have.
  const before = new Set(words(thinAddress(o.customer_address).left));
  const added = words(thinAddress(address).left).filter((w) => !before.has(w));
  const usable = !thinAddress(address).thin && (!addressRisk(address, deps.model || null).risk || added.some((w) => /\d/.test(w)) || added.length >= 2);
  if (!usable) {
    return { handled: true, reply: 'Thank you! That still looks incomplete. Please send the full address in one message: house/flat number, street or building, area, and a nearby landmark.' };
  }
  const ok = await deps.updateAddress(o, address);
  if (!ok) return { handled: false };
  await putEntry({ ...entry, state: 'fixed', address_after: address, closed_at: new Date(now).toISOString(), note: 'customer replied on WhatsApp' }, deps);
  await kvStore(deps).delete(`p:${entry.phone}`).catch(() => {});
  return { handled: true, reply: `Thank you! We've updated the delivery address for order ${idOf(o)} to:\n${address}\n\nYour order will be shipped soon.` };
}

function contextFor(entry) {
  if (!entry) return '';
  return `WAITING FOR ADDRESS: we asked this customer for their full delivery address for order ${entry.order} (the one on the order is incomplete; it ${entry.deadline ? `is on hold until they send it, and cancelled if it does not come by ${deadlineText(entry.deadline)} IST` : 'is paid, and ships once they send it'}). `
    + 'If they send an address, ask for it in one message with house/flat number, street, area and landmark. Do not promise to cancel or refund.';
}

/**
 * For booking-guard: is this order held for its address? `held` = heldOrders().
 * Also holds a thin COD address not asked yet (placed minutes ago), so the
 * 9 PM auto-ship cannot slip it out before the ask.
 */
function holdReason(order, held = new Set(), now = Date.now()) {
  if (!enabled() || !order || isReplacement(order) || !isPlainCod(order)) return null;
  const id = upper(idOf(order));
  const reason = 'waiting for the customer\'s full delivery address (asked on WhatsApp/email; cancelled if it does not come in time) -- or fix it with Edit details';
  if (held.has(id)) return reason;
  const created = Date.parse(order.created_at) || 0;
  if (created && now - created < SETTLE_MS + 30 * 60e3 && thinAddress(order.customer_address).thin) return reason;
  return null;
}

module.exports = {
  STORE, BUTTON_ADDRESS, BUTTON_CANCEL, isOwnButton, enabled, askHours, askable, askParams, askText, askEmail, run, findOpen, handleReply,
  addressFromReply, readsLikeAddress, NOT_AN_ADDRESS, contextFor, holdReason, heldOrders, loadModel, askNow, isPlainCod, getEntry, putEntry,
};

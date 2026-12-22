'use strict';
/**
 * Asks the customer for a full address when the courier could not deliver
 * because of the address or pincode (owner, 22 Dec 2026). Called by the hourly
 * NDR job; one message per parcel, WhatsApp and email.
 *
 * Their WhatsApp reply is kept here (KV ndr `addr:<awb>`) and the NDR manager
 * then shows "New address" ready for the owner to send: a new address is never
 * sent to the courier automatically. "Address is correct" makes it a normal
 * re-attempt.
 *
 * Off until the owner approves the wording: NDR_ADDRESS_ASK = "on" (wrangler.toml).
 * WHATSAPP_NDR_ADDRESS_TEMPLATE = approved UTILITY template whose body is
 * askText() with {{1}} first name, {{2}} order id, {{3}} the address we have,
 * and one quick reply worded exactly as BUTTON_CORRECT. Without it, WhatsApp
 * goes only to customers who wrote to us in the last 23 hours; the rest get email.
 */
const { addressFromReply, readsLikeAddress, NOT_AN_ADDRESS } = require('./address-ask');
const { thinAddress } = require('./address-thin');

const BUTTON_CORRECT = 'Address is correct';
const TTL = 30 * 86400;
const WINDOW_MS = 23 * 3600e3;
const GAP_MS = 3 * 3600e3;      // not on top of the "do you still want it?" question
const MAX_PER_RUN = 40;
const WA_LINK = 'https://wa.me/919217175546';

const key = (awb) => `addr:${String(awb).trim()}`;
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const idOf = (o) => String(o.razorpay_order_id || o.id || '');
const firstName = (o) => String(o.customer_name || '').trim().split(/\s+/)[0] || 'there';
const shown = (o) => String(o.customer_address || '').replace(/\s+/g, ' ').trim().slice(0, 300) || '(no address)';
const enabled = () => String(process.env.NDR_ADDRESS_ASK || '').toLowerCase() === 'on';
const template = () => String(process.env.WHATSAPP_NDR_ADDRESS_TEMPLATE || '').trim();
const daytimeIST = (now) => { const h = new Date(now + 330 * 60000).getUTCHours(); return h >= 9 && h < 21; };
const store = (deps) => deps.store || require('@netlify/blobs').getStore('ndr');
const read = (deps, awb) => store(deps).get(key(awb), { type: 'json' }).catch(() => null);

const askParams = (o) => [firstName(o), idOf(o), shown(o)];
function askText(o) {
  const [name, id, address] = askParams(o);
  return `Hi ${name}, the courier could not deliver your Ink & Chai order ${id} because of a problem with the address or pincode.\n\n`
    + `The address we have:\n${address}\n\n`
    + 'Please reply here with your full address in one message: house/flat number, street, area, a nearby landmark, city and 6-digit pincode. We will send it to the courier so they can try again.\n\n'
    + 'If the address above is already correct, tap the button below.';
}
function askEmail(o) {
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const link = `${WA_LINK}?text=${encodeURIComponent(`My address for order ${idOf(o)} is: `)}`;
  return {
    subject: `We need your full address to deliver order ${idOf(o)}`,
    html: `<div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;color:#222;max-width:560px;line-height:1.5;">
      <p>Hi ${esc(firstName(o))},</p>
      <p>The courier could not deliver your order <strong>${esc(idOf(o))}</strong> because of a problem with the address or pincode. The address we have is:</p>
      <p style="background:#f6f1e7;padding:10px 12px;border-radius:6px;">${esc(shown(o))}</p>
      <p>Please send us your <strong>house/flat number, street, area, a nearby landmark, city and 6-digit pincode</strong> on WhatsApp, from the phone number you ordered with. We will pass it to the courier so they can try again.</p>
      <p><a href="${link}" style="display:inline-block;background:#3b2a20;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;">Send my address on WhatsApp</a></p>
      <p>If the address above is already correct, just tell us so.</p>
      <p>Thank you,<br>Ink &amp; Chai</p>
    </div>`,
  };
}

async function lastInboundAt(db, phone) {
  const t = last10(phone);
  const { data, error } = await db.from('bot_messages').select('created_at')
    .in('customer_phone', [`91${t}`, t, `+91${t}`]).eq('role', 'user').order('created_at', { ascending: false }).limit(1);
  return error || !data || !data[0] ? 0 : Date.parse(data[0].created_at) || 0;
}

/**
 * rows / orders = what ndr-manager build() returns.
 * only = AWBs the owner approved one by one: sent even while the switch is off.
 * emailOnly = no WhatsApp.
 * deps { db, store, now(), sendTemplate, sendText, sendEmail, isOptedOut, logMessage }
 */
async function sendAsks(deps, rows, orders, { dryRun = false, only = null, emailOnly = false } = {}) {
  const now = deps.now();
  const out = { asked: 0, failed: 0, would_ask: [] };
  if (!dryRun && (!(enabled() || only) || !daytimeIST(now))) return out;
  for (const r of rows) {
    if (only && !only.has(String(r.awb))) continue;
    const o = orders.get(r.awb);
    if (!o || r.reason !== 'address_issue' || r.action || !r.needs_owner || r.address_ask) continue;
    if (await read(deps, r.awb)) continue;   // asked before
    if (now - (Date.parse(o.delivery_failed_asked_at || '') || 0) < GAP_MS) continue;
    if (out.asked + out.failed >= MAX_PER_RUN) break;
    const okPhone = last10(o.customer_phone).length === 10 && !(await deps.isOptedOut(deps.db, o.customer_phone).catch(() => true));
    const wa = !okPhone || emailOnly ? '' : template() ? 'template' : now - await lastInboundAt(deps.db, o.customer_phone) < WINDOW_MS ? 'text' : '';
    const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(o.customer_email || '').trim()) ? String(o.customer_email).trim() : '';
    if (dryRun) { out.would_ask.push({ order: idOf(o), awb: r.awb, remark: r.remark, address: shown(o), whatsapp: wa || null, email: !!email }); continue; }

    // Remembered before sending: a crash must not message the customer again.
    const entry = { awb: r.awb, order: idOf(o), phone: last10(o.customer_phone), state: 'asked', asked_at: new Date(now).toISOString(), address_before: shown(o), via: {} };
    await store(deps).setJSON(key(r.awb), entry, { ttl: TTL });
    if (wa) {
      const res = await (wa === 'template' ? deps.sendTemplate({ to: o.customer_phone, template: template(), params: askParams(o) }) : deps.sendText(o.customer_phone, askText(o).replace('tap the button below', 'reply CORRECT')))
        .catch((e) => ({ ok: false, error: e.message }));
      entry.via.whatsapp = res && res.ok ? wa : `failed: ${String((res && (res.data?.error?.message || res.error)) || '').slice(0, 120)}`;
      if (res && res.ok && deps.logMessage) await deps.logMessage(o.customer_phone, askText(o)).catch(() => {});
    }
    if (email) { const res = await deps.sendEmail({ to: email, ...askEmail(o) }).catch(() => ({ ok: false })); entry.via.email = !!(res && res.ok !== false); }
    const reached = ['template', 'text'].includes(entry.via.whatsapp) || entry.via.email;
    if (!reached) entry.state = 'unreachable';
    await store(deps).setJSON(key(r.awb), entry, { ttl: TTL });
    if (reached && entry.phone) await store(deps).setJSON(`ap:${entry.phone}`, r.awb, { ttl: 14 * 86400 });
    if (reached) out.asked += 1; else out.failed += 1;
    (out.results = out.results || []).push({ order: entry.order, awb: entry.awb, ...entry.via });
  }
  return out;
}

// ── The reply, from whatsapp-bot ────────────────────────────────────────────
async function findOpen(phone, deps = {}) {
  const p = last10(phone);
  if (p.length !== 10) return null;
  const awb = await store(deps).get(`ap:${p}`, { type: 'json' }).catch(() => null);
  const e = awb ? await read(deps, awb) : null;
  return e && e.state === 'asked' ? e : null;
}

const SAYS_CORRECT = /^(the |my )?(address (above )?(is )?)?(already )?(correct|right|same|sahi|sahi hai|theek hai)( address)?[.! ]*$/i;
const isOwnButton = (t) => String(t || '').trim().toLowerCase() === BUTTON_CORRECT.toLowerCase();

/** Returns the text to send back, or null when it is not an answer (the assistant replies). */
async function handleReply(text, entry, deps = {}) {
  const raw = String(text || '').trim();
  const at = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  if (SAYS_CORRECT.test(raw)) {
    await store(deps).setJSON(key(entry.awb), { ...entry, state: 'confirmed', answered_at: at }, { ttl: TTL });
    return `Thank you. We will ask the courier to try delivering order ${entry.order} again at the same address. Please keep your phone reachable.`;
  }
  const typed = raw.replace(/^my address for order \S+ is:?\s*/i, '');
  if (typed.length < 12 || NOT_AN_ADDRESS.test(typed) || !readsLikeAddress(typed)) return null;
  const address = addressFromReply(typed, entry.address_before);
  if (thinAddress(address).thin) return 'Thank you! That still looks incomplete. Please send the full address in one message: house/flat number, street, area, a nearby landmark, city and 6-digit pincode.';
  await store(deps).setJSON(key(entry.awb), { ...entry, state: 'answered', address, answered_at: at }, { ttl: TTL });
  return `Thank you! We have noted this address for order ${entry.order}:\n${address}\n\nOur team will send it to the courier for another delivery attempt. Please keep your phone reachable.`;
}

function contextFor(entry) {
  return entry ? `WAITING FOR ADDRESS: the courier could not deliver order ${entry.order} because of the address or pincode, and we asked this customer for the full address (house/flat number, street, area, landmark, city, 6-digit pincode). If they send one, thank them and say the team will pass it to the courier. Do not say the address cannot be changed, and do not promise a delivery date.` : '';
}

module.exports = { BUTTON_CORRECT, askText, askEmail, askParams, sendAsks, findOpen, handleReply, isOwnButton, contextFor, read, enabled };

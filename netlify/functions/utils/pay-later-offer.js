'use strict';

/**
 * Pay Later for people who left checkout (owner, 19 Dec 2026: "enable pay
 * later for customers who abandon checkout and do not order even after 48
 * hours. Customer shall also be notified. customer shall be still required to
 * share pan card and bank details").
 *
 * pay-later-offer-scheduled finds checkouts left HOURS ago with no order since
 * and gives each phone ONE personal offer for exactly the books in that cart.
 * The offer replaces only two Pay Later rules for that phone: the book need
 * not be ticked by the owner, and the 5-delivered-orders rule does not apply.
 * Everything else stays: PAN photo, bank details, consent, the owner's
 * approval of each order, 7 days to pay.
 *
 * KV store `pay-later-offer`:
 *   p-<hash of phone>  the offer, or { skip } for a cart that cannot have one
 *   t-<token>          -> the phone key, for the link in the message
 *   log                { rows: [...] } the last sends, for the admin tab
 * The link token opens the cart only. Pay Later itself needs the same mobile
 * number at checkout, so a forwarded link gives nothing away.
 */
const crypto = require('crypto');
const { normSlug } = require('./product-id');
const { classifyLead, isValidIndianMobile, isValidEmail } = require('./spam-filter');

let blobs = null;
try { blobs = require('@netlify/blobs'); } catch { blobs = null; }

const STORE = 'pay-later-offer';
const HOURS = 48;           // left this long ago, no order since
const WINDOW_HOURS = 30;    // looked at for this long after that (sends are 10:00-20:00 IST)
const OFFER_DAYS = 7;       // how long the offer is open
const QUIET_DAYS = 60;      // the same phone gets no second offer before this
const SKIP_DAYS = 4;        // a cart that cannot have one is not re-checked every hour
const LOG_ROWS = 400;
const SITE = 'https://inkandchai.in';
const TEMPLATE = 'pay_later_offer';
const DAY = 86400000;

function store(deps = {}) {
  if (deps.store) return deps.store;
  if (!blobs || typeof blobs.getStore !== 'function') throw new Error('Blob store is not available');
  return blobs.getStore(STORE);
}

const phone10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const phoneKey = (p) => `p-${crypto.createHash('sha256').update(`pay-later-offer:${phone10(p)}`).digest('hex').slice(0, 40)}`;
const isToken = (t) => /^[A-Za-z0-9_-]{20,40}$/.test(String(t || ''));

// ── The offer record ────────────────────────────────────────────────────────
const isActive = (o, now = Date.now()) => !!(o && !o.skip && !o.used && Array.isArray(o.lines) && o.lines.length && Date.parse(o.expires_at) > now);

/** This phone's open offer, or null. Never throws: no offer is the safe answer. */
async function activeOffer(phone, deps = {}) {
  if (phone10(phone).length !== 10) return null;
  try {
    const o = await store(deps).get(phoneKey(phone), { type: 'json' });
    return isActive(o, deps.now || Date.now()) ? o : null;
  } catch (e) { console.warn('[pay-later-offer] read failed:', e.message); return null; }
}

/** The offer behind a message link (open, ended or used), or null. */
async function offerByToken(token, deps = {}) {
  if (!isToken(token)) return null;
  const s = store(deps);
  const ref = await s.get(`t-${token}`, { type: 'json' });
  const o = ref && ref.k ? await s.get(ref.k, { type: 'json' }) : null;
  return o && o.token === token ? o : null;
}

async function saveOffer(phone, offer, deps = {}) {
  const s = store(deps);
  const k = phoneKey(phone);
  await s.setJSON(k, offer, { ttl: QUIET_DAYS * 86400 });
  await s.setJSON(`t-${offer.token}`, { k }, { ttl: QUIET_DAYS * 86400 });
}
async function dropOffer(phone, offer, deps = {}) {
  const s = store(deps);
  await s.delete(phoneKey(phone));
  if (offer && offer.token) await s.delete(`t-${offer.token}`);
}
const markSkipped = (phone, reason, deps = {}) => store(deps)
  .setJSON(phoneKey(phone), { skip: reason, at: new Date(deps.now || Date.now()).toISOString() }, { ttl: SKIP_DAYS * 86400 });

/** One order per offer. Best effort: the order is already saved by now. */
async function markUsed(phone, orderId, deps = {}) {
  try {
    const s = store(deps);
    const o = await s.get(phoneKey(phone), { type: 'json' });
    if (!o || o.skip) return;
    await s.setJSON(phoneKey(phone), { ...o, used: { order_id: orderId, at: new Date(deps.now || Date.now()).toISOString() } }, { ttl: QUIET_DAYS * 86400 });
  } catch (e) { console.warn('[pay-later-offer] mark used failed:', orderId, e.message); }
}

// ── Cart against offer ──────────────────────────────────────────────────────
const qtyOf = (i) => Math.max(1, Math.floor(Number(i && i.qty) || 1));
function bySlug(lines) {
  const m = new Map();
  for (const i of lines || []) { const s = normSlug(i && i.slug); m.set(s, (m.get(s) || 0) + qtyOf(i)); }
  return m;
}

/** 'all' = only offered books, no more copies than offered; 'some'; 'none'. */
function matchCart(offer, cart) {
  const lines = (Array.isArray(cart) ? cart : []).filter(Boolean);
  if (!offer || !lines.length) return 'none';
  const have = bySlug(offer.lines);
  const want = bySlug(lines);
  let hits = 0;
  let over = false;
  for (const [slug, qty] of want) {
    if (!slug || !have.has(slug)) continue;
    hits += 1;
    if (qty > have.get(slug)) over = true;
  }
  if (!hits) return 'none';
  return hits === want.size && !over ? 'all' : 'some';
}

const dateIST = (iso) => new Date(Date.parse(iso) + 5.5 * 3600000).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'UTC' });

// ── Who gets one ────────────────────────────────────────────────────────────
/**
 * Pure. One row per phone: its newest checkout, left between HOURS and
 * HOURS + WINDOW_HOURS ago, with no order from that phone or email since a day
 * before it was left. Oldest first.
 * @returns {{ leads: object[], skipped: Record<string, number> }}
 */
function pickLeads(rows, orders, { now = Date.now() } = {}) {
  const skipped = {};
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
  const lastOrder = new Map();
  for (const o of orders || []) {
    const t = Date.parse(o.created_at) || 0;
    for (const k of [phone10(o.customer_phone), String(o.customer_email || '').trim().toLowerCase()]) {
      if (k && t > (lastOrder.get(k) || 0)) lastOrder.set(k, t);
    }
  }
  const newest = new Map();
  for (const r of rows || []) {
    const ten = phone10(r.customer_phone);
    if (!isValidIndianMobile(r.customer_phone)) { skip('no valid mobile number'); continue; }
    const t = Date.parse(r.last_seen_at) || 0;
    const prev = newest.get(ten);
    if (!prev || t > prev.t) newest.set(ten, { t, r });
  }
  const leads = [];
  for (const [ten, { t, r }] of newest) {
    const age = (now - t) / 3600000;
    if (age < HOURS) { skip('left less than 48 hours ago'); continue; }
    if (age > HOURS + WINDOW_HOURS) { skip('too old'); continue; }
    const email = String(r.customer_email || '').trim().toLowerCase();
    const ordered = Math.max(lastOrder.get(ten) || 0, email ? lastOrder.get(email) || 0 : 0);
    if (r.status === 'converted' || ordered > t - DAY) { skip('ordered'); continue; }
    if (classifyLead({ name: r.customer_name, email: r.customer_email, phone: r.customer_phone }).spam) { skip('looks like spam'); continue; }
    leads.push({ ...r, phone: ten, email: isValidEmail(email) ? email : '' });
  }
  leads.sort((a, b) => Date.parse(a.last_seen_at) - Date.parse(b.last_seen_at));
  return { leads, skipped };
}

/** First name for a message: letters only, so typed text can never carry a link. */
function firstName(n) {
  const w = String(n || '').trim().split(/\s+/)[0] || '';
  return /^[\p{L}\p{M}'-]{2,20}\.?$/u.test(w) ? w : 'there';
}

const safeImg = (u) => (/^(https:\/\/[\w.-]+)?\/[\w\-.~%/]+(\?[\w\-.~%=&]*)?$/.test(String(u || '')) ? String(u) : '');

function booksLabel(lines) {
  const first = String((lines[0] || {}).title || 'your book').replace(/\s+/g, ' ').trim();
  const short = first.length > 60 ? `${first.slice(0, 57).trim()}…` : first;
  const more = lines.length - 1;
  return more > 0 ? `${short} and ${more} more book${more > 1 ? 's' : ''}` : short;
}

/** A new offer for an already priced cart (utils/pricing resolveCartPrices). */
function buildOffer(cart, amount, { now = Date.now(), leftAt = null } = {}) {
  return {
    token: crypto.randomBytes(18).toString('base64url'),
    lines: cart.map((i) => ({ slug: normSlug(i.slug), title: String(i.title || '').slice(0, 200), qty: qtyOf(i), img: safeImg(i.img || i.image) })),
    amount,
    left_at: leftAt,
    offered_at: new Date(now).toISOString(),
    expires_at: new Date(now + OFFER_DAYS * DAY).toISOString(),
  };
}

const offerUrl = (token, via) => `${SITE}/checkout/?utm_source=${via}&utm_medium=pay_later_offer&pl=${token}`;

/** Exactly what the owner pastes into Meta (Marketing, English). */
const TEMPLATE_TEXT = 'Hi {{1}}, the books you left at checkout are still saved for you: {{2}} ({{3}} with delivery).\n\n'
  + 'You can now order them with Pay Later. We send the books first and you pay within 7 days of delivery. Nothing is charged now.\n\n'
  + 'Open the link below, use this same mobile number, and enter your PAN card and bank account details on our website. We check every request before we confirm it.\n\n'
  + 'This offer is open until {{4}}. Please do not send your PAN, bank details or any OTP on WhatsApp. We never ask for them here.';
const TEMPLATE_BUTTON = { text: 'Order with Pay Later', url: `${SITE}/checkout/?utm_source=whatsapp&utm_medium=pay_later_offer&pl={{1}}` };
const templateParams = (name, offer) => [firstName(name), booksLabel(offer.lines), `₹${offer.amount.toLocaleString('en-IN')}`, dateIST(offer.expires_at)];

// ── Admin log ───────────────────────────────────────────────────────────────
async function readLog(deps = {}) {
  const d = await store(deps).get('log', { type: 'json' });
  return d && Array.isArray(d.rows) ? d.rows : [];
}
async function appendLog(rows, deps = {}) {
  if (!rows.length) return;
  const cur = await readLog(deps);
  await store(deps).setJSON('log', { rows: [...rows, ...cur].slice(0, LOG_ROWS) });
}

module.exports = {
  STORE, HOURS, WINDOW_HOURS, OFFER_DAYS, QUIET_DAYS, TEMPLATE, TEMPLATE_TEXT, TEMPLATE_BUTTON,
  phone10, phoneKey, isActive, activeOffer, offerByToken, saveOffer, dropOffer, markSkipped, markUsed,
  matchCart, pickLeads, firstName, safeImg, booksLabel, buildOffer, offerUrl, templateParams, dateIST, readLog, appendLog,
};

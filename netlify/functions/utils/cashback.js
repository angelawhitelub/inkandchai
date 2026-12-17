/**
 * Prepaid cashback (owner, 17 Dec 2026): "push full prepaid by providing upto
 * 50 cashback as store credit for prepaid orders. keep the cashback random from
 * 10INR to 50 rupees systematically".
 *
 * Every FULL prepaid order (Pay Now via Razorpay or PhonePe; not partial COD,
 * not COD) earns store credit of ₹10–₹50. It replaces the old reward scratch
 * card (₹30–₹200 coupon, min order ₹399): ~6,000 of those were given out from
 * 19 Oct to 17 Dec and about 20 were ever used.
 *
 * The amount is "random but systematic":
 *   - it depends on the amount paid online (bigger orders, bigger range):
 *         paid under ₹400      ₹10–₹25
 *         ₹400 – ₹799          ₹15–₹40
 *         ₹800 and above       ₹25–₹50
 *   - never more than 10% of the amount paid (but never under ₹10);
 *   - inside the range it is picked by a hash of the order id, so it looks
 *     random to the customer but the same order always gets the same amount
 *     (a retried webhook, the thank-you page and the admin all agree, and it
 *     cannot be re-rolled).
 *
 * Rules (shown to customers on /cashback/):
 *   - it is store credit, a SCRATCH-CB###### code (scratch_cards table, with
 *     min_subtotal = value like other store credit), valid 90 days;
 *   - it unlocks when the order that earned it is DELIVERED, and is void if
 *     that order is cancelled, refunded, returned or comes back (RTO) first
 *     (utils/scratch-cards rewardCardBlock);
 *   - usable on any later order (Pay Now, Pay 10% or COD), one code per order;
 *     checkout offers it automatically to the same mobile number + email.
 *
 * Switch: KV catalog "cashback-offer" { on } -- admin 💰 card. Missing = ON.
 * OFF = prepaid orders earn the old reward scratch card again.
 */
'use strict';

const SETTING_KEY = 'cashback-offer';
const CODE_PREFIX = 'SCRATCH-CB';
const CODE_RE = /^SCRATCH-CB[A-Z2-9]{6}$/;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O/1/I/L
const MIN_RUPEES = 10;
const MAX_RUPEES = 50;
const CAP_SHARE = 0.10;
const VALIDITY_DAYS = 90;
const TIERS = [
  { below: 40000, min: 10, max: 25 },
  { below: 80000, min: 15, max: 40 },
  { below: Infinity, min: 25, max: 50 },
];

/** FNV-1a: a stable 32-bit hash (no crypto needed, same on Node and Workers). */
function hash32(s) {
  let h = 0x811c9dc5;
  for (const ch of String(s)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // final avalanche so neighbouring order ids spread out
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Pure: the cashback in whole rupees for this order and amount paid online (paise). */
function cashbackRupees(orderId, paidPaise) {
  const paid = Math.max(0, Math.round(Number(paidPaise) || 0));
  const tier = TIERS.find((t) => paid < t.below);
  const r = hash32(`iac-cashback:${String(orderId || '').trim().toUpperCase()}`) / 4294967296;
  let v = tier.min + Math.floor(r * (tier.max - tier.min + 1));
  const cap = Math.floor((paid / 100) * CAP_SHARE);
  v = Math.min(v, Math.max(MIN_RUPEES, cap));
  return Math.max(MIN_RUPEES, Math.min(MAX_RUPEES, v));
}

function isCashbackCode(code) { return CODE_RE.test(String(code || '').trim().toUpperCase()); }
function isCashback(card) { return !!card && isCashbackCode(card.code); }

function newCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return CODE_PREFIX + s;
}

/** { on } from KV; missing or unreadable = on (the owner asked for it). */
async function readOffer(deps = {}) {
  if (deps.offer) return deps.offer;
  try {
    const store = deps.store || require('@netlify/blobs').getStore('catalog');
    const v = await store.get(SETTING_KEY, { type: 'json' });
    if (v && typeof v === 'object' && v.on === false) return { on: false, updated_at: v.updated_at || null };
    return { on: true, updated_at: (v && v.updated_at) || null };
  } catch (e) {
    console.warn('[cashback] offer read failed (treated as on):', e.message);
    return { on: true, updated_at: null };
  }
}

async function saveOffer(on, deps = {}) {
  const store = deps.store || require('@netlify/blobs').getStore('catalog');
  const v = { on: !!on, updated_at: new Date().toISOString() };
  await store.setJSON(SETTING_KEY, v);
  return v;
}

/** What the customer is told (checkout, /cashback/, the bot). */
function offerSummary(offer) {
  return {
    on: !!(offer && offer.on),
    min: MIN_RUPEES, max: MAX_RUPEES, valid_days: VALIDITY_DAYS, cap_share: CAP_SHARE,
    tiers: TIERS.map((t, i) => ({ from: i ? TIERS[i - 1].below / 100 : 0, below: Number.isFinite(t.below) ? t.below / 100 : null, min: t.min, max: t.max })),
  };
}

/**
 * Mint the cashback for a paid order. Idempotent per order. order needs
 * razorpay_order_id; amount_paise / customer fields are read from the order
 * row when missing. Returns { card, created, reason }.
 */
async function mintCashback(supabase, order, deps = {}) {
  const id = order && order.razorpay_order_id;
  if (!supabase || !id) return { card: null, created: false, reason: 'no_order' };

  const { data: existing } = await supabase.from('scratch_cards')
    .select('id, code, value_paise, status').eq('source_order_id', id);
  const already = (existing || []).find((c) => isCashback(c));
  if (already) return { card: already, created: false, reason: 'already_exists' };

  let row = null;
  try {
    const { data } = await supabase.from('orders')
      .select('razorpay_order_id, status, amount_paise, advance_paid_paise, shipment_payment_type, customer_phone, customer_email, customer_name')
      .eq('razorpay_order_id', id).maybeSingle();
    row = data || null;
  } catch { row = null; }
  const status = String((row && row.status) || order.status || '').toLowerCase();
  if (status !== 'paid') return { card: null, created: false, reason: 'not_paid' };
  const spt = String((row && row.shipment_payment_type) || '').toLowerCase();
  if (spt === 'cod' || spt === 'partial_cod') return { card: null, created: false, reason: 'not_prepaid' };
  const paid = Number((row && row.amount_paise) || order.amount_paise || 0);
  if (!(paid > 0)) return { card: null, created: false, reason: 'no_amount' };

  const rupees = cashbackRupees(id, paid);
  const now = deps.now ? deps.now() : Date.now();
  const base = {
    customer_phone: (row && row.customer_phone) || order.customer_phone || null,
    customer_email: (row && row.customer_email) || order.customer_email || null,
    customer_name: (row && row.customer_name) || order.customer_name || null,
    value_paise: rupees * 100,
    min_subtotal_paise: rupees * 100,        // store credit: any order of at least its value
    status: 'scratched',                     // credited, no scratch step needed
    source_order_id: id,
    scratched_at: new Date(now).toISOString(),
    expires_at: new Date(now + VALIDITY_DAYS * 86400e3).toISOString(),
  };
  let mine = null;
  for (let i = 0; i < 5 && !mine; i++) {
    const code = newCode();
    const { data, error } = await supabase.from('scratch_cards').insert({ ...base, code }).select('id, code, value_paise, status, created_at').single();
    if (!error) { mine = data; break; }
    if (error.code !== '23505') {
      console.error('[cashback] insert failed:', error.message);
      return { card: null, created: false, reason: 'db_error', error: error.message };
    }
  }
  if (!mine) return { card: null, created: false, reason: 'no_unique_code' };

  // verify-payment and the gateway webhook can both get here at once: keep
  // the oldest cashback for the order and drop ours if we lost.
  try {
    const { data: all } = await supabase.from('scratch_cards')
      .select('id, code, created_at').eq('source_order_id', id).order('created_at', { ascending: true }).order('id', { ascending: true });
    const first = (all || []).find((c) => isCashback(c));
    if (first && first.id !== mine.id) {
      await supabase.from('scratch_cards').delete().eq('id', mine.id).eq('status', 'scratched');
      return { card: first, created: false, reason: 'already_exists' };
    }
  } catch (e) { console.warn('[cashback] duplicate check:', e.message); }

  console.log(`[cashback] 💰 ${mine.code} ₹${rupees} for ${id} (paid ₹${Math.round(paid / 100)})`);
  return { card: mine, created: true, rupees };
}

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);

/**
 * The customer's cashback, for checkout: usable now and still waiting for
 * delivery. Matched on the mobile number AND (when the card has one) the
 * email, so a phone number alone does not hand out someone's code.
 */
async function cashbackFor(supabase, { phone, email }, deps = {}) {
  const t = last10(phone);
  if (!supabase || t.length !== 10) return { ready: [], waiting: [] };
  const { data, error } = await supabase.from('scratch_cards')
    .select('code, value_paise, min_subtotal_paise, status, expires_at, source_order_id, customer_email, customer_phone, created_at')
    .in('customer_phone', [t, `91${t}`, `+91${t}`, `0${t}`]).eq('status', 'scratched')
    .like('code', `${CODE_PREFIX}%`).order('created_at', { ascending: true }).limit(20);
  if (error || !data) return { ready: [], waiting: [] };
  const mail = String(email || '').trim().toLowerCase();
  const now = deps.now ? deps.now() : Date.now();
  const block = deps.rewardCardBlock || require('./scratch-cards').rewardCardBlock;
  const ready = [];
  const waiting = [];
  for (const c of data) {
    if (!isCashback(c)) continue;
    if (c.customer_email && String(c.customer_email).trim().toLowerCase() !== mail) continue;
    if (c.expires_at && Date.parse(c.expires_at) < now) continue;
    const b = await block(supabase, c);
    const item = { code: c.code, value: Math.round(c.value_paise / 100), expires_at: c.expires_at, order: String(c.source_order_id || '').slice(-5) };
    if (!b) ready.push(item);
    else if (b.reason === 'not_unlocked') waiting.push({ value: item.value, order: item.order });
  }
  ready.sort((a, b) => b.value - a.value);
  return { ready, waiting };
}

/**
 * The order that earned a reward (cashback, or an old scratch card) is being
 * returned (owner, 17 Dec 2026: no keeping the offer without keeping the
 * order). Called by request-return before the refund amount is saved:
 *   - reward already spent on another order -> deducted from this refund
 *     (the share of the order being returned; all of it for a full return);
 *   - not spent yet -> cancelled (full return) or cut down by that share.
 * A code held by a payment that was never finished is freed first, so it
 * counts as not spent. Never deducts the whole refund (keeps ₹1+).
 * Returns { deduct_paise, note, cards: [{ code, action, paise }] }.
 */
async function settleRewardOnReturn(supabase, order, refundPaise, deps = {}) {
  const id = order && order.razorpay_order_id;
  const out = { deduct_paise: 0, note: '', cards: [] };
  if (!supabase || !id || !(refundPaise > 0)) return out;
  const { data, error } = await supabase.from('scratch_cards')
    .select('id, code, value_paise, min_subtotal_paise, status, redeemed_order_id, redeemed_at')
    .eq('source_order_id', id);
  if (error || !data) return out;
  const S = require('./scratch-cards');
  const paid = Number(order.amount_paise) || 0;
  const share = paid > 0 ? Math.min(1, refundPaise / paid) : 1;
  const full = share >= 0.98;
  for (const card of data) {
    if (!(isCashback(card) || S.isRewardCard(card))) continue;      // return credit minted FROM this order: not a reward
    const value = Number(card.value_paise) || 0;
    const part = full ? value : Math.round((value * share) / 100) * 100;
    if (card.status === 'redeemed') Object.assign(card, await (deps.freeIfAbandoned || S.freeIfAbandoned)(supabase, card, deps));
    if (card.status === 'redeemed') {
      out.deduct_paise += part;
      out.cards.push({ code: card.code, action: 'deducted', paise: part, used_on: card.redeemed_order_id });
    } else if (card.status === 'scratched' || card.status === 'unscratched') {
      const left = value - part;
      const upd = full || left < 100
        ? { status: 'expired', expires_at: new Date().toISOString() }
        : { value_paise: left, ...(Number(card.min_subtotal_paise) === value ? { min_subtotal_paise: left } : {}) };
      const { error: e2 } = await supabase.from('scratch_cards').update(upd).eq('id', card.id).eq('status', card.status);
      if (!e2) out.cards.push({ code: card.code, action: upd.status ? 'cancelled' : 'reduced', paise: part });
    }
  }
  out.deduct_paise = Math.min(out.deduct_paise, Math.max(0, refundPaise - 100));
  const rs = (p) => `₹${Math.round(p / 100)}`;
  const kind = (c) => (isCashbackCode(c.code) ? 'cashback' : 'scratch card');
  const used = out.cards.filter((c) => c.action === 'deducted');
  if (used.length) out.note = `${rs(out.deduct_paise)} ${used.map(kind).join(' + ')} earned on this order and already used is deducted from the refund.`;
  else if (out.cards.length) out.note = `The ${out.cards.map(kind).join(' + ')} earned on this order is ${out.cards.every((c) => c.action === 'cancelled') ? 'cancelled' : 'reduced'}.`;
  return out;
}

module.exports = {
  settleRewardOnReturn,
  cashbackRupees, isCashback, isCashbackCode, mintCashback, cashbackFor,
  readOffer, saveOffer, offerSummary, hash32,
  SETTING_KEY, CODE_PREFIX, MIN_RUPEES, MAX_RUPEES, CAP_SHARE, VALIDITY_DAYS, TIERS,
};

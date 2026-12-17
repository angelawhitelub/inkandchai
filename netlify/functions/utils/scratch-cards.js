/**
 * Scratch card generation utility.
 * Called after a prepaid order is marked 'paid' (Razorpay or PhonePe).
 * Idempotent: skips if a card already exists for this source_order_id.
 *
 * Reward distribution (weighted random):
 *   60% → ₹30 off
 *   25% → ₹50 off
 *   10% → ₹75 off
 *    4% → ₹100 off
 *    1% → ₹200 off  (BIG WIN)
 * Avg payout ≈ ₹45 per card.
 */

const REWARDS = [
  { weight: 60, value_paise: 3000  },  // ₹30
  { weight: 25, value_paise: 5000  },  // ₹50
  { weight: 10, value_paise: 7500  },  // ₹75
  { weight:  4, value_paise: 10000 },  // ₹100
  { weight:  1, value_paise: 20000 },  // ₹200
];

const VALIDITY_DAYS = 30;
const MIN_SUBTOTAL_PAISE = 39900;  // ₹399

function pickReward() {
  const total = REWARDS.reduce((s, r) => s + r.weight, 0);
  let n = Math.random() * total;
  for (const r of REWARDS) {
    if (n < r.weight) return r;
    n -= r.weight;
  }
  return REWARDS[0];
}

function generateCode() {
  // 7 chars from unambiguous alphabet (no 0/O/1/I/L)
  const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 7; i++) {
    code += ALPHA[Math.floor(Math.random() * ALPHA.length)];
  }
  return `SCRATCH-${code}`;
}

/**
 * The reward for a successfully-paid (full prepaid) order. Since 17 Dec 2026
 * this is ₹10–₹50 cashback store credit (utils/cashback); the old reward
 * scratch card below only comes back when the admin switches cashback off.
 * Returns { card, created: true } on success, { card: null, created: false, reason } if skipped.
 */
async function generateCardForOrder(supabase, order, deps = {}) {
  if (!order || !order.razorpay_order_id) {
    return { card: null, created: false, reason: 'no_order' };
  }

  // Only for fully-paid orders (skip COD, partial COD)
  if (order.status !== 'paid') {
    return { card: null, created: false, reason: 'not_paid' };
  }

  const cashback = require('./cashback');
  if ((await cashback.readOffer(deps)).on) return cashback.mintCashback(supabase, order, deps);

  const sourceOrderId = order.razorpay_order_id;

  // Idempotency: skip if a card already exists for this order
  const { data: existing } = await supabase
    .from('scratch_cards')
    .select('id')
    .eq('source_order_id', sourceOrderId)
    .maybeSingle();
  if (existing) {
    return { card: null, created: false, reason: 'already_exists' };
  }

  // Pick a reward, generate a unique code (retry up to 5 times on collision)
  const reward = pickReward();
  let code = generateCode();
  for (let i = 0; i < 5; i++) {
    const { data: collide } = await supabase
      .from('scratch_cards').select('id').eq('code', code).maybeSingle();
    if (!collide) break;
    code = generateCode();
  }

  const expires = new Date(Date.now() + VALIDITY_DAYS * 24 * 60 * 60 * 1000);

  const { data: card, error } = await supabase.from('scratch_cards').insert({
    code,
    customer_phone:    order.customer_phone || null,
    customer_email:    order.customer_email || null,
    customer_name:     order.customer_name  || null,
    value_paise:       reward.value_paise,
    min_subtotal_paise: MIN_SUBTOTAL_PAISE,
    status:            'unscratched',
    source_order_id:   sourceOrderId,
    expires_at:        expires.toISOString(),
  }).select().single();

  if (error) {
    console.error('[ScratchCard] Create failed:', error.message);
    return { card: null, created: false, reason: 'db_error', error: error.message };
  }

  console.log(`[ScratchCard] ✨ Created ${code} (₹${reward.value_paise/100}) for ${sourceOrderId}`);
  return { card, created: true };
}

/**
 * Mark a scratch card redeemed once an order successfully pays.
 * Idempotent — safe to call multiple times for the same order/code.
 */
async function redeemScratchCardForOrder(supabase, code, orderId) {
  if (!code) return { redeemed: false, reason: 'no_code' };
  const normalized = String(code).toUpperCase().trim();
  if (!normalized.startsWith('SCRATCH-')) return { redeemed: false, reason: 'not_scratch_code' };

  const { data: card } = await supabase
    .from('scratch_cards').select('*').eq('code', normalized).maybeSingle();
  if (!card) return { redeemed: false, reason: 'not_found' };

  // Already redeemed for THIS order — idempotent success
  if (card.status === 'redeemed' && card.redeemed_order_id === orderId) {
    return { redeemed: true, idempotent: true };
  }
  if (card.status === 'redeemed') return { redeemed: false, reason: 'already_redeemed_elsewhere' };
  if (card.status !== 'scratched') return { redeemed: false, reason: 'not_scratched' };

  const { error } = await supabase
    .from('scratch_cards')
    .update({
      status: 'redeemed',
      redeemed_at: new Date().toISOString(),
      redeemed_order_id: orderId,
    })
    .eq('id', card.id);
  if (error) {
    console.error('[ScratchCard] redeem failed:', error.message);
    return { redeemed: false, reason: 'db_error', error: error.message };
  }

  console.log(`[ScratchCard] 💰 Redeemed ${normalized} (₹${card.value_paise/100}) on ${orderId}`);
  return { redeemed: true, value_paise: card.value_paise };
}

/**
 * Atomically claim a scratch card at order-creation time.
 *
 * The previous flow validated `status='scratched'` at create-order and only
 * transitioned to `redeemed` after payment success. The window between those
 * two events let the same card be applied to N parallel carts — every order
 * paid out the discount, only one `redeem` call won.
 *
 * Now we transition `scratched -> redeemed` inside the same SQL UPDATE that
 * checks the status, using a `WHERE status='scratched'` predicate that
 * Postgres serialises via row-level lock. If two concurrent claims race, one
 * sees `affected_rows=1`, the other sees `0` and gets its discount dropped.
 *
 * `identifier` is whatever order id we have at this stage — typically the
 * Razorpay order id (we don't have the IC- display id until verify-payment).
 * Returns { claimed: bool, value_paise }.
 */
async function claimScratchCardForOrder(supabase, code, identifier) {
  if (!code) return { claimed: false, reason: 'no_code' };
  const normalized = String(code).toUpperCase().trim();
  if (!normalized.startsWith('SCRATCH-')) return { claimed: false, reason: 'not_scratch_code' };

  const { data: card } = await supabase
    .from('scratch_cards').select('id, code, value_paise, min_subtotal_paise, status, redeemed_order_id, expires_at, source_order_id')
    .eq('code', normalized).maybeSingle();
  if (!card)                                      return { claimed: false, reason: 'not_found' };
  if (card.status === 'redeemed' && card.redeemed_order_id !== identifier) {
    Object.assign(card, await freeIfAbandoned(supabase, card));
  }
  if (card.status === 'scratched') {
    const block = await rewardCardBlock(supabase, card);
    if (block) return { claimed: false, reason: block.reason };
  }
  if (card.expires_at && new Date(card.expires_at) < new Date()) return { claimed: false, reason: 'expired' };
  // Already claimed for the SAME order — idempotent (e.g. a retried create-order)
  if (card.status === 'redeemed' && card.redeemed_order_id === identifier) {
    return { claimed: true, value_paise: card.value_paise, idempotent: true };
  }
  if (card.status !== 'scratched') return { claimed: false, reason: 'already_used' };

  // The race-safe step: only transition the row if it's still scratched.
  const { data: updated, error } = await supabase
    .from('scratch_cards')
    .update({
      status: 'redeemed',
      redeemed_at: new Date().toISOString(),
      redeemed_order_id: identifier,
    })
    .eq('id', card.id)
    .eq('status', 'scratched')
    .select('id, value_paise');
  if (error) {
    console.error('[ScratchCard] claim failed:', error.message);
    return { claimed: false, reason: 'db_error', error: error.message };
  }
  if (!updated || !updated.length) {
    // Another concurrent order won the row.
    return { claimed: false, reason: 'race_lost' };
  }
  return { claimed: true, value_paise: updated[0].value_paise };
}

/**
 * A reward card (won by scratching after a prepaid order) as opposed to the
 * store-credit codes utils/return-refund.js mints under the same SCRATCH-
 * prefix. Credit is minted with min_subtotal = its own value; a reward card's
 * minimum (₹399) is always above its value (₹30–₹200). Credit comes FROM a
 * refunded order by design, so only reward cards are tied to their order.
 */
/**
 * Store credit on a Cash on Delivery order (owner, 16 Nov 2026: a customer's
 * ₹578 refund credit showed as applied at checkout, but the COD order ignored
 * it and asked ₹784 on delivery). Only store credit: a reward card stays a
 * Pay Now reward. Returns { ok, card } or { ok:false, error } to show the
 * customer; never claims anything.
 */
async function storeCreditCheck(supabase, code, subtotalRupees) {
  const normalized = String(code || '').toUpperCase().trim();
  if (!normalized.startsWith('SCRATCH-')) return { ok: false, skip: true };
  const { data: card, error } = await supabase.from('scratch_cards')
    .select('id, code, value_paise, min_subtotal_paise, status, redeemed_order_id, expires_at, source_order_id')
    .eq('code', normalized).maybeSingle();
  if (error) return { ok: false, error: 'We could not check your store credit just now. Please try again in a minute.' };
  if (!card) return { ok: false, error: `${normalized} is not a valid code. Remove it to place the order without it.` };
  if (card.status === 'redeemed') Object.assign(card, await freeIfAbandoned(supabase, card));
  if (isRewardCard(card)) return { ok: false, error: 'Scratch card rewards work on Pay Now orders only. Remove the code to place this order as Cash on Delivery, or choose Pay Now to use it.', code: 'reward_card_cod' };
  if (card.expires_at && new Date(card.expires_at) < new Date()) return { ok: false, error: `${normalized} has expired.` };
  if (card.status === 'scratched' && isCashback(card)) {
    const block = await rewardCardBlock(supabase, card);
    if (block) return { ok: false, error: block.message, code: block.reason };
  }
  if (card.status !== 'scratched') return { ok: false, error: `${normalized} has already been used.`, code: 'already_used', card };
  if (Number(subtotalRupees) * 100 < Number(card.min_subtotal_paise || 0)) {
    const short = Math.ceil(Number(card.min_subtotal_paise) / 100 - Number(subtotalRupees));
    return { ok: false, error: `Add ₹${short.toLocaleString('en-IN')} more to use this store credit.`, code: 'min_subtotal' };
  }
  return { ok: true, card };
}

/**
 * An order was cancelled: store credit used on it goes back to the customer,
 * usable again. Reward cards are not returned (a reward is for a purchase that
 * stands). Matched on every id the claim may carry. Returns the codes freed.
 */
async function releaseStoreCreditForOrder(supabase, order) {
  const ids = [order && order.razorpay_order_id, order && order.id, order && order.razorpay_order_ref]
    .filter(Boolean).map(String);
  if (!supabase || !ids.length) return [];
  const { data, error } = await supabase.from('scratch_cards')
    .select('id, code, value_paise, min_subtotal_paise, redeemed_order_id')
    .eq('status', 'redeemed').in('redeemed_order_id', ids);
  if (error || !data) return [];
  const freed = [];
  for (const card of data) {
    if (isRewardCard(card)) continue;
    const { data: done } = await supabase.from('scratch_cards')
      .update({ status: 'scratched', redeemed_at: null, redeemed_order_id: null })
      .eq('id', card.id).eq('status', 'redeemed').in('redeemed_order_id', ids).select('id');
    if (done && done.length) freed.push(card.code);
  }
  return freed;
}

function isRewardCard(card) {
  return !!card && Number(card.min_subtotal_paise) !== Number(card.value_paise);
}

/** Prepaid cashback (utils/cashback): store credit, but tied to the order that earned it. */
function isCashback(card) {
  return require('./cashback').isCashback(card);
}

/**
 * Owner, 8 Nov 2026: a reward card is earned by a purchase that stands. A
 * customer paid ₹439, won ₹75, cancelled for a full refund and could still
 * reorder at ₹364. True when the card's earning order exists and no longer
 * counts as sold (cancelled, refunded, failed, RTO, returned...). A missing
 * order or a read error is not held against the customer.
 */
async function earningOrderStatus(supabase, card) {
  if (!(isRewardCard(card) || isCashback(card)) || !card.source_order_id) return null;
  try {
    const { data, error } = await supabase
      .from('orders').select('status').eq('razorpay_order_id', card.source_order_id).maybeSingle();
    if (error || !data) return null;
    return String(data.status || '').toLowerCase();
  } catch (err) {
    console.warn('[ScratchCard] earning-order check:', err.message);
    return null;
  }
}

async function earningOrderGone(supabase, card) {
  const status = await earningOrderStatus(supabase, card);
  if (status === null) return false;
  const { SOLD_STATUSES } = require('./lifetime-sales');
  return !SOLD_STATUSES.includes(status);
}

// Owner's rule, 8 Nov 2026: a won card is usable only once the order that won
// it has shipped. Used straight away, the earning order could still be
// cancelled for a full refund after the discount was spent -- which today's
// cancel check above cannot see coming.
// Owner, 17 Dec 2026 ("many customers will try to place another order and
// cancel the previous order to claim the offer"): every reward -- cashback and
// the old scratch cards -- now waits for DELIVERY. "Shipped" still let someone
// spend it and then refuse the parcel (RTO) for a full prepaid refund. A return
// after delivery is settled in utils/cashback settleRewardOnReturn.
const SHIPPED_STATUSES = ['shipped', 'in_transit', 'out_for_delivery', 'delivered'];
const UNLOCK_STATUSES = ['delivered'];

/**
 * Why a card cannot be spent yet, or null when it can. Store credit and cards
 * whose order cannot be read are never held back.
 *   { reason: 'order_cancelled' | 'not_unlocked', message }
 */
async function rewardCardBlock(supabase, card) {
  const status = await earningOrderStatus(supabase, card);
  if (status === null && isCashback(card) && card.source_order_id) {
    // Cashback only exists because its order did: unreadable = wait, not free.
    return { reason: 'not_unlocked', message: `We couldn't check order ${String(card.source_order_id).slice(-5)} just now. Please try again in a minute.` };
  }
  if (status === null) return null;
  const { SOLD_STATUSES } = require('./lifetime-sales');
  if (isCashback(card)) {
    // Cashback (owner, 17 Dec 2026): usable once the earning order is delivered.
    const rs = Math.round(Number(card.value_paise || 0) / 100);
    const ref = String(card.source_order_id || '').slice(-5);
    if (!SOLD_STATUSES.includes(status)) {
      return { reason: 'order_cancelled', message: `This ₹${rs} cashback ended because order ${ref} was cancelled, refunded or returned.` };
    }
    if (!UNLOCK_STATUSES.includes(status)) {
      return { reason: 'not_unlocked', message: `Your ₹${rs} cashback unlocks once order ${ref} is delivered. Use it on your next order after that.` };
    }
    return null;
  }
  if (!SOLD_STATUSES.includes(status)) {
    return { reason: 'order_cancelled', message: 'This scratch card was cancelled along with the order that won it.' };
  }
  if (!UNLOCK_STATUSES.includes(status)) {
    return { reason: 'not_unlocked', message: `This scratch card unlocks once order ${card.source_order_id} is delivered — use it on your next order after that.` };
  }
  return null;
}

/**
 * A code is marked used the moment checkout opens the payment (create-order /
 * phonepe-create-order claim it), so a payment the customer never finished
 * left it "used" for good: SCRATCH-J3R2P (₹619 return credit) was stuck on an
 * unpaid Razorpay order. With cashback offered at checkout by itself that
 * would happen daily. After ABANDON_MIN, a claim whose order never got paid is
 * undone. Returns the card fields to merge ({} when it stays used).
 *   provisional_*  create-order failed before Razorpay answered
 *   order_*        Razorpay order: asked Razorpay; anything but "paid" is abandoned
 *   IC-*           our order: no row, or still pending / failed payment
 * Any doubt (API or DB error) keeps it used.
 */
const ABANDON_MIN = 45;
const UNPAID_STATUSES = ['pending_phonepe', 'pending_partial_phonepe', 'pending', 'pending_payment', 'payment_pending', 'payment_failed', 'failed', 'abandoned', 'created'];
async function claimAbandoned(supabase, card, deps = {}) {
  const rid = String(card.redeemed_order_id || '');
  const at = Date.parse(card.redeemed_at || '');
  const now = deps.now ? deps.now() : Date.now();
  if (!rid || !Number.isFinite(at) || now - at < ABANDON_MIN * 60e3) return false;
  if (rid.startsWith('provisional_')) return true;
  if (rid.startsWith('order_')) {
    try {
      const status = deps.razorpayOrderStatus ? await deps.razorpayOrderStatus(rid) : await razorpayOrderStatus(rid);
      return !!status && status !== 'paid';
    } catch (e) { console.warn('[ScratchCard] razorpay order check:', e.message); return false; }
  }
  try {
    const { data, error } = await supabase.from('orders').select('status').eq('razorpay_order_id', rid).maybeSingle();
    if (error) return false;
    if (!data) return true;
    return UNPAID_STATUSES.includes(String(data.status || '').toLowerCase());
  } catch { return false; }
}
async function razorpayOrderStatus(id) {
  const keyId = process.env.RAZORPAY_KEY_ID, keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) return null;
  const res = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` },
  });
  if (!res.ok) return null;
  return String((await res.json()).status || '');
}
async function freeIfAbandoned(supabase, card, deps = {}) {
  if (!card || card.status !== 'redeemed') return {};
  let full = card;
  if (!('redeemed_at' in card)) {
    const { data } = await supabase.from('scratch_cards').select('redeemed_at').eq('id', card.id).maybeSingle();
    full = { ...card, redeemed_at: data && data.redeemed_at };
  }
  if (!(await claimAbandoned(supabase, full, deps))) return {};
  const { data: done } = await supabase.from('scratch_cards')
    .update({ status: 'scratched', redeemed_at: null, redeemed_order_id: null })
    .eq('id', card.id).eq('status', 'redeemed').eq('redeemed_order_id', card.redeemed_order_id).select('id');
  if (!done || !done.length) return {};
  console.log(`[ScratchCard] ↩️ ${card.code || card.id} freed: payment for ${card.redeemed_order_id} was never completed`);
  return { status: 'scratched', redeemed_at: null, redeemed_order_id: null };
}

module.exports = {
  freeIfAbandoned, claimAbandoned, ABANDON_MIN, UNLOCK_STATUSES,
  storeCreditCheck, releaseStoreCreditForOrder,
  generateCardForOrder, redeemScratchCardForOrder, claimScratchCardForOrder,
  isRewardCard, isCashback, earningOrderGone, rewardCardBlock, SHIPPED_STATUSES, MIN_SUBTOTAL_PAISE, VALIDITY_DAYS,
};

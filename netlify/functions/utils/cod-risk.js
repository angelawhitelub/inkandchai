/**
 * COD risk gate — block Cash on Delivery (and partial-COD) for customers who
 * previously REFUSED a cash-on-delivery parcel (it went RTO = Return To Origin).
 * They never paid and never accepted the box, so we only let them order again
 * with full prepaid (Razorpay / PhonePe).
 *
 * A past order counts against a customer when BOTH are true:
 *   • status = 'rto'  (courier returned it to us), and
 *   • it had a cash-on-delivery component:
 *       - pure COD      → no razorpay_payment_id, OR
 *       - partial COD   → cart_items[0]._payment.mode === 'partial_cod'
 *   (Fully-prepaid RTOs are excluded — that customer already paid and was
 *    refunded, so they aren't a cash-refusal risk.)
 *
 * Not counted (owner, 29 Dec 2026): a return where the courier never really tried
 * -- the customer told us nobody came, or the courier's own scans say so
 * (utils/returned-address, read nightly).
 *
 * Customers are matched by phone (last 10 digits) OR the email used at checkout.
 * Read-only; never throws — on any error it fails OPEN (does not block) so a
 * transient DB hiccup can never stop a legitimate customer from checking out.
 */

function last10(s) { return String(s || '').replace(/\D/g, '').slice(-10); }

async function codBlockedForCustomer(supabase, { phone, email } = {}, deps = {}) {
  const l10 = last10(phone);
  const em  = String(email || '').trim().toLowerCase();

  const ors = [];
  if (l10.length === 10) ors.push(`customer_phone.ilike.%${l10}`);
  if (em && /^[^\s,]+@[^\s,]+$/.test(em)) ors.push(`customer_email.ilike.${em}`);
  if (!ors.length) return { blocked: false, rtoCount: 0 };

  try {
    const { data, error } = await supabase
      .from('orders')
      .select('razorpay_order_id, razorpay_payment_id, cart_items, created_at')
      .eq('status', 'rto')
      .or(ors.join(','))
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) { console.error('[cod-risk] query error (failing open):', error.message); return { blocked: false, rtoCount: 0, error: error.message }; }

    const cleared = (data || []).length ? await (deps.courierFaultIds || require('./returned-address').courierFaultIds)() : new Set();
    const codRtos = (data || []).filter(o => {
      if (cleared.has(o.razorpay_order_id)) return false;
      const paid    = o.razorpay_payment_id;                                        // fully/partly paid online
      const partial = Array.isArray(o.cart_items) && o.cart_items[0]?._payment?.mode === 'partial_cod';
      return !paid || partial;   // had a cash-on-delivery component they refused
    });

    return {
      blocked:  codRtos.length > 0,
      rtoCount: codRtos.length,
      lastOrderId: codRtos[0]?.razorpay_order_id || null,
    };
  } catch (e) {
    console.error('[cod-risk] exception (failing open):', e.message);
    return { blocked: false, rtoCount: 0, error: e.message };
  }
}

// ── Owner rules, 29 Nov 2026 ─────────────────────────────────────────────────
// IC-20261127-LAYHA: 19 copies of one book on COD for ₹13,851, the latest of
// several bulk COD orders from one number (x17, x19, x25 of a title). Owner:
// "block this order from ordering further cod orders" and "if any qty is more
// than 10 for any product or a order disable cod automatically".

/** More than this many copies of one book, or in the whole order, = no COD. */
const COD_MAX_COPIES = 10;

/** Pure: the bulk rule. Cart lines carry `qty` (pricing.resolveCartPrices). */
function bulkCod(cart) {
  const lines = Array.isArray(cart) ? cart.filter(Boolean) : [];
  const qtyOf = (i) => Math.max(1, Math.floor(Number(i.qty ?? i.quantity) || 1));
  const big = lines.find((i) => qtyOf(i) > COD_MAX_COPIES);
  const total = lines.reduce((n, i) => n + qtyOf(i), 0);
  if (!big && total <= COD_MAX_COPIES) return { blocked: false, copies: total };
  return { blocked: true, copies: total, title: big ? String(big.title || big.name || '') : '', line_qty: big ? qtyOf(big) : 0 };
}

const COD_BULK_MESSAGE =
  `Cash on Delivery isn’t available for orders of more than ${COD_MAX_COPIES} copies of a book, or more than ${COD_MAX_COPIES} books in one order. `
  + 'Please place this order with online payment (UPI / card / net-banking) — it’s quick and fully secure.';

const COD_MANUAL_MESSAGE =
  'Cash on Delivery isn’t available for this phone/email. '
  + 'Please place this order with online payment (UPI / card / net-banking) — it’s quick and fully secure.';

const COD_IP_MESSAGE =
  'Cash on Delivery isn’t available for this order. '
  + 'Please place it with online payment (UPI / card / net-banking) — it’s quick and fully secure.';

/** The owner's COD blocklist (admin-cod-block), KV catalog `cod-blocklist`. */
const BLOCKLIST_KEY = 'cod-blocklist';
async function readBlocklist(store) {
  try {
    const s = store || require('@netlify/blobs').getStore('catalog');
    const v = await s.get(BLOCKLIST_KEY, { type: 'json' });
    return Array.isArray(v && v.entries) ? v.entries : [];
  } catch (e) {
    console.error('[cod-risk] blocklist read failed (failing open):', e.message);
    return [];
  }
}

// An IP block lasts this long: mobile networks share and re-use addresses
// (CGNAT), so an old one may belong to someone else by now.
const IP_BLOCK_DAYS = 30;

/** Pure: is this entry's IP block on `ip` still in force? */
function ipHit(e, ip, now = Date.now()) {
  if (!ip || !e || !Array.isArray(e.ips)) return false;
  return e.ips.some((x) => x && x.ip === ip && now - Date.parse(x.at || 0) < IP_BLOCK_DAYS * 86400e3);
}

/** Pure: the blocklist entry matching this phone (last 10), email or (recent) IP, or null. */
function blocklistMatch(entries, { phone, email, ip } = {}, now = Date.now()) {
  const l10 = last10(phone);
  const em = String(email || '').trim().toLowerCase();
  const addr = String(ip || '').trim().toLowerCase();
  return (entries || []).find((e) => e && ((l10.length === 10 && e.phone === l10) || (em && e.email && e.email === em))) 
    || (addr && (entries || []).find((e) => ipHit(e, addr, now))) || null;
}

/**
 * Every COD rule for one order, cheapest first: bulk copies, the owner's
 * blocklist, a refused COD parcel before, the same book ordered again
 * (prepaid only), and for full COD (mode 'cod') a fake / missing address or
 * a short one (partial_ok: true -- partial COD stays open).
 * { blocked, code, message, ... }.
 * Fails open on any read error, like codBlockedForCustomer.
 */
async function codGate(supabase, { cart, phone, email, ip, address, name, mode = 'cod' } = {}, deps = {}) {
  const bulk = bulkCod(cart);
  if (bulk.blocked) return { blocked: true, code: 'cod_bulk', message: COD_BULK_MESSAGE, ...bulk };
  const entries = await readBlocklist(deps.store);
  const hit = blocklistMatch(entries, { phone, email });
  if (hit) return { blocked: true, code: 'cod_blocked_manual', message: COD_MANUAL_MESSAGE };
  if (blocklistMatch(entries, { ip }, deps.now)) return { blocked: true, code: 'cod_blocked_ip', message: COD_IP_MESSAGE };
  const rto = await (deps.codBlockedForCustomer || codBlockedForCustomer)(supabase, { phone, email }, deps);
  if (rto.blocked) return { blocked: true, code: 'cod_blocked_rto', message: COD_BLOCKED_MESSAGE, rtoCount: rto.rtoCount };
  // The same book again from this phone/email within DUPLICATE_WINDOW_H:
  // online payment only, no COD and no partial COD (owner, 17 Dec 2026).
  const d = await duplicateCod(supabase, { cart, phone, email, now: deps.now }, deps);
  if (d.duplicate) return { blocked: true, code: 'cod_duplicate', message: COD_DUPLICATE_MESSAGE, titles: d.titles, hours: d.hours };
  // Full COD only: a fake or missing address, or one a COD parcel already came
  // back from (utils/cod-fake-address, owner, 29 Dec 2026), then a short one with no house number (utils/cod-weak-address).
  if (mode === 'cod' && address) {
    const f = await (deps.fakeAddressGate || require('./cod-fake-address').fakeAddressGate)(supabase, { cart, phone, address, name }, deps);
    if (f.blocked) return f;
    const w = await (deps.weakAddressGate || require('./cod-weak-address').weakAddressGate)(supabase, { cart, phone, address }, deps);
    if (w.blocked) return w;
  }
  return { blocked: false };
}

// ── Owner rule, 17 Dec 2026 ──────────────────────────────────────────────────
// "if a customer tries to place a duplicate order only prepaid should be
// allowed. block cod if duplicate order is being tried to place". Same window
// as the duplicate hold (utils/duplicate-orders, 72 h). A delivered earlier
// order is a re-buy, not a duplicate. Fails open on any read error.
const DUPLICATE_WINDOW_H = 72;
const COD_DUPLICATE_MESSAGE =
  'You already have an order for this book from this mobile number or email. '
  + 'Another order for the same book can only be paid online (UPI / card / net-banking). '
  + 'If you wanted to change your earlier order, please message us on WhatsApp instead.';

async function duplicateCod(supabase, { cart, phone, email, now }, deps = {}) {
  if (deps.findDuplicate === undefined && !supabase) return { duplicate: false };
  try {
    return await (deps.findDuplicate || require('./duplicate-check').findDuplicate)(supabase, {
      cart, phone, email, now: now || Date.now(), windowH: DUPLICATE_WINDOW_H, skipDelivered: true,
    });
  } catch (e) {
    console.error('[cod-risk] duplicate check failed (failing open):', e.message);
    return { duplicate: false };
  }
}

// Shared customer-facing copy so every surface says the same thing.
const COD_BLOCKED_MESSAGE =
  'Cash on Delivery isn’t available for this phone/email because a previous COD order came back undelivered. ' +
  'Please place this order with online payment (UPI / card / net-banking) — it’s quick and fully secure.';

module.exports = {
  codBlockedForCustomer, COD_BLOCKED_MESSAGE, last10,
  codGate, bulkCod, blocklistMatch, readBlocklist, BLOCKLIST_KEY, COD_MAX_COPIES, COD_BULK_MESSAGE, COD_MANUAL_MESSAGE,
  COD_IP_MESSAGE, IP_BLOCK_DAYS, ipHit, COD_DUPLICATE_MESSAGE, DUPLICATE_WINDOW_H,
};

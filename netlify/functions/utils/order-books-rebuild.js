/**
 * Rebuild an order's cart_items from an admin-typed "Title ×qty" list.
 *
 * Unit prices come from the CATALOGUE — the same lookup the WhatsApp bot
 * prices with. An earlier version divided the order total by the unit count
 * instead, so marking a ₹201 order as "×3" invented a ₹67 book and left the
 * courier collecting ₹201 for three of them. Splitting the total survives
 * only as a last resort, for a title the catalogue cannot match at all.
 *
 * Repricing the basket changes what the courier must collect, so the order
 * total follows — but ONLY where no money has moved yet. On a prepaid or
 * part-paid order the amount is what the customer actually paid and is not
 * ours to rewrite; the caller gets a warning to settle by hand instead.
 *
 * The edit form always sends the books field, prefilled, so an address-only
 * edit arrives here too. A list identical to the saved one is left alone, and
 * a rebuilt line keeps the fields of the line it replaces. Rebuilding from
 * title/qty/price alone once dropped cart_items[0]._payment from a partial-COD
 * order (IC-CW-20261001-Y830C): its ₹395 balance became 0 and the panel push
 * was refused with "amount must be greater than 0".
 */

const { shippingMode } = require('./free-delivery');

const SHIPPING_RS = 40;
const FREE_SHIPPING_OVER_RS = 499;   // the COD rule

/**
 * Paid in full online: the limit for free delivery has moved (utils/free-delivery),
 * so for a paid order the old list's own prices say whether it paid the ₹40.
 */
function deliveryRs(order, existing, subtotalRs, totalRs) {
  const mode = existing[0]?._payment?.mode || (Number(order.advance_paid_paise || 0) > 0 ? 'partial_cod' : '');
  const prepaid = Boolean(order.razorpay_payment_id) || String(order.status || '') === 'paid';
  if (prepaid && shippingMode(mode || 'prepaid') === 'prepaid') {
    const before = existing.reduce((s, i) => s + (Number(i && i.price) || 0) * (Number(i && i.qty) || 1), 0);
    return Math.abs(before + SHIPPING_RS - totalRs) < 1 ? SHIPPING_RS : 0;
  }
  return subtotalRs >= FREE_SHIPPING_OVER_RS ? 0 : SHIPPING_RS;
}

/** The product behind a line, as a website order carries it. */
function listing(hit) {
  if (!hit || !hit.slug) return {};
  const page = `/product/${hit.slug}/`;
  return { id: page, url: page, slug: hit.slug, ...(hit.author ? { author: hit.author } : {}), ...(hit.image ? { img: hit.image } : {}) };
}

/** Statuses and markers that mean money has already changed hands. */
function isSettled(order) {
  return Boolean(order.razorpay_payment_id)
    || Number(order.advance_paid_paise || 0) > 0
    || ['paid', 'partial_cod_pending', 'refunded', 'partially_refunded']
      .includes(String(order.status || ''));
}

/** cart_items → the "Title ×qty" list the edit form prefills. */
function booksListOf(items) {
  return (Array.isArray(items) ? items : [])
    .map((i) => { const t = String(i?.title || '').trim(); return t && Number(i.qty) > 1 ? `${t} ×${i.qty}` : t; })
    .filter(Boolean)
    .join(', ');
}

const sameList = (a, b) => String(a || '').replace(/\s+/g, ' ').trim().toLowerCase()
  === String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * `"Ikigai ×2, Sapiens"` → `[{title, qty, explicitQty}]`. The edit form sends
 * one entry per book, with the slug of a listing picked from its suggestions.
 */
function parseBooksList(raw) {
  if (Array.isArray(raw)) {
    return raw.slice(0, 60).map((l) => ({
      title: String((l && l.title) || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      qty: Math.min(999, Math.max(1, Math.floor(Number(l && l.qty) || 1))),
      explicitQty: true,
      ...(l && l.slug ? { slug: String(l.slug).slice(0, 200) } : {}),
    })).filter((l) => l.title);
  }
  return String(raw || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^(.*?)\s*[x×✕✖]\s*(\d{1,3})$/i);   // "Title ×3"
      if (m && Number(m[2]) > 0) return { title: m[1].trim(), qty: Number(m[2]), explicitQty: true };
      return { title: part, qty: 1, explicitQty: false };
    })
    .filter((l) => l.title);
}

/**
 * @param {string} raw          the admin's comma-separated list
 * @param {object} order        the order row (cart_items, amount_paise, status, …)
 * @param {Function} lookupBook async (title) => {title, price} | null
 * @returns {Promise<{cartItems, amountPaise: number|null, repriced, warning, unpriced, unchanged}>}
 *   `amountPaise` is null when the total must not be touched. `unchanged`
 *   means the list matches the saved one and cart_items must not be written.
 */
async function rebuildOrderBooks(raw, order, lookupBook) {
  const existing = Array.isArray(order.cart_items) ? order.cart_items : [];
  const listOf = (lines) => lines.map((l) => (l.qty > 1 ? `${l.title} ×${l.qty}` : l.title)).join(', ');
  const picked = Array.isArray(raw) && raw.some((l) => l && l.slug);
  if (existing.length && !picked && sameList(Array.isArray(raw) ? listOf(parseBooksList(raw)) : raw, booksListOf(existing))) {
    return { cartItems: existing, amountPaise: null, repriced: null, warning: '', unpriced: [], unchanged: true };
  }
  const parsed = parseBooksList(raw);
  const totalRs = Math.round(Number(order.amount_paise || 0) / 100);
  const totalUnits = parsed.reduce((s, l) => s + l.qty, 0) || 1;
  const perUnit = Math.round(totalRs / totalUnits);

  const unpriced = [], unclear = [];
  const cartItems = [];
  for (const line of parsed) {
    const match = existing.find(
      (i) => String(i.title || '').trim().toLowerCase() === line.title.toLowerCase(),
    );
    let hit = await Promise.resolve(lookupBook(line.title, { ...line, slug: line.slug || match?.slug })).catch(() => null);
    if (hit && (hit.sure === false || hit.removed)) {   // another edition, or only a near match: not guessed
      if (!match) unclear.push(line.title);
      hit = null;
    }

    // Catalogue first, then the price already on a matching line (a typo fix
    // keeps what the customer was actually charged), then the split.
    let price = Number(hit?.price) > 0 ? Number(hit.price) : 0;
    if (!price && (!line.explicitQty || Array.isArray(raw)) && Number(match?.price) > 0) price = Number(match.price);
    if (!price) { price = perUnit; unpriced.push(line.title); }

    // Keep the replaced line's own fields (slug, img, _offer_id, …).
    cartItems.push({
      ...(match || {}),
      ...listing(hit),
      title: hit?.title || line.title,
      qty: line.explicitQty ? line.qty : (Number(match?.qty) || 1),
      price,
    });
  }
  // The order's payment terms ride on the first line, whichever book that is.
  const payment = existing[0]?._payment;
  if (payment && cartItems[0] && !cartItems[0]._payment) cartItems[0]._payment = payment;
  // So does a replacement's link to its original order (reason, photos, the
  // original's id). Renaming the first book once dropped it: IC-R-20261005-9BGKR
  // and nine others lost their original and showed as paid orders.
  const replacement = existing.find((i) => i && i._replacement)?._replacement;
  if (replacement && cartItems[0]) {
    cartItems.forEach((i) => { delete i._replacement; });
    cartItems[0]._replacement = replacement;
  }
  const freeReplacement = Boolean(replacement) || order.source === 'replacement'
    || /^IC-R-/i.test(String(order.razorpay_order_id || ''));

  const subtotalRs = cartItems.reduce((s, i) => s + i.price * i.qty, 0);
  const newTotalRs = subtotalRs + deliveryRs(order, existing, subtotalRs, totalRs);

  let amountPaise = null;
  let repriced = null;
  let warning = '';

  if (freeReplacement) {
    // A replacement ships free: its total is never priced from the catalogue.
  } else if (!isSettled(order) && newTotalRs > 0 && newTotalRs !== totalRs) {
    amountPaise = Math.round(newTotalRs * 100);
    repriced = { from: totalRs, to: newTotalRs };
  } else if (isSettled(order) && newTotalRs !== totalRs) {
    warning = `Books repriced to ₹${newTotalRs} from the catalogue, but this order is already paid `
            + `(₹${totalRs}) so the total was left alone. Refund or collect the difference manually.`;
  }
  if (unpriced.length) {
    warning = `${warning ? `${warning} ` : ''}Not found in the catalogue, priced at ₹${perUnit} each: `
            + `${unpriced.join(', ')}.`
            + (unclear.length ? ' If it is in the shop, open Edit details again and choose it from the suggestions.' : '');
  }

  return { cartItems, amountPaise, repriced, warning, unpriced, unchanged: false };
}

/**
 * The admin typing the order total by hand: the price agreed with the
 * customer for a book the catalogue does not have (4 Nov 2026: bot orders
 * 4VZFO / IMV5L had been quoted a ₹349 placeholder). Only while no money has
 * moved and no courier holds the old COD amount on an AWB.
 * @returns {{amountPaise:number, cartItems:Array, warning:string} | {error:string}}
 */
function setOrderTotal(order, rupees, cartItems) {
  const rs = Math.round(Number(rupees));
  if (!Number.isFinite(rs) || rs <= 0 || rs > 200000) return { error: 'Enter a total between ₹1 and ₹2,00,000.' };
  if (isSettled(order)) return { error: 'This order is paid, so its total is what the customer paid — refund or collect a difference instead.' };
  const awb = String(order.tracking_id || '').trim();
  if (awb) {
    return { error: `Already booked on ${order.courier_name || 'a courier'} (AWB ${awb}), which will collect the old amount. Cancel that AWB first, then change the total.` };
  }
  const items = Array.isArray(cartItems) ? cartItems.map((i) => ({ ...i })) : [];
  // One title: its unit price follows the total, as a bot order's cart does.
  if (items.length === 1) items[0].price = Math.max(1, Math.round(rs / (Number(items[0].qty) || 1)));
  const panel = order.nimbus_pushed_at ? 'NimbusPost' : order.xpressbees_feed_at ? 'XpressBees panel' : order.ithink_pushed_at ? 'iThink' : '';
  return {
    amountPaise: rs * 100,
    cartItems: items,
    warning: panel ? `This order was already sent to the ${panel} with the old amount — update or re-push it there before booking.` : '',
  };
}

module.exports = { rebuildOrderBooks, setOrderTotal, parseBooksList, booksListOf, isSettled, SHIPPING_RS, FREE_SHIPPING_OVER_RS };

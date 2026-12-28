/**
 * Netlify Function: woo-channel
 * GET /wp-json/wc/v3/orders   (and the rest of the WooCommerce REST surface)
 *
 * WHY THIS EXISTS
 * ---------------
 * The requirement was: get the unshipped orders into the XpressBees panel
 * WITHOUT assigning an AWB, so they can be reviewed and booked by hand.
 *
 * The XpressBees shipping API cannot do that. Every version of it -- the old
 * PDF, apidoc_v1.1.5, and the public Postman collection -- exposes exactly two
 * endpoints that create anything, and both say so in their own description:
 *
 *   POST /api/shipments2         "Generate AWB / Tracking Number For Your Order"
 *   POST /api/reverseshipments   "Generate a Reverse AWB / Tracking Number"
 *
 * There is no import. GET /api/orders exists but is undocumented and read-only
 * (POST/PUT/PATCH/DELETE all answer "Unknown method"), and the panel's own
 * Bulk Fulfillment and Webhooks pages still say "will be available soon".
 *
 * But the panel has a SALES CHANNEL importer -- "orders sync automatically
 * every few minutes when a channel is connected and active" -- and one of the
 * eight connectors is WooCommerce, which asks for nothing but a store URL and
 * a consumer key/secret. Orders arriving that way land unfulfilled, with no
 * AWB and no charge, which is precisely the requirement.
 *
 * So this file makes inkandchai.in answer as a WooCommerce store, for exactly
 * the eight read paths XpressBees needs and nothing else. It is a read-only
 * projection of `orders`; it can create, modify and delete nothing.
 *
 * SECURITY
 * --------
 * This endpoint serves customer names, addresses and phone numbers. It is
 * therefore refused unless the request carries the consumer key AND secret,
 * compared with timingSafeEqual. Both WooCommerce auth styles are accepted
 * because clients differ: HTTP Basic (the documented one over HTTPS) and the
 * ?consumer_key=&consumer_secret= query pair.
 *
 * It declares no `Netlify-CDN-Cache-Control`, so the Worker's edge cache never
 * stores it (caching there is opt-in), and edgeCacheKey() already refuses any
 * request carrying Authorization.
 *
 * SCOPE
 * -----
 * WOO_FEED_SINCE bounds how far back the feed reaches. This is deliberate and
 * load-bearing: there are 110 open COD orders going back to 19 June that were
 * excluded from the earlier push on purpose, and an unbounded feed would hand
 * every one of them to XpressBees on the first sync.
 *
 * PAYMENT MODE
 * ------------
 * XpressBees's importer decides COD/prepaid by matching the order's payment
 * title against the channel's "Map Payment Status" boxes, case-sensitively,
 * after lowercasing ours. Anything unmatched is COD. With the prepaid box
 * holding "Prepaid" (as this feed sends it) 133 orders imported COD, 66 of
 * them already paid; with the box holding "Prepaid,prepaid,PREPAID" prepaid
 * imports as prepaid. The box is the fix, and it lives in their panel, not
 * here -- see PREPAID_TITLE for the four-probe measurement.
 *
 * WOO_FEED_PREPAID is the gate on our side: unset means COD only (the safe
 * state whenever the panel mapping is in doubt), a list of order ids admits
 * those alone (how the mapping gets proven, one order at a time, at no cost
 * because channel orders land unbooked), "all" admits prepaid and
 * replacement orders too. See feedAdmits.
 *
 * DTDC
 * ----
 * DTDC's customer portal (Shipsy) connects the same way, with its OWN key
 * pair (WOO_DTDC_CONSUMER_KEY / _SECRET), so every request says which panel
 * sent it. That matters only for writes: a booking pushed back with the DTDC
 * pair is stored as courier DTDC, whatever the payload's meta says. Shipsy
 * reports a booking either as an order update carrying the consignment number
 * or through the Advanced Shipment Tracking API
 * (POST /wp-json/wc-ast/v3/orders/{id}/shipment-trackings), which its setup
 * guide tells stores to install; both are taken. See bookingFromPush.
 *
 * Env: WOO_CONSUMER_KEY, WOO_CONSUMER_SECRET (XpressBees),
 *      WOO_DTDC_CONSUMER_KEY, WOO_DTDC_CONSUMER_SECRET (DTDC, optional),
 *      WOO_FEED_SINCE (ISO date),
 *      WOO_FEED_PREPAID (unset = COD only; "all"; or order ids, comma-separated),
 *      SUPABASE_URL, SUPABASE_SERVICE_KEY
 */

const { cancelCourierShipment, recordCourierCancel } = require('./utils/courier-shipment-cancel');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { sanitizeForCourier, sanitizeAddressText } = require('./utils/nimbuspost-import');
const { preorderChecker, splitHeld, BOOK_DAYS_BEFORE } = require('./utils/preorder-hold');
const { normalizeIndianPhone, parseAddress, enrichAddress } = require('./utils/np-normalize');
const { isReplacementOrder } = require('./utils/replacement-order');
const { classifyShipmentMoney, parseCartItems } = require('./utils/shipment-money');
const { buildTrackingUrl } = require('./utils/tracking-url');
const { sendShippedNotification } = require('./utils/shipped-notification');
const { avoidedBy } = require('./utils/avoid-courier');

const UNSHIPPED_STATUSES = [
  'paid', 'confirmed', 'cod_pending', 'partial_cod_pending', 'replacement_pending',
];

// Last three days including today. Anything older is the deliberately-parked
// backlog -- 110 open COD orders reach back to 19 June -- and an unbounded
// feed would hand every one of them to XpressBees on the first sync.
const DEFAULT_SINCE = '2026-09-15';
// How far back a pre-order may have been placed and still enter the feed on release.
const PREORDER_LOOKBACK_DAYS = 120;

// An order whose payment never completed must not be shipped. `pending_phonepe`
// is the one that matters (IC-20260909-Q5GPA sat in it for days); the prefix
// test also catches any future pending_* status, while leaving cod_pending and
// partial_cod_pending -- which are pending COLLECTION, not pending payment --
// alone, because those are matched by their own names in UNSHIPPED_STATUSES.
const isPaymentPending = (status) => /^pending(_|$)/i.test(String(status || ''));

// What the feed calls the two payment methods, and what the channel's "Map
// Payment Status" boxes must be able to match. The match is CASE-SENSITIVE on
// their side against a lowercased value on ours: with the Prepaid Payment
// Titles box holding exactly "Prepaid" -- the title as sent -- three probe
// orders in a row imported as COD (19 Sep 2026: CR3TQ, PNH1R, 44FSK; the
// third with slug AND title both "Prepaid"). With the box holding
//   Prepaid,prepaid,PREPAID
// the fourth (A56VK) imported as PREPAID, and the feed had not changed. So
// the panel's prepaid box must contain the lowercase word "prepaid"; the
// other two spellings are harmless insurance. The COD box holds
// "Cash on delivery" and only ever needs to fall through, because COD is the
// importer's default for anything it cannot match -- which is exactly how 133
// orders, 66 of them already paid, all became collectable.
const COD_TITLE = 'Cash on delivery';
const PREPAID_TITLE = 'Prepaid';

/**
 * What a prepaid order calls its gateway. Default: slug "prepaid", title
 * PREPAID_TITLE. WOO_PREPAID_GATEWAY="razorpay|Razorpay" makes prepaid orders
 * wear a real WooCommerce gateway instead, for the case where the importer
 * classifies by something other than the title box it was given: a probe
 * order with the mapping set to exactly "Prepaid" still imported as COD.
 * Whatever title this returns has to be in the panel's Prepaid Payment
 * Titles box, or every prepaid order falls to COD again.
 */
function prepaidGateway(raw = process.env.WOO_PREPAID_GATEWAY) {
  const [slug, title] = String(raw || '').split('|').map((x) => x.trim());
  return { slug: slug || 'prepaid', title: title || (slug ? slug : PREPAID_TITLE) };
}

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  // Never let this response into a shared cache: it is per-key and full of PII.
  'Cache-Control': 'no-store, private',
};

const json = (statusCode, body, extra = {}) => ({
  statusCode,
  headers: { ...JSON_HEADERS, ...extra },
  body: JSON.stringify(body),
});

const wpError = (code, message, status) => json(status, { code, message, data: { status } });

/** Constant-time string compare that tolerates unequal lengths. */
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch { return false; }
}

/**
 * WooCommerce clients send the consumer pair one of two ways. Accept both.
 * @returns {{key: string, secret: string}}
 */
function readCredentials(event) {
  const h = event.headers || {};
  const auth = h.authorization || h.Authorization || '';
  if (/^basic /i.test(auth)) {
    let decoded = '';
    try { decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8'); } catch { decoded = ''; }
    const idx = decoded.indexOf(':');
    if (idx > -1) return { key: decoded.slice(0, idx), secret: decoded.slice(idx + 1) };
  }
  const q = event.queryStringParameters || {};
  return { key: q.consumer_key || '', secret: q.consumer_secret || '' };
}

// One key pair per panel. The client a request authenticates as decides what
// a booking pushed back with it means (courier name, which payloads count).
const CLIENTS = [
  { client: 'xpressbees', key: 'WOO_CONSUMER_KEY', secret: 'WOO_CONSUMER_SECRET' },
  // A second XpressBees pair, so the channel can be reconnected with fresh
  // keys while the old connection keeps pushing status updates (XpressBees
  // never retries a refused push). 14 Oct 2026: the old pair was lost and the
  // channel's import queue had stalled. Drop the old pair once the new works.
  { client: 'xpressbees', key: 'WOO_XB_NEW_CONSUMER_KEY', secret: 'WOO_XB_NEW_CONSUMER_SECRET' },
  { client: 'dtdc', key: 'WOO_DTDC_CONSUMER_KEY', secret: 'WOO_DTDC_CONSUMER_SECRET' },
];

function authorize(event) {
  const configured = CLIENTS
    .map((c) => ({ client: c.client, key: process.env[c.key] || '', secret: process.env[c.secret] || '' }))
    .filter((c) => c.key && c.secret);
  if (!configured.length) {
    return { ok: false, res: wpError('woocommerce_rest_not_configured',
      'Store credentials are not configured.', 503) };
  }
  const got = readCredentials(event);
  // Every pair, both halves, compared every time, so which half was wrong (or
  // which panel's pair was tried) cannot be told from the timing.
  let match = null;
  for (const c of configured) {
    const keyOk = safeEqual(got.key, c.key);
    const secretOk = safeEqual(got.secret, c.secret);
    if (keyOk && secretOk && !match) match = c.client;
  }
  if (!match) {
    return { ok: false, res: wpError('woocommerce_rest_authentication_error',
      'Consumer key or secret is invalid.', 401) };
  }
  return { ok: true, client: match };
}

/**
 * A stable positive 32-bit integer for a string order number.
 *
 * WooCommerce order ids are integers and some clients coerce them, so the
 * IC-... number cannot be used as the id. This is derived rather than stored
 * so it survives without a migration, and it is resolved back by recomputing
 * it over the candidate set rather than by a reverse lookup.
 */
function numericId(orderNumber) {
  const h = crypto.createHash('sha1').update(String(orderNumber)).digest();
  return (h.readUInt32BE(0) & 0x7fffffff) || 1;
}

/** WooCommerce emits "2026-09-16T10:00:00" -- ISO with the zone stripped. */
const wooDate = (iso) => {
  const d = iso ? new Date(iso) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0, 19)
                                   : d.toISOString().slice(0, 19);
};

const money2 = (rs) => (Math.round(Number(rs || 0) * 100) / 100).toFixed(2);

/**
 * Project one orders row into a WooCommerce order object.
 *
 * The money split is delegated to classifyShipmentMoney -- the same function
 * nimpuspost/ithink/xpressbees booking uses, and the one with 19 tests behind
 * it -- so the channel cannot disagree with the booker about what is COD.
 */
async function toWooOrder(order) {
  const number = order.razorpay_order_id || order.id;
  const a = await enrichAddress(parseAddress(order.customer_address || ''));

  // Refuse rather than serve a half-addressed order. Without these the feed
  // would hand XpressBees a blank postcode and the panel would import an
  // order that can never be delivered -- the handler catches the throw and
  // skips the row, leaving the other 96 to sync.
  if (!/^\d{6}$/.test(String(a.pincode || ''))) {
    throw new Error(a.pincodeProblem ? `${number}: ${a.pincodeProblem}` : `Cannot determine a 6-digit pincode for ${number}`);
  }
  const phone = String(normalizeIndianPhone(order.customer_phone || '') || '').replace(/\D/g, '').slice(-10);
  if (phone.length !== 10) {
    throw new Error(`Cannot determine a 10-digit phone for ${number}`);
  }

  const isReplacement = isReplacementOrder(order);
  const money = classifyShipmentMoney(order, isReplacement);

  const raw = parseCartItems(order.cart_items).filter((i) => i && (i.title || i.name));
  const lines = (raw.length ? raw : [{ title: 'Books', qty: 1, price: money.orderValueRs }])
    .map((i, idx) => {
      const qty = Math.max(1, Number(i.qty || i.quantity || 1));
      const price = Number(i.price || 0);
      return {
        id: idx + 1,
        name: sanitizeForCourier(i.title || i.name || 'Book').slice(0, 120),
        product_id: numericId(`${number}:${i.sku || i.title || idx}`),
        variation_id: 0,
        quantity: qty,
        sku: String(i.sku || ''),
        price: Number(money2(price)),
        subtotal: money2(price * qty),
        total: money2(price * qty),
        subtotal_tax: '0.00',
        total_tax: '0.00',
        taxes: [],
        meta_data: [],
      };
    });

  // A partial-COD order has already had an advance paid online, and the courier
  // must collect ONLY the balance. WooCommerce has no partial-payment concept,
  // and XpressBees derives the collectable amount from the order total on a COD
  // order -- so the total here MUST be the balance, or the customer is charged
  // the advance a second time on the doorstep.
  //
  // Expressing the advance as discount_total keeps the arithmetic honest and
  // legible in the panel: line items sum to the full value, the advance comes
  // off, and the remainder is what is collected.
  const lineSum = lines.reduce((t, l) => t + Number(l.total), 0);
  const discount = money.isPartialCod ? money.advanceRs : 0;
  const total = money.isPartialCod ? money.collectableAmount : money.orderValueRs;

  // NOT sanitizeForCourier: that is a book-title sanitiser and turns a
  // Devanagari name into the literal string 'Hindi Book'.
  const name = sanitizeAddressText(order.customer_name || '', 60) || 'Customer';
  const sp = name.indexOf(' ');
  const first = sp > 0 ? name.slice(0, sp) : name;
  const last = sp > 0 ? name.slice(sp + 1) : '';

  const tidy = (v) => String(v || '').replace(/[\s\-–,]+$/, '').trim();
  // A very short line is usually a terse address whose locality was parsed off
  // into city/state. Putting those back is both longer AND more deliverable
  // than padding. iThink refused anything under 10 characters outright; rather
  // than find out the hard way whether XpressBees does too, the same floor is
  // applied here, and an address that is still unusable is reported instead of
  // being imported as an undeliverable order.
  let line1 = sanitizeAddressText(tidy(a.address) || '');
  if (line1.length < 10) {
    line1 = sanitizeAddressText([tidy(a.address), tidy(a.city), tidy(a.state)].filter(Boolean).join(', '));
  }
  if (line1.length < 10) {
    throw new Error(`Address for ${number} is only ${line1.length} characters ("${line1}") `
      + 'and is too short to deliver. Fix the delivery address on the order.');
  }

  const party = {
    first_name: first,
    last_name: last,
    company: '',
    address_1: line1,
    address_2: '',
    city: tidy(a.city),
    state: tidy(a.state),
    postcode: String(a.pincode || ''),
    country: 'IN',
    phone,
  };

  return {
    id: numericId(number),
    parent_id: 0,
    number: String(number),
    order_key: `wc_order_${numericId(number)}`,
    status: 'processing',
    currency: 'INR',
    version: '8.0.0',
    prices_include_tax: true,
    date_created: wooDate(order.created_at),
    date_created_gmt: wooDate(order.created_at),
    date_modified: wooDate(order.updated_at || order.created_at),
    date_modified_gmt: wooDate(order.updated_at || order.created_at),
    discount_total: money2(discount),
    discount_tax: '0.00',
    shipping_total: '0.00',
    shipping_tax: '0.00',
    cart_tax: '0.00',
    total_tax: '0.00',
    total: money2(total),
    payment_method: money.isCOD ? 'cod' : prepaidGateway().slug,
    payment_method_title: money.isCOD ? COD_TITLE : prepaidGateway().title,
    transaction_id: money.isCOD ? '' : String(order.razorpay_payment_id || ''),
    date_paid: money.isCOD ? null : wooDate(order.created_at),
    date_paid_gmt: money.isCOD ? null : wooDate(order.created_at),
    customer_id: 0,
    customer_note: '',
    billing: { ...party, email: order.customer_email || '' },
    shipping: party,
    line_items: lines,
    tax_lines: [],
    shipping_lines: [],
    fee_lines: [],
    coupon_lines: [],
    refunds: [],
    // Weight is what XpressBees's own WooCommerce plugin adds, and without it
    // the panel falls back to a default. 400g flat, matching every other
    // booking path in this repo.
    meta_data: [
      { id: 1, key: '_weight', value: '0.4' },
      { id: 2, key: '_length', value: '15' },
      { id: 3, key: '_width', value: '10' },
      { id: 4, key: '_height', value: '5' },
      { id: 5, key: '_iac_order_value', value: money2(money.orderValueRs) },
      { id: 6, key: '_iac_collectable', value: money2(money.collectableAmount) },
      { id: 7, key: '_iac_payment_type', value: money.shipmentPaymentType },
      { id: 8, key: '_iac_line_sum', value: money2(lineSum) },
    ],
  };
}

/**
 * Is this order one the courier must actually collect money for?
 *
 * XpressBees's channel importer stamps EVERY order it imports COD, whatever
 * payment_method, payment_method_title, transaction_id and date_paid say, and
 * takes the collectable from the order total. Measured 19 Sep 2026: all 133
 * shipments imported through this channel came out Payment Mode = COD, while
 * 41 orders uploaded the same week through the panel's own bulk template came
 * out 41/41 PREPAID. Same account, same week, same panel. The panel can do
 * prepaid; this importer did not, on this channel as it is configured.
 *
 * As configured turned out to be the whole story: the channel's "Map Payment
 * Status" boxes are matched case-sensitively against a lowercased title, so
 * "Prepaid" in the box never matched "Prepaid" in the feed. With the box
 * holding "Prepaid,prepaid,PREPAID" prepaid imports as prepaid. See
 * PREPAID_TITLE for the four probes that established it, and feedAdmits for
 * WOO_FEED_PREPAID, which is how the feed carries prepaid orders again.
 *
 * 66 of those 133 should never have been collectable -- 54 already paid in
 * full and 12 FREE REPLACEMENTS -- Rs 25,042 the courier was going to ask for
 * at the door, from people who had already paid once. Nothing had been
 * delivered yet, so nothing was collected twice.
 *
 * So the feed carries COD work ONLY. A prepaid or replacement order's payment
 * mode has to be STATED by a booking call -- xpressbees-ship.js sends
 * payment_type, ithink-order-push.js sends payment_mode, both from this same
 * classifyShipmentMoney -- never inferred by an importer that ignores it.
 *
 * Partial COD stays in the feed: isCOD is true, and the total the importer
 * reads is already the BALANCE, not the full value (see toWooOrder). All
 * three partial orders in that batch were collected for the right amount.
 */
function isCollectOnDelivery(order) {
  try {
    return classifyShipmentMoney(order, isReplacementOrder(order)).isCOD;
  } catch (e) {
    // A partial-COD order with no balance metadata. classifyShipmentMoney
    // fails closed rather than guess a collectable amount, and so does this:
    // withholding the order is a delayed shipment, importing it is a customer
    // charged the full value on top of an advance they already paid.
    console.warn(`[woo-channel] withholding ${order.razorpay_order_id || order.id}: ${e.message}`);
    return false;
  }
}

/**
 * What the feed may do with an order: 'cod' is carried, 'prepaid' is carried
 * only when WOO_FEED_PREPAID admits it, 'withhold' is never carried. The
 * three-way answer matters because isCollectOnDelivery folds "not COD" and
 * "could not classify" into one false, and only the first of those is ever
 * safe to admit.
 */
function feedRole(order) {
  try {
    return classifyShipmentMoney(order, isReplacementOrder(order)).isCOD ? 'cod' : 'prepaid';
  } catch (e) {
    console.warn(`[woo-channel] withholding ${order.razorpay_order_id || order.id}: ${e.message}`);
    return 'withhold';
  }
}

/**
 * WOO_FEED_PREPAID, parsed.
 *
 *   unset, "", "0", "off"      COD only. The default, and the state until the
 *                              panel's payment mapping is proven.
 *   "all" (or "1", "on")       prepaid and replacement orders carried too.
 *   "IC-20260918-ABCDE, ..."   only the named orders carried despite being
 *                              prepaid. This is the probe: one order in the
 *                              feed, one sync, one row in the panel to read
 *                              Payment Mode from BEFORE anyone books it. It
 *                              costs nothing (channel orders land unbooked)
 *                              and risks one order, not thirty-nine.
 */
function prepaidPolicy(raw = process.env.WOO_FEED_PREPAID) {
  const text = String(raw || '').trim();
  if (!text || /^(0|off|false|no|none)$/i.test(text)) return { raw: text, all: false, ids: new Set() };
  if (/^(all|1|on|true|yes)$/i.test(text)) return { raw: text, all: true, ids: new Set() };
  return { raw: text, all: false, ids: new Set(text.split(/[\s,]+/).filter(Boolean).map((id) => id.toUpperCase())) };
}

/**
 * The order the feed lists orders in: the client's `order`, defaulting to
 * desc as real WooCommerce does, by the moment the order entered the feed --
 * created_at, or the admin "push to XpressBees" stamp when that is later, so a
 * re-offered old order surfaces with the new ones.
 *
 * XpressBees's importer asks `page=1&per_page=100&order=desc&orderby=date` and
 * never reads page 2. This used to ignore `order` and list oldest first, which
 * was right only while the panel was catching up on a backlog. On 13 Oct 2026
 * the panel had 107 orders waiting to be booked, all still in the feed, so
 * page 1 filled up with orders it already had and the 72 newest (everything
 * after 1 a.m.) never reached it however often Refresh was pressed. Newest
 * first, the orders it already has are the ones that fall off the page.
 */
/**
 * Pre-orders (owner, 26 Nov 2026): one is held out of the feed until its book's
 * publish date, and by then it can be days old -- IC-CW-20261116-5F3MC, placed
 * 16 Nov, released 24 Nov, never reached the panel. So a released pre-order
 * enters the feed AS OF the day before its release (start of the day, IST): it is listed
 * with the new orders and counts as new for the importer's `after`.
 * Latest `_release` stamped on the order's lines, if that day has come; else 0.
 */
function releasedAt(order, now = Date.now()) {
  let best = 0;
  for (const i of parseCartItems(order && order.cart_items)) {
    const iso = String((i && i._release) || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) continue;
    // Couriers get a pre-order the day before it releases (utils/preorder-hold).
    const t = Date.parse(`${iso}T00:00:00+05:30`) - BOOK_DAYS_BEFORE * 86400e3;
    if (Number.isFinite(t) && t <= now && t > best) best = t;
  }
  return best;
}

/** The moment an order entered the feed: placed, re-offered from admin, or its pre-order released. */
const enteredAt = (r, now = Date.now()) => Math.max(
  Date.parse(r.created_at) || 0, Date.parse(r.xpressbees_feed_at) || 0, releasedAt(r, now));

function feedOrder(rows, order) {
  const at = (r) => enteredAt(r);
  const dir = String(order || '').toLowerCase() === 'asc' ? 1 : -1;
  return rows.slice().sort((a, b) => dir * (at(a) - at(b)));
}

function feedAdmits(order, policy = prepaidPolicy()) {
  const role = feedRole(order);
  if (role === 'cod') return true;
  if (role !== 'prepaid') return false;
  if (policy.all) return true;
  return policy.ids.has(String(order.razorpay_order_id || '').toUpperCase());
}

async function loadOrders(supabase) {
  const since = process.env.WOO_FEED_SINCE || DEFAULT_SINCE;

  // NEWEST FIRST, so the row limit can only ever drop the oldest candidates
  // (which the importer took long ago). The handler then orders the page the
  // way the client asked -- see feedOrder.
  const base = () => supabase
    .from('orders')
    .select('*')
    .or('source.is.null,source.neq.paperbound')
    .in('status', UNSHIPPED_STATUSES)
    // An AWB means some courier is already carrying this sale. Every direct
    // push path (iThink, Shiprocket, Delhivery) refuses those orders, but this
    // feed selected on status alone -- so an order booked elsewhere and not yet
    // moved to 'shipped' was still offered to XpressBees, who would happily
    // book it a second time. Delhivery's create.json returns the waybill in the
    // same call, which makes that window the normal case rather than a rarity.
    .is('tracking_id', null)
    .order('created_at', { ascending: false })
    .limit(500);

  // Two ways in: recent enough, OR an operator pressed "push to XpressBees" on
  // it from the admin panel. The date bound is a deliberate choice (only the
  // last few days ship automatically); the stamp is the deliberate exception,
  // for clearing an older backlog without moving the bound for everything.
  let { data, error } = await base().or(`created_at.gte.${since},xpressbees_feed_at.not.is.null`);

  // The stamp column is new. Referencing a column that does not exist fails the
  // WHOLE query, and this query is what XpressBees pulls -- breaking it stops
  // every shipment. So on that specific failure, fall back to the date bound
  // alone: the feed keeps working, minus the manual exception.
  if (error && /xpressbees_feed_at/.test(error.message || '')) {
    console.warn('[woo-channel] orders.xpressbees_feed_at missing — run sql/orders_xpressbees_feed_at.sql; feed is date-bounded only');
    ({ data, error } = await base().gte('created_at', since));
  }

  if (error) throw new Error(`orders query failed: ${error.message}`);

  // Pre-orders placed before the date bound whose book has since come out
  // (see releasedAt). Still-upcoming ones are held by the handler as before.
  try {
    const floor = new Date(Date.now() - PREORDER_LOOKBACK_DAYS * 86400e3).toISOString();
    const { data: older, error: e2 } = await base().lt('created_at', since).gte('created_at', floor);
    if (e2) throw new Error(e2.message);
    const have = new Set((data || []).map((o) => o.id));
    for (const o of older || []) {
      if (!have.has(o.id) && releasedAt(o) > Date.parse(since)) data.push(o);
    }
  } catch (e) {
    console.warn('[woo-channel] released pre-orders not read, feed is date-bounded only:', e.message);
  }

  // Belt and braces: the status filter above already excludes these, but the
  // cost of one more test is nothing against shipping an unpaid order.
  // International orders are booked by hand (utils/international), never
  // offered to a domestic courier's importer.
  const abroad = require('./utils/international').isInternational;
  const rows = (data || []).filter((o) => !isPaymentPending(o.status) && !abroad(o));
  // Possible duplicates (same phone + books within 72 h of an earlier live
  // order) stay out of the feed, like every booking path (utils/booking-guard
  // rule 6). A read error holds nothing.
  try {
    const holds = await require('./utils/duplicate-orders').duplicateHolds();
    if (holds.size) return rows.filter((o) => !holds.has(String(o.razorpay_order_id || o.id || '').toUpperCase()));
  } catch (e) {
    console.warn('[woo-channel] duplicate check skipped:', e.message);
  }
  return rows;
}

/**
 * What a status push is allowed to do to an order.
 *
 * Observed payload, captured live when five orders were booked:
 *
 *   PUT /wp-json/wc/v3/orders/{wooId}
 *   { "status": "On Hold",
 *     "meta_data": [ {key:"Tracking Url", value:"https://shipmentv1..."},
 *                    {key:"Courier Name", value:"Xpressbees"},
 *                    {key:"AWB Number",   value:"143449610504655"} ] }
 *
 * "On Hold" is our Booked mapping, so this is the moment an AWB exists.
 *
 * ONLY the booked transition is applied, and it only ever moves an order
 * FORWARD to 'shipped'. In Transit / Delivered / RTO are recorded and applied
 * to nothing:
 *
 *   - RTO must never reach anything a refund could key off. A returned parcel
 *     is not a refunded order.
 *   - Delivered drives delivery notifications and COD remittance elsewhere,
 *     which is not a decision this endpoint should be making on its own.
 *
 * No customer notification is sent from here. Flipping 158 orders to shipped
 * would otherwise fire 158 emails and WhatsApps as a side effect of a panel
 * action nobody connected to messaging.
 */
const PUSH_BOOKED = 'on hold';

function metaValue(payload, key) {
  const rows = Array.isArray(payload && payload.meta_data) ? payload.meta_data : [];
  const hit = rows.find((m) => m && String(m.key || '').toLowerCase() === key.toLowerCase());
  return hit ? String(hit.value || '').trim() : '';
}

/**
 * Resolve the derived WooCommerce integer id back to an order.
 *
 * The id is a hash, so it cannot be reversed in SQL. It does not need to be:
 * a push can only concern an order that was in the feed, and the feed never
 * reaches further back than WOO_FEED_SINCE. That bounds the candidates to the
 * same window we serve -- a few hundred rows -- whatever their status now is.
 */
//
// The window is walked in full, newest first, reading only the two id columns.
// It used to be one `.limit(1000)` with no ORDER BY: once the window passed
// 1,000 orders (around 27 Sept 2026) Postgres returned whichever 1,000 came
// first on disk -- the OLDEST -- so the newest orders, exactly the ones being
// booked, stopped matching. Their push-backs were dropped as "no order
// matches", XpressBees does not retry, and 10 booked shipments sat in admin as
// unshipped with no AWB (and bookable again with another courier).
const RESOLVE_PAGE = 1000;

async function resolveByWooId(supabase, wooId) {
  const since = process.env.WOO_FEED_SINCE || DEFAULT_SINCE;
  const want = Number(wooId);
  for (let from = 0; ; from += RESOLVE_PAGE) {
    const { data, error } = await supabase
      .from('orders')
      .select('id, razorpay_order_id')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + RESOLVE_PAGE - 1);
    if (error) throw new Error(`lookup failed: ${error.message}`);
    const hit = (data || []).find((o) => numericId(o.razorpay_order_id || o.id) === want);
    if (hit) {
      const { data: order, error: oErr } = await supabase
        .from('orders')
        .select('id, razorpay_order_id, status, tracking_id, tracking_url, courier_name, '
              + 'customer_name, customer_phone, customer_email, cart_items')
        .eq('id', hit.id)
        .maybeSingle();
      if (oErr) throw new Error(`lookup failed: ${oErr.message}`);
      return order || null;
    }
    if (!data || data.length < RESOLVE_PAGE) return null;
  }
}

// Orders that must never go out. A booked push for one of these means the
// panel booked an order after we cancelled it -- its queue row outlived the
// cancellation (IC-R-20260925-2U7MB, IC-20260917-HH6WG). refund_pending and
// refund_failed are cancellations owed money; they were not in TERMINAL, so a
// push used to flip them to shipped.
const NEVER_SHIP = ['cancelled', 'refunded', 'refund_pending', 'refund_failed'];

// Where a DTDC (Shipsy) push may carry the consignment number. Its exact
// payload has not been observed yet, so every place a WooCommerce shipping
// integration conventionally puts one is read; the first plausible value wins.
const DTDC_AWB_META = ['AWB Number', 'awb', 'awb_number', 'Tracking Number', 'tracking_number',
  '_tracking_number', 'Consignment Number', 'consignment_number', 'cn_number', 'CN Number'];
const AWB_SHAPE = /^[A-Za-z0-9-]{6,30}$/;

function dtdcAwb(payload) {
  const p = payload || {};
  const candidates = [
    p.tracking_number, p.awb, p.awb_number, p.consignment_number,
    ...DTDC_AWB_META.map((k) => metaValue(p, k)),
  ];
  // Advanced Shipment Tracking keeps its items in this meta key.
  const ast = (Array.isArray(p.meta_data) ? p.meta_data : [])
    .find((m) => m && /^_?wc_shipment_tracking_items$/i.test(String(m.key || '')));
  if (ast && Array.isArray(ast.value)) candidates.push(...ast.value.map((t) => t && t.tracking_number));
  if (Array.isArray(p.shipment_trackings)) candidates.push(...p.shipment_trackings.map((t) => t && t.tracking_number));
  return candidates.map((v) => String(v || '').trim()).find((v) => AWB_SHAPE.test(v)) || '';
}

/**
 * What a push means, per panel: { awb, courier } for a booking, or { reason }
 * for anything that is only recorded.
 *
 *   xpressbees  status "On Hold" (our Booked mapping) + meta "AWB Number".
 *   dtdc        any push that carries a consignment number, except one that
 *               says cancelled. The courier is DTDC because the DTDC key sent
 *               it -- never a "Courier Name" meta, which defaults to Xpressbees.
 */
function bookingFromPush(payload, client = 'xpressbees') {
  const status = String((payload && payload.status) || '').trim().toLowerCase();
  if (client === 'dtdc') {
    if (/cancel|fail|rto|return/.test(status)) return { reason: `DTDC status "${status}" is recorded only` };
    const awb = dtdcAwb(payload);
    if (!awb) return { reason: `DTDC push with no consignment number (status "${status}") is recorded only` };
    return { awb, courier: 'DTDC' };
  }
  if (status !== PUSH_BOOKED) return { reason: `status "${status}" is recorded only` };
  const awb = metaValue(payload, 'AWB Number');
  if (!awb) return { reason: 'booked but no AWB in meta_data' };
  return { awb, courier: metaValue(payload, 'Courier Name') || 'Xpressbees' };
}

const courierKey = (c) => {
  const k = String(c || '').toLowerCase().replace(/[^a-z]/g, '');
  return /xpress|xbees/.test(k) ? 'xpressbees' : k;
};

async function defaultOwnerAlert(text) {
  const phone = process.env.STORE_OWNER_PHONE;
  if (!phone) return;
  try { await require('./utils/whatsapp').sendText(phone, text); } catch (e) { console.warn('[woo-channel] owner alert:', e.message); }
}

async function applyPushBack(supabase, wooId, payload, deps = {}) {
  const booking = bookingFromPush(payload, deps.client || 'xpressbees');
  if (!booking.awb) return { applied: false, reason: booking.reason };
  return applyBooking(supabase, wooId, booking, deps);
}

async function applyBooking(supabase, wooId, { awb, courier }, deps = {}) {
  const ownerAlert = deps.ownerAlert || defaultOwnerAlert;
  const order = await resolveByWooId(supabase, wooId);
  if (!order) return { applied: false, reason: `no order matches woo id ${wooId}` };

  const orderNumber = order.razorpay_order_id || order.id;

  // Already carrying this AWB: nothing to do. Re-pushes are normal.
  if (String(order.tracking_id || '') === awb && order.status === 'shipped') {
    return { applied: false, order: orderNumber, reason: 'already shipped with this AWB' };
  }

  // Booked after we cancelled it: cancel the new AWB while it is still
  // waiting for pickup, which a just-booked shipment always is.
  if (NEVER_SHIP.includes(String(order.status || '').toLowerCase())) {
    const courierCancel = await cancelCourierShipment({ tracking_id: awb, courier_name: courier }, deps);
    await recordCourierCancel(supabase, order.id, courierCancel);
    console.warn(`[woo-channel] ${orderNumber} is ${order.status} but was booked as ${awb}: ${courierCancel.action} ${courierCancel.message || ''}`);
    // Only XpressBees can be cancelled from here; anyone else's booking of a
    // cancelled order goes out unless a person stops it.
    if (courierCancel.action !== 'cancelled' && courierCancel.action !== 'already_cancelled') {
      await ownerAlert(`⚠️ Cancelled order booked\nOrder: ${orderNumber} (${order.status})\n${courier} AWB: ${awb}\n${courierCancel.message || 'Cancel this shipment in the courier panel.'}`);
    }
    return { applied: false, order: orderNumber, reason: `order is ${order.status}; shipment ${courierCancel.action}`, courier: courierCancel };
  }

  // Booked with a different courier already: two panels have the same order.
  // Overwriting would orphan a live shipment (and its pickup) with nobody
  // tracking it, so the first booking stands and a person picks which to cancel.
  // The same courier sending a new AWB is a rebooking and goes through as before.
  if (order.tracking_id && String(order.tracking_id) !== awb && courierKey(order.courier_name) !== courierKey(courier)) {
    console.warn(`[woo-channel] ${orderNumber} double-booked: has ${order.courier_name || '?'} ${order.tracking_id}, ${courier} pushed ${awb}`);
    await ownerAlert(`⚠️ Order booked twice\nOrder: ${orderNumber}\nAlready: ${order.courier_name || 'courier'} AWB ${order.tracking_id}\nNew: ${courier} AWB ${awb}\nCancel one of them in its panel. The order keeps the first AWB.`);
    return { applied: false, order: orderNumber, reason: `already booked with ${order.courier_name || 'another courier'} ${order.tracking_id}; ${courier} ${awb} not applied` };
  }

  // Never walk an order backwards out of a later stage.
  const TERMINAL = ['delivered', 'rto', 'rto_delivered', 'cancelled', 'refunded'];
  if (TERMINAL.includes(String(order.status || '').toLowerCase())) {
    return { applied: false, order: orderNumber, reason: `order is ${order.status}; not moving it back to shipped` };
  }

  // Their own Tracking Url arrives on two different hosts (shipment. and
  // shipmentv1.), both of which redirect to shipmentv2. Derive it instead, so
  // one host is stored and it is the canonical one.
  const now = new Date().toISOString();
  const update = {
    status: 'shipped',
    tracking_id: awb,
    courier_name: courier,
    tracking_url: buildTrackingUrl({ courier, awb, orderNumber }),
    shipped_at: now,
    awb_assigned_at: now,
  };

  const { error } = await supabase.from('orders').update(update).eq('id', order.id);
  if (error) throw new Error(`update failed for ${orderNumber}: ${error.message}`);

  // Tell the customer. This runs only on the transition INTO shipped -- a
  // re-push of an AWB already on the order returns above without reaching
  // here, so a customer cannot be messaged twice for the same shipment.
  //
  // WOO_PUSH_NOTIFY=0 turns it off without redeploying, which matters if a
  // bulk booking session ever needs to run quietly.
  let notified = null;
  if (!/^(0|false|no)$/i.test(String(process.env.WOO_PUSH_NOTIFY || ''))) {
    notified = await sendShippedNotification(
      { ...order, ...update },
      { awb, courier, trackingUrl: update.tracking_url },
    ).catch((e) => ({ error: e.message }));
  }

  return { applied: true, order: orderNumber, awb, tracking_url: update.tracking_url, notified };
}

// Exported so the money mapping can be tested without a live store: the
// partial-COD total is the one number here that can overcharge a customer.
exports.feedAdmits = feedAdmits;
// The DTDC bulk-upload sheet (admin-dtdc-upload) projects orders the same way.
exports.toWooOrder = toWooOrder;
exports.isPaymentPending = isPaymentPending;
exports.UNSHIPPED_STATUSES = UNSHIPPED_STATUSES;
exports.__test = { feedOrder, releasedAt, enteredAt, toWooOrder, isCollectOnDelivery, feedRole, feedAdmits, prepaidPolicy, prepaidGateway, numericId, safeEqual, readCredentials, authorize, isPaymentPending, applyPushBack, applyBooking, bookingFromPush, dtdcAwb, metaValue, PUSH_BOOKED, UNSHIPPED_STATUSES, COD_TITLE, PREPAID_TITLE };

exports.handler = async (event) => {
  const path = String(event.path || '').replace(/\/+$/, '') || '/wp-json';
  const method = (event.httpMethod || 'GET').toUpperCase();

  if (method === 'OPTIONS') return { statusCode: 204, headers: JSON_HEADERS, body: '' };

  // Discovery. Kept unauthenticated and free of order data, because a client
  // that cannot see the namespace never gets as far as sending credentials.
  if (path === '/wp-json') {
    return json(200, {
      name: 'Ink and Chai',
      description: 'Ink and Chai',
      url: 'https://inkandchai.in',
      home: 'https://inkandchai.in',
      gmt_offset: '5.5',
      timezone_string: 'Asia/Kolkata',
      namespaces: ['wp/v2', 'wc/v1', 'wc/v2', 'wc/v3', 'wc-ast/v3'],
      authentication: [],
      routes: { '/wc/v3': { namespace: 'wc/v3', methods: ['GET'] } },
    });
  }

  // WordPress core's batch endpoint. XpressBees probes this BEFORE pushing any
  // status update -- captured live at 21:21:25, the minute an order was booked:
  //
  //   POST /wp-json/batch/v1   content-length: 15   (i.e. {"requests":[]})
  //   no Authorization header, from 161.35.55.54 (DigitalOcean)
  //
  // It is a capability probe: an empty request list, asking whether the store
  // can take batched writes. We answered 404, so they had to assume not.
  //
  // The probe is answered WITHOUT authentication because an empty batch
  // carries and reveals nothing. A batch that actually contains sub-requests
  // is authenticated like everything else.
  if (/^\/wp-json\/batch\/v1$/.test(path)) {
    if (method !== 'POST') return wpError('rest_no_route', 'Batch accepts POST.', 404);
    let payload = {};
    try { payload = JSON.parse(event.body || '{}'); } catch { payload = {}; }
    const requests = Array.isArray(payload.requests) ? payload.requests : [];

    console.log('[woo-channel] batch', JSON.stringify({
      count: requests.length,
      validation: payload.validation || '',
      requests: requests.slice(0, 25),
    }));

    if (!requests.length) return json(200, { failed: false, responses: [] });

    const batchAuth = authorize(event);
    if (!batchAuth.ok) return batchAuth.res;

    const batchDb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const responses = [];
    for (const r of requests) {
      const id = Number(String((r && r.path) || '').match(/orders\/(\d+)/)?.[1] || 0);
      const body = (r && r.body) || {};
      let result;
      try { result = await applyPushBack(batchDb, id, body, { client: batchAuth.client }); }
      catch (e) { result = { applied: false, reason: e.message }; }
      console.log('[woo-channel] batch push-back result', JSON.stringify({ id, client: batchAuth.client, ...result }));
      responses.push({ status: 200, headers: {}, body: { id, status: String(body.status || 'processing') } });
    }
    return json(200, { failed: false, responses });
  }

  const auth = authorize(event);
  if (!auth.ok) return auth.res;

  if (/^\/wp-json\/wc\/v[123]$/.test(path)) {
    return json(200, {
      namespace: 'wc/v3',
      routes: {
        '/wc/v3/orders': { namespace: 'wc/v3', methods: ['GET'] },
        '/wc/v3/products': { namespace: 'wc/v3', methods: ['GET'] },
        '/wc/v3/system_status': { namespace: 'wc/v3', methods: ['GET'] },
      },
    });
  }

  // Some connectors probe this to confirm the store is really WooCommerce.
  if (/^\/wp-json\/wc\/v[123]\/system_status$/.test(path)) {
    return json(200, {
      environment: {
        home_url: 'https://inkandchai.in',
        site_url: 'https://inkandchai.in',
        version: '8.0.0',
        wp_version: '6.4',
        currency: 'INR',
        currency_symbol: '&#8377;',
      },
      settings: { api_enabled: true, force_ssl: true, currency: 'INR' },
    });
  }

  // Inventory sync asks for products. There is nothing to sync -- stock is not
  // managed here -- and an empty page is the honest answer.
  if (/^\/wp-json\/wc\/v[123]\/products/.test(path)) {
    return json(200, [], { 'X-WP-Total': '0', 'X-WP-TotalPages': '0' });
  }

  // Advanced Shipment Tracking's REST API, which DTDC's (Shipsy's) guide has
  // stores install so it can write the consignment number back:
  //   POST /wp-json/wc-ast/v3/orders/{id}/shipment-trackings
  //        { tracking_provider, tracking_number, date_shipped, status_shipped }
  // (wc-shipment-tracking is the older namespace for the same thing.)
  const astPath = path.match(/^\/wp-json\/(?:wc-ast|wc-shipment-tracking)\/v[123]\/orders\/(\d+)\/shipment-trackings(?:\/[^/]+)?$/);
  if (astPath) {
    const wooId = Number(astPath[1]);
    if (method === 'GET') return json(200, []);
    let payload = {};
    try { payload = JSON.parse(event.body || '{}'); } catch { payload = {}; }
    console.log('[woo-channel] shipment-tracking', JSON.stringify({ method, path, client: auth.client, payload }));
    if (method !== 'POST') return json(200, {});
    const awb = String(payload.tracking_number || '').trim();
    let result;
    if (auth.client !== 'dtdc') result = { applied: false, reason: `${auth.client} tracking items are recorded only` };
    else if (!AWB_SHAPE.test(awb)) result = { applied: false, reason: 'no usable tracking_number' };
    else {
      const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
      try { result = await applyBooking(db, wooId, { awb, courier: 'DTDC' }); }
      catch (e) { result = { applied: false, reason: e.message }; }
    }
    console.log('[woo-channel] shipment-tracking result', JSON.stringify({ id: wooId, client: auth.client, ...result }));
    return json(201, {
      tracking_id: crypto.createHash('md5').update(`${wooId}:${awb}`).digest('hex'),
      tracking_provider: String(payload.tracking_provider || 'DTDC'),
      tracking_number: awb,
      tracking_link: awb ? buildTrackingUrl({ courier: 'DTDC', awb }) : '',
      date_shipped: String(payload.date_shipped || ''),
    });
  }

  // Order notes and webhook registration: connectors call these while setting
  // up. Nothing is stored and nothing is sent -- this store cannot push
  // webhooks -- but each call is logged so what DTDC actually does is visible.
  const notesPath = path.match(/^\/wp-json\/wc\/v[123]\/orders\/(\d+)\/notes(?:\/\d+)?$/);
  const hooksPath = /^\/wp-json\/wc\/v[123]\/webhooks(?:\/\d+)?$/.test(path);
  if (notesPath || hooksPath) {
    if (method === 'GET') return json(200, []);
    let payload = {};
    try { payload = JSON.parse(event.body || '{}'); } catch { payload = { _unparsed: String(event.body || '').slice(0, 500) }; }
    console.log(`[woo-channel] ${notesPath ? 'order-note' : 'webhook'} recorded only`, JSON.stringify({ method, path, client: auth.client, payload }));
    const id = Number(String(Date.now()).slice(-9));
    return json(method === 'POST' ? 201 : 200, notesPath
      ? { id, note: String(payload.note || ''), customer_note: false, date_created: wooDate() }
      : { id, name: String(payload.name || 'webhook'), status: 'active', topic: String(payload.topic || ''), delivery_url: String(payload.delivery_url || '') });
  }

  const singleOrder = path.match(/^\/wp-json\/wc\/v[123]\/orders\/(\d+)$/);
  const orderList = /^\/wp-json\/wc\/v[123]\/orders$/.test(path);
  const orderBatch = /^\/wp-json\/wc\/v[123]\/orders\/batch$/.test(path);

  if (!singleOrder && !orderList && !orderBatch) {
    return wpError('rest_no_route', `No route was found matching the URL: ${path}`, 404);
  }

  // Status push-back. With "Push Order Status" enabled, XpressBees writes
  // Booked / In Transit / Delivered / RTO back here as a WooCommerce status.
  //
  // IT IS RECORDED AND ACKNOWLEDGED, AND MUTATES NOTHING. That is deliberate,
  // on two counts:
  //
  //   1. An RTO must never touch anything a refund could key off. A returned
  //      parcel is not a refunded order, and this endpoint is reachable by
  //      anyone holding the consumer pair -- it is not a place to start
  //      moving money from.
  //   2. The exact payload XpressBees sends has never been observed. Wiring a
  //      state machine to a guessed shape is how an order silently ends up in
  //      the wrong state; the shape is logged in full here so the mapping can
  //      be written against real data instead.
  //
  // Both the single and batch forms are accepted, because which one their
  // importer uses is equally unobserved, and a 404 would make them retry.
  if (method !== 'GET') {
    if (!singleOrder && !orderBatch) return wpError('rest_no_route', 'Read-only store.', 404);
    let payload = {};
    try { payload = JSON.parse(event.body || '{}'); }
    catch { payload = { _unparsed: String(event.body || '').slice(0, 500) }; }

    const h = event.headers || {};
    console.log('[woo-channel] push-back', JSON.stringify({
      method,
      path,
      content_type: h['content-type'] || h['Content-Type'] || '',
      user_agent: h['user-agent'] || h['User-Agent'] || '',
      client: auth.client,
      payload,
    }));

    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    if (orderBatch) {
      const updates = Array.isArray(payload.update) ? payload.update : [];
      const out = [];
      for (const u of updates) {
        const id = Number(u && u.id) || 0;
        let result;
        try { result = await applyPushBack(db, id, u || {}, { client: auth.client }); }
        catch (e) { result = { applied: false, reason: e.message }; }
        console.log('[woo-channel] push-back result', JSON.stringify({ id, client: auth.client, ...result }));
        out.push({ id, status: String((u && u.status) || 'processing') });
      }
      return json(200, { update: out });
    }

    const wooId = Number(singleOrder[1]);
    let result;
    try { result = await applyPushBack(db, wooId, payload, { client: auth.client }); }
    catch (e) { result = { applied: false, reason: e.message }; }
    console.log('[woo-channel] push-back result', JSON.stringify({ id: wooId, client: auth.client, ...result }));

    // Always 200. A non-2xx makes XpressBees retry, and a retry cannot fix an
    // order we simply could not match -- it would just repeat forever.
    return json(200, { id: wooId, status: String(payload.status || 'processing') });
  }

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

  let rows;
  try { rows = await loadOrders(supabase); }
  catch (e) { return wpError('woocommerce_rest_cannot_view', e.message, 500); }

  // A pre-order stays out of the feed until its publish date.
  const split = splitHeld(rows, await preorderChecker(supabase, Date.now(), { ignoreHandling: true }));
  rows = split.free;
  if (split.held.length) console.log(`[woo-channel] held ${split.held.length} pre-orders: ${split.held.map((h) => h.order.razorpay_order_id || h.order.id).join(', ')}`);

  // An order that cannot be shipped (no pincode, no phone) is skipped rather
  // than failing the whole page: one unmappable row must not stop the other 96.
  const built = [];
  const entered = new Map();
  const skipped = [];
  const withheld = [];
  const policy = prepaidPolicy();
  const q = event.queryStringParameters || {};
  for (const row of feedOrder(rows, q.order)) {
    // COD-only channel, unless WOO_FEED_PREPAID admits this order. See feedAdmits.
    if (!feedAdmits(row, policy)) { withheld.push(row.razorpay_order_id || row.id); continue; }
    // A courier's own import never sees a parcel that courier already returned.
    if (avoidedBy(row).includes(auth.client)) { console.log(`[woo-channel] ${row.razorpay_order_id || row.id} kept from ${auth.client}: it returned this parcel before`); continue; }
    try { const w = await toWooOrder(row); entered.set(w, enteredAt(row)); built.push(w); }
    catch (e) { skipped.push({ order: row.razorpay_order_id || row.id, reason: e.message }); }
  }
  if (skipped.length) console.warn('[woo-channel] skipped', JSON.stringify(skipped));
  if (withheld.length) {
    console.warn(`[woo-channel] withheld ${withheld.length} prepaid/replacement orders `
      + `(WOO_FEED_PREPAID=${policy.raw || 'unset'}); book these through xpressbees-ship or `
      + `ithink-order-push, or name one in WOO_FEED_PREPAID to test the importer on it: ${withheld.join(', ')}`);
  }

  if (singleOrder) {
    const want = Number(singleOrder[1]);
    const hit = built.find((o) => o.id === want);
    return hit ? json(200, hit)
               : wpError('woocommerce_rest_shop_order_invalid_id', 'Invalid ID.', 404);
  }

  // WooCommerce caps per_page at 100; this one does not, because the importer
  // only ever reads one page and a cap is what truncated the first sync. A
  // client asking for more now gets more, and one asking for 100 is unaffected.
  const perPage = Math.min(250, Math.max(1, parseInt(q.per_page || '100', 10) || 100));
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);

  // `status` may be a single value, a comma list, or "any".
  let filtered = built;
  const wantStatus = String(q.status || '').trim();
  if (wantStatus && wantStatus !== 'any') {
    const set = new Set(wantStatus.split(',').map((s) => s.trim().replace(/^wc-/, '')));
    filtered = built.filter((o) => set.has(o.status));
  }
  if (q.after) {
    const t = Date.parse(q.after);
    // A released pre-order or a re-offered order counts from when it entered the feed.
    if (!Number.isNaN(t)) filtered = filtered.filter((o) => Math.max(Date.parse(o.date_created_gmt + 'Z') || 0, entered.get(o) || 0) > t);
  }
  if (q.before) {
    const t = Date.parse(q.before);
    if (!Number.isNaN(t)) filtered = filtered.filter((o) => Date.parse(o.date_created_gmt + 'Z') < t);
  }

  const total = filtered.length;
  const slice = filtered.slice((page - 1) * perPage, page * perPage);

  return json(200, slice, {
    'X-WP-Total': String(total),
    'X-WP-TotalPages': String(Math.max(1, Math.ceil(total / perPage))),
  });
};

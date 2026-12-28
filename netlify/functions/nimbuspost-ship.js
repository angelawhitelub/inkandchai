/**
 * Netlify Function: nimbuspost-ship
 * POST /.netlify/functions/nimbuspost-ship
 *
 * Creates a NimbusPost shipment for one or more website orders.
 * Fetches order from Supabase → authenticates with NimbusPost →
 * checks serviceability → creates shipment → stores AWB back in order.
 *
 * Required env vars (set in Netlify → Site Settings → Environment Variables):
 *   NIMBUSPOST_API_KEY        your NimbusPost API key
 *                             → ship.nimbuspost.com → Settings → API → Reset API Key
 *   NIMBUSPOST_EMAIL          your NimbusPost login email
 *   NIMBUSPOST_PASSWORD       your NimbusPost login password
 *   NIMBUSPOST_WAREHOUSE_ID   warehouse ID from NimbusPost → Settings → Warehouses
 *                             (leave blank to auto-fetch first warehouse)
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_KEY
 *   ADMIN_SECRET
 *
 * Body (single order):  { order_id: "IC-20260527-U5F5V" }
 * Body (bulk):          { order_ids: ["IC-...", "IC-..."] }
 * Body (get couriers):  { order_id: "IC-...", action: "serviceability" }
 *   ↑ use this to preview couriers + rates before committing
 *
 * Optional overrides per request:
 *   courier_id  (int)   — force a specific NimbusPost courier ID
 */

const { createClient } = require('@supabase/supabase-js');
const { sanitizeForCourier } = require('./utils/nimbuspost-import');
const { requireAdmin } = require('./utils/admin-auth');
const { preorderChecker } = require('./utils/preorder-hold');
const { assertBookable, bookingGuard } = require('./utils/booking-guard');
const v2 = require('./utils/nimbuspost-v2');
const npAuto = require('./utils/np-auto-ship');
const { buildTrackingUrl } = require('./utils/tracking-url');
const { ensureOrderAddress } = require('./utils/address-fixer');
const { isReplacementOrder } = require('./utils/replacement-order');
const { avoidedBy, isAvoided, reasonFor } = require('./utils/avoid-courier');
const { booksToShip } = require('./utils/prior-refund');
const { sendShippedNotification } = require('./utils/shipped-notification');

const NP_BASE = 'https://api.nimbuspost.com/v1';

// ── Courier name → Delhivery-style tracking URL ────────────────────────────
const COURIER_TRACK_URLS = {
  delhivery:    'https://www.delhivery.com/track-v2/package/{awb}',
  bluedart:     'https://www.bluedart.com/tracking?trackingNumber={awb}',
  dtdc:         'https://www.dtdc.in/tracking/tracking_results.asp?action=track&Type=awb&strCnno={awb}',
  xpressbees:   'https://www.xpressbees.com/track?awbNo={awb}',
  shadowfax:    'https://shadowfax.in/tracking/?awb={awb}',
  ecomexpress:  'https://ecomexpress.in/tracking/?awb_field={awb}',
};

function courierTrackUrl(name, awb) {
  const key = (name || '').toLowerCase().replace(/[^a-z]/g, '');
  const nimbusUrl = `https://ship.nimbuspost.com/shipping/tracking/${encodeURIComponent(awb)}`;
  if (key.includes('ekart') || key.includes('nimbus')) return nimbusUrl;
  const tpl = Object.entries(COURIER_TRACK_URLS).find(([k]) => key.includes(k))?.[1];
  return tpl ? tpl.replace('{awb}', encodeURIComponent(awb)) : nimbusUrl;
}

// ── Address parser (single string → fields) ────────────────────────────────
const { pickPincode, parseAddress: sharedParse, enrichAddress } = require('./utils/np-normalize');
// Input:  "Flat 12, Gokhale Rd, Dadar, Mumbai, Maharashtra - 400028"
// Output: { addr1, addr2, city, state, pincode }
function parseAddress(addr) {
  if (!addr) return { addr1: '', addr2: '', city: '', state: '', pincode: '' };
  const parts = addr.split(',').map(p => p.trim()).filter(Boolean);

  // Extract 6-digit pincode (may be appended with dash/space)
  // Same pincode rule as every other courier path (utils/np-normalize
  // pickPincode): two different codes in one address are resolved by the state
  // it names, or left blank so the booking fails instead of misrouting.
  const pincode = pickPincode(addr).pincode;
  for (let i = parts.length - 1; pincode && i >= 0; i--) {
    const m = parts[i].match(new RegExp('\\b' + pincode + '\\b'));
    if (m) {
      const cleaned = parts[i].replace(m[0], '').replace(/[-–\s]+$/, '').trim();
      if (cleaned) parts[i] = cleaned; else parts.splice(i, 1);
      break;
    }
  }

  const n = parts.length;
  const state = n >= 1 ? parts[n - 1] : '';
  const city  = n >= 2 ? parts[n - 2] : state;
  const addr1 = n >= 3 ? parts.slice(0, n - 2).join(', ') : (n === 2 ? parts[0] : '');
  return { addr1: addr1 || city, addr2: '', city, state, pincode };
}

// Flat 400g / 15×10×5 for every shipment regardless of qty or product mix.
function estimateDims(_cartItems) {
  return { weight: 400, length: 15, breadth: 10, height: 5 };
}

// ── NimbusPost API helpers ─────────────────────────────────────────────────
// NimbusPost Partners API — POST /v1/users/login → Authorization: Bearer {token}
// (Old x-api-key + NP-API-SECRET format is no longer accepted by NimbusPost)
async function npFetch(path, { method = 'GET', token, body, ms = 6500 } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  // Hard per-call timeout: without it a single hung NimbusPost call holds the
  // function until Netlify's 10s gateway limit kills it — an opaque 502 with no
  // hint of which step stalled. Fail fast with a named step instead.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  let res;
  try {
    res = await fetch(`${NP_BASE}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      return { ok: false, status: 599, data: { message: `NimbusPost ${path} timed out after ${Math.round(ms / 1000)}s — their API is slow right now, try again shortly` } };
    }
    throw err;
  }
  clearTimeout(timer);
  let data;
  try { data = await res.json(); } catch { data = {}; }
  return { ok: res.ok, status: res.status, data };
}

// Auth token cached across warm invocations — login costs ~1-2s of the 10s
// function budget, and the bulk-ship flow calls this function once per batch.
let _npTokenCache = { token: null, at: 0 };
const NP_TOKEN_TTL_MS = 10 * 60 * 1000;
let _npWarehouseCache = null;   // warehouse id survives warm invocations

async function resolveWarehouseId(token) {
  let warehouseId = process.env.NIMBUSPOST_WAREHOUSE_ID
    ? parseInt(process.env.NIMBUSPOST_WAREHOUSE_ID, 10)
    : _npWarehouseCache;
  if (!warehouseId) {
    const warehouses = await npGetWarehouses(token);
    if (!warehouses.length) throw new Error('No warehouses found in NimbusPost. Please add one at ship.nimbuspost.com → Settings → Warehouses.');
    warehouseId = warehouses[0].id || warehouses[0].warehouse_id;
    _npWarehouseCache = warehouseId;
    console.log(`Auto-selected warehouse: ${warehouseId} (${warehouses[0].name || ''})`);
  }
  return warehouseId;
}

async function npAuthenticate() {
  if (_npTokenCache.token && Date.now() - _npTokenCache.at < NP_TOKEN_TTL_MS) {
    return _npTokenCache.token;
  }
  const email    = process.env.NIMBUSPOST_EMAIL;
  const password = process.env.NIMBUSPOST_PASSWORD;
  if (!email || !password) throw new Error('NIMBUSPOST_EMAIL / NIMBUSPOST_PASSWORD env vars not set');

  const { ok, data } = await npFetch('/users/login', {
    method: 'POST',
    body: { email, password },
  });
  // Response: { status: true, data: "JWT_TOKEN_STRING" }
  const token = data.data || data.token;
  if (!ok || !token) throw new Error(`NimbusPost login failed: ${JSON.stringify(data)}`);
  _npTokenCache = { token, at: Date.now() };
  return token;
}

async function npGetWarehouses(token) {
  // Try Partners API endpoint first
  const r1 = await npFetch('/client/warehouses', { token });
  if (r1.ok) return Array.isArray(r1.data?.data) ? r1.data.data : (Array.isArray(r1.data) ? r1.data : []);

  // Fallback: some accounts use /warehouses
  const r2 = await npFetch('/warehouses', { token });
  if (r2.ok) return Array.isArray(r2.data?.data) ? r2.data.data : (Array.isArray(r2.data) ? r2.data : []);

  throw new Error(
    `NimbusPost warehouses API not accessible (${r1.status}). ` +
    `Fix: In Netlify env vars, set NIMBUSPOST_WAREHOUSE_ID to your warehouse ID ` +
    `(find it at ship.nimbuspost.com → Settings → Warehouses). ` +
    `This will skip the warehouse API call entirely. ` +
    `Raw error: ${JSON.stringify(r1.data).slice(0, 200)}`
  );
}

// Pickup pincode. The API REQUIRES `origin` — without it the call returns
// status:false and an empty list, which reads exactly like "nothing serviceable".
// /client/warehouses is 403 on this account (hence the hardcoded
// NIMBUSPOST_WAREHOUSE_ID), so the pincode cannot be looked up and lives here.
const NP_ORIGIN_PINCODE = process.env.NIMBUSPOST_ORIGIN_PINCODE || '110006';

/**
 * The payload here was wrong in every field name and omitted `origin`
 * entirely, so it returned ZERO couriers for every pincode — verified against
 * the API: pincode 126102 gives 54 COD couriers with the correct payload and 0
 * with the old one. Combined with a ReferenceError in the handler, this endpoint
 * had been dead since 2026-06-28 and the breakage went unnoticed because real
 * shipping runs through the panel push + AWB sync instead.
 *
 * `order_amount` matters for COD: couriers gate on the collectable value, so
 * quoting with 0 would return a different (or empty) courier set than the one
 * that can actually carry the shipment.
 */
async function npServiceability(token, { destination_pincode, weight, is_cod, order_amount = 0 }) {
  const { ok, data } = await npFetch('/courier/serviceability', {
    method: 'POST',
    token,
    body: {
      origin: String(NP_ORIGIN_PINCODE),
      destination: String(destination_pincode),
      payment_type: is_cod ? 'cod' : 'prepaid',
      order_amount: Number(order_amount) || 0,
      weight: Number(weight) || 300,
      length: 15,
      breadth: 10,
      height: 5,
    },
  });
  if (!ok) throw new Error(`NimbusPost serviceability failed: ${JSON.stringify(data)}`);
  // Returns array of couriers with id, name, rate
  return Array.isArray(data.data) ? data.data : (Array.isArray(data) ? data : []);
}

async function npCreateShipment(token, payload) {
  const { ok, data } = await npFetch('/shipments', {
    method: 'POST',
    token,
    body: payload,
  });
  if (!ok || !data.awb_number) {
    throw new Error(`NimbusPost shipment creation failed: ${JSON.stringify(data)}`);
  }
  return { awb: data.awb_number, courier_name: data.courier_name || payload.courier_name || '' };
}

// ── Core: ship a single order ──────────────────────────────────────────────
async function shipOrder(supabase, token, warehouseId, order, forceCourierId, guardOpts = {}) {
  // One order, one parcel: refuses an AWB anywhere, a live XpressBees panel
  // booking, or an iThink push. Throws, so every caller reports it as a failure.
  await assertBookable(order, 'nimbuspost', guardOpts);
  const addressFix = await ensureOrderAddress(supabase, order);
  const orderId = order.razorpay_order_id || order.id;
  // The shared reader: it also puts back street text split off as city or state.
  const read = await enrichAddress(sharedParse(order.customer_address || ''));
  const { city, state, pincode } = read, addr1 = read.address || city, addr2 = '';

  if (!pincode) throw new Error(`Cannot determine pincode for order ${orderId}`);

  const { weight, length, height, breadth } = estimateDims(order.cart_items);
  const amountRs = order.amount_paise ? Math.round(order.amount_paise / 100) : 0;

  // For partial COD, order.amount_paise is only the 10% deposit already paid
  // online — the courier must collect the OUTSTANDING BALANCE at the door, not
  // that deposit. The balance (and full order value) live in cart_items[0]._payment,
  // written by verify-payment. Mirror nimbuspost-order-push.js so the panel push
  // and the direct-AWB push always agree. Once an AWB is assigned the courier
  // won't let us change the collectable amount, so it MUST be right here.
  const _pm = (Array.isArray(order.cart_items) && order.cart_items[0] && order.cart_items[0]._payment) || {};
  const partialBalanceRs = Math.round(Math.max(0, Number(_pm.balance || 0)));
  const partialFullRs    = Math.round(Math.max(0, Number(_pm.full_total || 0))) || (partialBalanceRs + amountRs);

  // COD is decided by WHETHER THERE IS STILL MONEY TO COLLECT, not by which
  // status label the order happens to be wearing.
  //
  // This used to be `status in (cod_pending, partial_cod_pending)`. Any other
  // status on an unpaid order — most easily 'confirmed', which the admin's
  // Update-status dropdown sets — fell through to prepaid and the shipment went
  // out with collectable_amount 0. The courier then delivers without collecting
  // a rupee and the sale is simply lost. 36 real orders shipped that way before
  // this was caught.
  //
  // Order matters here: a partial-COD deposit IS a captured online payment, so
  // the partial test must run BEFORE the prepaid test or every partial COD would
  // look fully paid and collect nothing.
  // A replacement's cart is copied from the original order, so _payment (and
  // with it a partial-COD balance the customer already settled) rides along.
  // Excluding replacements here is what stops a free reship from being sent out
  // collecting the original order's balance a second time.
  const isReplacement = isReplacementOrder(order);
  const isPartialCod = !isReplacement && (order.status === 'partial_cod_pending'
    || Number(order.advance_paid_paise || 0) > 0
    || partialBalanceRs > 0);
  // Fully prepaid = a gateway payment covering the whole order (razorpay_payment_id
  // holds PhonePe ids too — see phonepe-refund.js), or an explicit 'paid'.
  const fullyPrepaid = !isPartialCod
    && (Boolean(order.razorpay_payment_id) || String(order.status || '').toLowerCase() === 'paid'
      || require('./utils/pay-later-kind').isPayLater(order));
  // Every replacement is a prepaid fulfilment shipment. A non-zero amount on
  // one is its declared value, not permission to collect cash at the door.
  const isCOD = !isReplacement && (isPartialCod || (!fullyPrepaid && amountRs > 0));

  if (isPartialCod && partialBalanceRs <= 0) {
    // Fail closed rather than ship a partial-COD order collecting the wrong
    // amount (₹0 or the deposit). Re-push from the order or check _payment meta.
    throw new Error(`Partial-COD order ${orderId} is missing its balance metadata (cart_items[0]._payment.balance); refusing to assign an AWB with a wrong collectable amount.`);
  }

  // order_amount = declared value of goods (full order); collectable_amount = cash to collect.
  // A free replacement has amount_paise 0, which would declare a ₹0 parcel —
  // fall back to what the books are worth for the declared value only. The
  // collectable stays 0 because isCOD is false.
  const replacementValueRs = isReplacement
    ? Math.round((Array.isArray(order.cart_items) ? order.cart_items : [])
      .reduce((sum, i) => sum + (Number(i?.price || 0) * Math.max(1, Number(i?.qty || i?.quantity || 1))), 0))
    : 0;
  const orderValueRs      = isPartialCod ? partialFullRs : (amountRs || replacementValueRs);
  const collectableAmount = isPartialCod ? partialBalanceRs : (isCOD ? amountRs : 0);

  // ── Serviceability → pick courier by PRIORITY ladder ─────────────────────
  // The store ships with a fixed courier preference order; the first preference
  // that is serviceable for this pincode wins. If NONE of the preferred
  // couriers serve the pincode, the order is left UNSHIPPED (reported in
  // failures with the available alternatives) — no silent cheapest fallback.
  // Match: every word of the preference must appear in the NimbusPost courier
  // name (case-insensitive), so "delhivery surface dt" matches
  // "Delhivery Surface DT 500gm" but not "Delhivery Air".
  // Override the ladder without a deploy via env NIMBUS_COURIER_PRIORITY
  // (comma-separated preference names).
  // A courier that already returned this customer's parcel is never used again
  // (utils/avoid-courier); a courier given only by number cannot be checked.
  const avoided = avoidedBy(order);
  if (avoided.length && forceCourierId) throw new Error(`${reasonFor(avoided)}: book it without naming a courier`);
  let courierId   = forceCourierId;
  let courierName = '';

  if (!courierId) {
    const priority = (process.env.NIMBUS_COURIER_PRIORITY ||
      'delhivery surface dt, xpressbees surface, dtdc, amazon, shadowfax')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

    const couriers = await npServiceability(token, {
      destination_pincode: pincode,
      weight,
      is_cod: isCOD,
      // Quote on the amount the courier will actually have to collect.
      order_amount: collectableAmount || orderValueRs,
    });
    if (!couriers.length) throw new Error(`No couriers serviceable for pincode ${pincode}`);

    const available = couriers.filter(c => c.is_active !== false && c.is_available !== false && !isAvoided(avoided, c.name || c.courier_name));
    const nameOf = (c) => String(c.name || c.courier_name || '').toLowerCase();

    let best = null, matchedPref = '';
    for (const pref of priority) {
      const words = pref.split(/\s+/);
      const hit = available.find(c => { const n = nameOf(c); return words.every(w => n.includes(w)); });
      if (hit) { best = hit; matchedPref = pref; break; }
    }

    if (!best) {
      const names = available.map(c => c.name || c.courier_name).filter(Boolean).join(', ') || 'none';
      throw new Error(
        `No preferred courier (${priority.join(' → ')}) serves pincode ${pincode} — left unshipped. ` +
        `Serviceable there: ${names}`
      );
    }

    courierId   = best.id || best.courier_id;
    courierName = best.name || best.courier_name || '';
    console.log(`[nimbuspost-ship] ${orderId} → ${courierName} (matched "${matchedPref}", ₹${best.total_charges ?? '?'})`);
  }

  // ── Build products list ──────────────────────────────────────────────────
  // cart_items may arrive as an array (jsonb) OR a JSON string (text column /
  // some writers). The other two push paths parse both via parseItems; this one
  // used Array.isArray only, so a stringified cart silently collapsed to a single
  // "Books" line on the AWB. Parse defensively so every book ships on its own row.
  // booksToShip parses both, and leaves out a book that was refunded.
  const cartItems = booksToShip(order);
  const products  = cartItems.length
    ? cartItems.map(i => ({
        product_name: sanitizeForCourier(i.title || i.name || 'Book'),
        sku:          i.sku   || '',
        qty:          i.qty   || 1,
        unit_price:   i.price || 0,
      }))
    : [{ product_name: 'Books', sku: '', qty: 1, unit_price: amountRs }];

  // ── Create shipment ──────────────────────────────────────────────────────
  const payload = {
    order_number:          orderId,
    payment_type:          isCOD ? 'cod' : 'prepaid',
    order_amount:          orderValueRs,
    collectable_amount:    collectableAmount,
    weight,
    length,
    height,
    breadth,
    courier_id:            courierId,
    consignee_name:        order.customer_name  || '',
    consignee_address:     addr1,
    consignee_address_2:   addr2,
    consignee_city:        city,
    consignee_state:       state,
    consignee_pincode:     pincode,
    consignee_phone:       (order.customer_phone || '').replace(/\D/g, '').slice(-10),
    warehouse_id:          warehouseId,
    products,
  };

  const { awb, courier_name } = await npCreateShipment(token, payload);
  const trackingUrl = courierTrackUrl(courier_name || courierName, awb);

  // ── Update Supabase order ────────────────────────────────────────────────
  const assignedAt = new Date().toISOString();
  const shipmentPaymentType = isPartialCod ? 'partial_cod' : (isCOD ? 'cod' : 'prepaid');
  const { error: updErr } = await supabase.from('orders').update({
    status:       'shipped',
    tracking_id:  awb,
    courier_name: courier_name || courierName || 'NimbusPost',
    tracking_url: trackingUrl,
    shipped_at:   assignedAt,
    awb_assigned_at: assignedAt,
    shipment_payment_type: shipmentPaymentType,
  }).eq('id', order.id);

  if (updErr) console.warn('Supabase update warning:', updErr.message);

  // Every booking path tells the customer (owner rule). This one used to stay
  // silent, and NimbusPost's later pickup scan is skipped as shipped→shipped,
  // so nobody heard a thing. Same fire-once claim as xpressbees-ship.
  const notified = updErr ? { skipped: 'order not updated' } : await notifyShipped(supabase, {
    ...order, status: 'shipped', tracking_id: awb, tracking_url: trackingUrl,
    courier_name: courier_name || courierName || 'NimbusPost',
  });

  return { order_id: orderId, awb, courier_name: courier_name || courierName, tracking_url: trackingUrl, notified,
    ...(addressFix.status === 'fixed' ? { corrected_address: order.customer_address, address_fix_reason: addressFix.reason } : {}) };
}

async function notifyShipped(supabase, order) {
  try {
    const claim = await supabase.from('orders')
      .update({ shipped_notified_at: new Date().toISOString() })
      .eq('id', order.id).is('shipped_notified_at', null).select('id');
    if (!claim.error && !(claim.data && claim.data.length)) return { skipped: 'already notified' };
    const sent = await sendShippedNotification(order, {
      awb: order.tracking_id, courier: order.courier_name, trackingUrl: order.tracking_url,
    }).catch((e) => ({ error: e.message }));
    // Nothing reached the customer: release the claim so admin-resend-shipped can retry.
    if (!claim.error && !(sent.whatsapp?.ok || sent.email?.ok)) {
      await supabase.from('orders').update({ shipped_notified_at: null }).eq('id', order.id);
    }
    return { whatsapp: !!sent.whatsapp?.ok, email: !!sent.email?.ok, ...(sent.error ? { error: sent.error } : {}) };
  } catch (e) {
    // A notice problem must never turn a booked shipment into a "failed" one.
    console.error('[nimbuspost-ship] shipped notice:', e.message);
    return { error: e.message };
  }
}

// ── v2 booking (see the handler) ──────────────────────────────────────────
async function shipViaV2(event, supabase, orders, deps = {}) {
  const skipped = [];
  const holdFor = await preorderChecker(supabase);
  const guard = await (deps.bookingGuard || bookingGuard)({ courier: 'nimbuspost' });
  const go = [];
  for (const order of orders) {
    const id = order.razorpay_order_id || order.id;
    const hold = holdFor(order);
    if (hold) { skipped.push({ order_id: id, skipped: true, reason: hold.reason }); continue; }
    if (order.tracking_id) { skipped.push({ order_id: id, skipped: true, reason: 'Already has tracking: ' + order.tracking_id }); continue; }
    const block = guard(order);
    if (block) { skipped.push({ order_id: id, skipped: true, reason: block.reason || block.kind }); continue; }
    go.push(id);
  }
  const failures = [];
  if (!go.length) return { shipped: [], skipped, failures };

  // Into NimbusPost's New tab first (skips any already there).
  const push = await (deps.push || require('./nimbuspost-order-push').handler)({
    httpMethod: 'POST', headers: event.headers || {}, body: JSON.stringify({ order_ids: go }),
  });
  let pushed = {};
  try { pushed = JSON.parse(push.body || '{}'); } catch { /* reported below */ }
  if (push.statusCode !== 200) {
    return { shipped: [], skipped, failures: go.map((order_id) => ({ order_id, error: `Push to NimbusPost failed: ${pushed.error || 'HTTP ' + push.statusCode}` })) };
  }
  const sum = pushed.summary || {};
  const refused = new Map();
  for (const line of [...(sum.errors || []), ...(sum.booked_elsewhere || [])]) {
    const m = String(line).match(/^([^:]+):\s*(.*)$/);
    if (m) refused.set(m[1].trim().toUpperCase(), m[2]);
  }
  for (const id of go) if (refused.has(String(id).toUpperCase())) failures.push({ order_id: id, error: `Not pushed to NimbusPost: ${refused.get(String(id).toUpperCase())}` });
  const ids = go.filter((id) => !refused.has(String(id).toUpperCase()));
  if (!ids.length) return { shipped: [], skipped, failures };
  if (sum.pushed) await new Promise((r) => setTimeout(r, deps.settleMs ?? 3000));

  const out = await (deps.shipNamed || npAuto.shipNamed)({ call: deps.call || v2.makeV2Caller(), supabase }, ids, deps);
  const shipped = out.booked.map((b) => ({
    order_id: b.order_id, awb: b.awb, courier_name: b.courier,
    tracking_url: buildTrackingUrl({ courier: b.courier, awb: b.awb, orderNumber: b.order_id }),
    saved: b.saved, notified: b.notified, ...(b.save_error ? { save_error: b.save_error } : {}),
  }));
  for (const f of out.failed) failures.push({ order_id: f.order_id, error: f.kind === 'wallet' ? `NimbusPost wallet is too low: ${f.error}` : f.error });
  for (const id of out.missing) failures.push({ order_id: id, error: 'Pushed, but not found in NimbusPost\'s New tab yet. Try again in a minute.' });
  for (const b of out.booked_already) skipped.push({ order_id: b.order_id, skipped: true, reason: `NimbusPost already has AWB ${b.awb} for it (not saved here; check it)` });
  return { shipped, skipped, failures, ...(out.stop ? { stopped: out.stop } : {}) };
}

// ── CORS / auth helpers ───────────────────────────────────────────────────
const CORS_HEADERS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
  'Content-Type': 'application/json',
};

function json(statusCode, body) {
  return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(body) };
}

// ── Handler ───────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  if (event.httpMethod !== 'POST')    return json(405, { error: 'Method not allowed' });

  // Fail closed via centralised gate (signed token preferred, legacy key OK).
  // Anyone hitting this can push real shipments and burn courier credits.
  // CORS_HEADERS, not CORS — the latter is not defined in this file, so this
  // line threw ReferenceError on every single call and the endpoint has been
  // dead since the auth gate was centralised (d5bf10a65f, 2026-06-28).
  const _adminBlock = requireAdmin(event, CORS_HEADERS); if (_adminBlock) return _adminBlock;

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }

  const { order_id, order_ids, action, courier_id: forceCourierId } = body;
  const ids = order_ids || (order_id ? [order_id] : []);
  if (!ids.length) return json(400, { error: 'Provide order_id or order_ids' });

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // ── Fetch orders from Supabase ──────────────────────────────────────
    const { data: orders, error: fetchErr } = await supabase
      .from('orders')
      .select('*')
      .in('razorpay_order_id', ids);

    if (fetchErr) throw fetchErr;
    if (!orders?.length) return json(404, { error: 'No orders found for given IDs' });

    // ── Book (v2) ───────────────────────────────────────────────────────
    // The v1 create-shipment call below refuses every order since NimbusPost
    // changed it ("Consignee name is required", 13 Dec 2026). Booking now goes
    // the way Auto-ship does: push into NimbusPost's New tab, then
    // /v2/shipments/book on Delhivery Surface DT > DTDC > Ekart > Shadowfax > DT Stressed.
    if (action !== 'serviceability' && !forceCourierId && v2.configured()) {
      return json(200, await shipViaV2(event, supabase, orders));
    }

    // ── Authenticate with NimbusPost ────────────────────────────────────
    const token = await npAuthenticate();

    // ── Resolve warehouse (cached across warm invocations — the lookup is
    //    another NP round-trip out of the 10s budget) ───────────────────────
    const warehouseId = await resolveWarehouseId(token);

    // ── Serviceability preview (no shipment creation) ───────────────────
    if (action === 'serviceability') {
      const order  = orders[0];
      const { pincode } = parseAddress(order.customer_address || '');
      const { weight }  = estimateDims(order.cart_items);
      // Same money-based test as shipOrder — a serviceability preview that
      // disagreed with the actual push would quote the wrong couriers.
      const _svcPm = (Array.isArray(order.cart_items) && order.cart_items[0] && order.cart_items[0]._payment) || {};
      const _svcPartial = order.status === 'partial_cod_pending'
        || Number(order.advance_paid_paise || 0) > 0
        || Number(_svcPm.balance || 0) > 0;
      const _svcPrepaid = !_svcPartial
        && (Boolean(order.razorpay_payment_id) || String(order.status || '').toLowerCase() === 'paid'
          || require('./utils/pay-later-kind').isPayLater(order));
      const isCOD = _svcPartial || (!_svcPrepaid && Number(order.amount_paise || 0) > 0);

      const couriers = await npServiceability(token, {
        destination_pincode: pincode, weight, is_cod: isCOD,
        order_amount: isCOD ? Math.round(Number(order.amount_paise || 0) / 100) : 0,
      });
      return json(200, {
        pincode,
        weight_g: weight,
        is_cod: isCOD,
        couriers: couriers.map(c => ({
          id:           c.id || c.courier_id,
          name:         c.name || c.courier_name,
          rate:         c.total_charges || c.rate,
          estimated_delivery: c.estimated_delivery || c.etd,
        })),
      });
    }

    // ── Create shipments ────────────────────────────────────────────────
    const results  = [];
    const failures = [];
    const holdFor  = await preorderChecker(supabase);

    for (const order of orders) {
      const hold = holdFor(order);
      if (hold) {
        results.push({ order_id: order.razorpay_order_id || order.id, skipped: true, reason: hold.reason });
        continue;
      }
      // Skip already-shipped orders
      if (order.tracking_id) {
        results.push({ order_id: order.razorpay_order_id || order.id, skipped: true, reason: 'Already has tracking: ' + order.tracking_id });
        continue;
      }
      try {
        const result = await shipOrder(supabase, token, warehouseId, order, forceCourierId);
        results.push(result);
      } catch (err) {
        console.error(`Failed to ship order ${order.razorpay_order_id || order.id}:`, err.message);
        failures.push({ order_id: order.razorpay_order_id || order.id, error: err.message });
      }
    }

    return json(200, {
      shipped:  results.filter(r => !r.skipped),
      skipped:  results.filter(r =>  r.skipped),
      failures,
    });

  } catch (err) {
    console.error('nimbuspost-ship error:', err);
    return json(500, { error: err.message });
  }
};

// Internals shared with nimbuspost-ship-bulk-background (which runs the same
// per-order pipeline without the 10s synchronous-function limit).
module.exports.shipOrder          = shipOrder;
module.exports.shipViaV2          = shipViaV2;
module.exports.npAuthenticate     = npAuthenticate;
module.exports.resolveWarehouseId = resolveWarehouseId;

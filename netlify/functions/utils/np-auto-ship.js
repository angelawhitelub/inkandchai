/**
 * NimbusPost half of the owner's Auto-ship (30 Nov 2026): "after xb shipping
 * and np order pushed the same shall be done with np. the program shall
 * recharge with the amount required via cod remittance then should first
 * attempt to ship via delhivery surface dt, then with dtdc surface and lastly
 * with ekart." Shadowfax added as the 4th choice the same night, Delhivery
 * Surface DT Stressed as the 5th on 24 Dec 2026.
 *
 *   list   NimbusPost orders waiting in New (no AWB) whose order is ours, still
 *          unshipped, not held (pre-order / handling time / cancel asked) and
 *          passes the booking guard (no AWB anywhere, XpressBees panel not
 *          booked). One NimbusPost copy per order.
 *   quote  POST /v2/serviceability per order: which of Delhivery Surface DT,
 *          DTDC Surface, Ekart, Shadowfax, DT Stressed serve it, and the price (GST-exclusive, so
 *          +18% for the wallet).
 *   fund   GET /v2/wallet/balance; if short, recharge the shortfall + buffer
 *          from COD remittance: POST /finance/api/v1/remittance/recharge
 *          {amount} (the panel's own "Recharge from COD remittance" call; our
 *          API key is accepted). Never retried once started.
 *   book   POST /v2/shipments/book {order_id, courier_id} in that order of
 *          couriers, the next one only when one refuses. A courier that already
 *          returned this customer's parcel is left out (utils/avoid-courier). The AWB is saved on
 *          our order (status shipped) and the customer gets the shipped
 *          WhatsApp + email, like every booking path.
 *
 * NimbusPost allows 60 calls a minute per key: calls are spaced GAP_MS apart.
 */
const v2 = require('./nimbuspost-v2');
const { baseNumber } = require('./nimbuspost-order-cancel');
const { avoidedBy, isAvoided, reasonFor } = require('./avoid-courier');

const PREFERRED = [
  { key: 'dt', id: '6a0d96ef27ad772d357b22cc', code: 'delhivery-218', name: 'Delhivery Surface DT' },
  { key: 'dtdc', id: '6a0d96ef27ad772d357b22c0', code: 'dtdc-surface-new-80', name: 'DTDC Surface' },
  { key: 'ekart', id: '6a0d96ef27ad772d357b22b8', code: 'ekart-15', name: 'Ekart' },
  // 4th, owner 30 Nov: the plain "Shadowfax", not "Shadowfax-Surface 1 K.G".
  { key: 'sfx', id: '6a0d96ef27ad772d357b22b6', code: 'shadowfax-4', name: 'Shadowfax' },
  // 5th and last, owner 24 Dec 2026 ("delhivery surface stressed dt").
  { key: 'dts', id: '6a0d96ef27ad772d357b230a', code: 'delhivery-370', name: 'Delhivery Surface DT_Stressed' },
];
// Amazon channel orders (owner, 9 Dec 2026): "ship amazon channel orders in
// nimbuspost from today onwards ... no amazon order shall be shipped via ekart
// since amazon does not accept ekart awb". They are not in our orders table,
// so no booking guard / AWB save / customer message: Amazon tells its buyer.
// Owner, same night: the 75 from 8 Dec too.
const AMAZON_FROM = Date.parse('2026-12-07T18:30:00Z');   // 8 Dec 2026 00:00 IST
const AMAZON_NEVER = new Set(['ekart']);
const AMAZON_NUMBER = /^\d{3}-\d{7}-\d{7}$/;
/** Pure: is this NimbusPost row an Amazon channel order? */
function isAmazonRow(r) {
  if (!r) return false;
  const ch = [r.channel_type, r.channel_name, r.channel && r.channel.name, r.channel_code].filter(Boolean).join(' ');
  return /amazon/i.test(ch) || AMAZON_NUMBER.test(String(r.order_number || '').trim());
}
const GST = 0.18;
const BUFFER = 200;
const GAP_MS = 1100;
const DAYS = 7;                       // owner, 30 Nov: only orders of the last 7 days
// Every number an order can have in NimbusPost. The search is case-sensitive and
// re-pushes go in as '-c' (24 Dec 2026: six were in New and never found).
const NUMBERS = ['', '-c', '-c1', '-c2', '-c3', '-C', '-C1', '-C2', '-C3'];
const UNSHIPPED = ['paid', 'confirmed', 'cod_pending', 'partial_cod_pending', 'replacement_pending'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const errText = (out) => String((out && out.data && out.data.error && (out.data.error.detail || out.data.error.title || out.data.error.code))
  || (out && out.data && out.data.message) || (out && out.raw) || '').slice(0, 200);

/** Pure: the preferred couriers this quote offers, in the owner's order. `avoid`: couriers that already returned it. */
function rankCouriers(available, { amazon = false, avoid = [] } = {}) {
  const out = [];
  for (const p of PREFERRED) {
    if (amazon && AMAZON_NEVER.has(p.key)) continue;
    if (isAvoided(avoid, p.name)) continue;
    const c = (available || []).find((x) => x && (x.courierId === p.id || x.courierCode === p.code || x.courierName === p.name));
    if (c) out.push({ key: p.key, id: c.courierId || p.id, name: c.courierName || p.name, paise: num(c.result && c.result.totalPaise) });
  }
  return out;
}

/** Pure: the row, with the couriers that already returned this customer's parcel (utils/avoid-courier). */
function withAvoid(row, order) {
  const avoid = avoidedBy(order);
  return avoid.length ? { ...row, avoid } : row;
}

/** Pure: grams from a NimbusPost package weight (kg under 30, else grams). */
function grams(w) {
  const n = num(w);
  if (!n || n <= 0) return 500;
  return n < 30 ? Math.round(n * 1000) : Math.round(n);
}

/** Pure: the compact row kept in the job for one NimbusPost order. */
function slimNp(r) {
  const s = r.shipping_address || {};
  const p = r.package || {};
  return {
    np_id: String(r.order_id), number: String(r.order_number || ''), order_id: baseNumber(r.order_number),
    pin: String(s.pincode || ''), pay: /pre/i.test(String(r.payment_mode || '')) ? 'prepaid' : 'cod',
    value: num(r.total_amount) || num(r.order_collectable_amount) || 500,
    g: grams(p.chargeable_weight || p.weight), l: num(p.length) || 10, w: num(p.width) || 10, h: num(p.height) || 5,
    ...(isAmazonRow(r) ? { amazon: true } : {}),
  };
}

async function pickupPincode(call) {
  const out = await call('/v2/warehouses');
  const d = out.data && out.data.data;
  const items = (d && (d.items || d)) || [];
  const list = Array.isArray(items) ? items : [];
  const w = list.find((x) => x && x.is_primary) || list.find((x) => x && /active/i.test(String(x.status || ''))) || list[0];
  const pin = w && w.address && w.address.pincode;
  if (!pin) throw new Error(`Could not read the NimbusPost pickup warehouse (HTTP ${out.httpStatus}).`);
  return String(pin);
}

/**
 * NimbusPost New orders that are ours and ready. deps.listCandidates(supabase,
 * days) -> { ready:[{order_id}], held } (xpressbees-ship), deps.guard(order) ->
 * null | {reason} (booking-guard, courier 'nimbuspost').
 */
async function listShippable({ call, supabase }, deps = {}) {
  const now = deps.now || Date.now();
  const rows = await (deps.listOrders || v2.listOrders)(call, {
    order_status: 'all', date_from: new Date(now - DAYS * 86400e3).toISOString(), date_to: new Date(now).toISOString(),
  }, { max: 3000 });
  const { ready } = await deps.listCandidates(supabase, DAYS, { reship: true });
  // Courier-cancelled orders (owner, 7 Dec: auto-ship them): NimbusPost puts
  // their order back to New under its old date, outside the window above, so
  // they are fetched by order number (plain and push suffixes).
  // Pre-orders placed before that window come in under their old date too.
  const reshipIds = (ready || []).filter((o) => o.reship || o.late_preorder).map((o) => String(o.order_id).toUpperCase());
  for (let i = 0; i < reshipIds.length; i += 20) {
    const numbers = reshipIds.slice(i, i + 20).flatMap((id) => NUMBERS.map((x) => id + x));
    const more = await (deps.listOrders || v2.listOrders)(call, {
      order_number: numbers.join(','), date_from: new Date(now - 89 * 86400e3).toISOString(), date_to: new Date(now).toISOString(),
    }, { max: 500, pageSize: 200 });
    const have = new Set(rows.map((r) => String(r && r.order_id)));
    for (const r of more || []) if (r && !have.has(String(r.order_id))) rows.push(r);
  }
  const fresh = rows.filter((r) => r && r.order_id && String(r.status_tab || '').toLowerCase() === 'new' && !(r.shipment && r.shipment.awb));
  const readySet = new Set((ready || []).map((o) => String(o.order_id).toUpperCase()));
  const byNumber = new Map();
  const skipped = { not_ready: [], duplicate: [], blocked: [], amazon_before: [] };
  const amazon = new Map();
  for (const r of fresh) {
    const s = slimNp(r);
    if (s.amazon) {
      const at = Date.parse(r.order_date || r.created_at || '');
      if (!(at >= AMAZON_FROM)) { skipped.amazon_before.push(s.number); continue; }
      if (amazon.has(s.order_id)) { skipped.duplicate.push(s.number); continue; }
      amazon.set(s.order_id, s);
      continue;
    }
    if (!readySet.has(s.order_id)) { skipped.not_ready.push(s.number); continue; }
    if (byNumber.has(s.order_id)) { skipped.duplicate.push(s.number); continue; }
    byNumber.set(s.order_id, s);
  }
  const ids = [...byNumber.keys()];
  const orders = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase.from('orders').select('*').in('razorpay_order_id', ids.slice(i, i + 200));
    if (error) throw new Error(`orders lookup failed: ${error.message}`);
    orders.push(...(data || []));
  }
  const byId = new Map(orders.map((o) => [String(o.razorpay_order_id).toUpperCase(), o]));
  const guard = deps.guard ? await deps.guard() : () => null;
  const list = [];
  for (const [id, s] of byNumber) {
    const o = byId.get(id);
    if (!o) { skipped.not_ready.push(s.number); continue; }
    const block = guard(o);
    if (block) { skipped.blocked.push(`${s.number}: ${block.reason || block.kind}`); continue; }
    list.push(withAvoid(s, o));
  }
  list.push(...amazon.values());
  return { new_in_np: fresh.length, list, skipped, amazon: amazon.size };
}

/** Quote a chunk; each row gets .couriers (ranked) or .none. */
async function quoteChunk(call, rows, { pickup }, deps = {}) {
  const wait = deps.sleep || sleep;
  const out = [];
  for (const r of rows) {
    const q = await call('/v2/serviceability', { method: 'POST', body: {
      pickupPincode: pickup, deliveryPincode: r.pin, paymentMode: r.pay, order_value: r.value,
      packages: [{ weight: r.g, length: r.l, width: r.w, height: r.h }], courierType: 'surface',
    } });
    const d = q.data && q.data.data;
    if (q.httpStatus !== 200 || !d) out.push({ ...r, error: errText(q) || `HTTP ${q.httpStatus}` });
    else {
      const couriers = (deps.rank || rankCouriers)(d.available, { amazon: !!r.amazon, avoid: r.avoid || [] });
      out.push(couriers.length ? { ...r, couriers } : { ...r, none: true });
    }
    await wait(GAP_MS);
  }
  return out;
}

/** Pure: rupees to keep in the wallet for these quotes (cheapest preferred is the first, priced as quoted). */
function freightOf(quoted) {
  const paise = (quoted || []).reduce((s, r) => s + ((r.couriers && r.couriers[0] && r.couriers[0].paise) || 0), 0);
  return Math.ceil((paise / 100) * (1 + GST));
}

async function walletBalance(call) {
  const out = await call('/v2/wallet/balance');
  const d = out.data && out.data.data;
  const b = d ? num(d.usable_balance ?? d.effectiveSpendable ?? d.total_balance) : null;
  if (out.httpStatus !== 200 || b == null) throw new Error(`Could not read the NimbusPost wallet (HTTP ${out.httpStatus}): ${errText(out)}`);
  return b;
}

async function remittanceAvailable(call) {
  const out = await call('/finance/api/v1/remittance/recharge/available');
  const d = out.data && out.data.data;
  return out.httpStatus === 200 && d ? num(d.availableAmount) : null;
}

/**
 * Recharge the shortfall + BUFFER from COD remittance. { amount, recharged,
 * balance, balance_after, available, reason, error }. dryRun = work it out only.
 * `started` (set by the caller before the call) means a previous attempt may
 * have gone through: never recharge again, just re-read the balance.
 */
async function fundNp(call, { freight, dryRun, interrupted = false, uuid }, deps = {}) {
  const out = { freight, buffer: BUFFER };
  try { out.balance = await walletBalance(call); } catch (e) { return { ...out, error: e.message }; }
  if (interrupted) return { ...out, interrupted: true, error: 'An earlier recharge attempt was interrupted; not repeated. Check the NimbusPost wallet.' };
  const need = Math.ceil(freight + BUFFER - out.balance);
  if (need <= 0) return { ...out, amount: 0, reason: 'enough' };
  out.need = need;
  out.available = await remittanceAvailable(call).catch(() => null);
  let amount = need;
  if (out.available != null && amount > out.available) { amount = Math.floor(out.available); out.reason = 'capped_by_remittance'; }
  if (amount <= 0) return { ...out, amount: 0, reason: 'no_remittance' };
  out.amount = amount;
  if (dryRun) return { ...out, reason: out.reason || 'shortfall' };
  const send = async (amt) => call('/finance/api/v1/remittance/recharge', {
    method: 'POST', body: { amount: String(amt) }, ms: 45000,
    headers: { 'Idempotency-Key': uuid || (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now())) },
  });
  let r = await send(amount);
  const code = r.data && r.data.error && r.data.error.code;
  const det = (r.data && r.data.error && r.data.error.details) || {};
  if (code === 'RECHARGE_BELOW_MINIMUM' && num(det.minimumPaise)) {
    const min = Math.ceil(det.minimumPaise / 100);
    if (out.available == null || min <= out.available) { amount = min; out.amount = min; out.raised_to_minimum = true; r = await send(min); }
  }
  out.recharged = r.httpStatus >= 200 && r.httpStatus < 300 && r.data && r.data.success === true;
  if (out.recharged) {
    out.credit = num(r.data.data && r.data.data.creditedAmount);
    out.remittance_number = (r.data.data && r.data.data.remittanceNumber) || '';
  } else out.error = errText(r) || `HTTP ${r.httpStatus}`;
  out.balance_after = await walletBalance(call).catch(() => null);
  out.reason = out.reason || 'shortfall';
  return out;
}

/** Book a chunk: preferred couriers in order, next only on refusal. Saves + notifies. */
async function bookChunk({ call, supabase }, rows, deps = {}) {
  const wait = deps.sleep || sleep;
  const save = deps.saveAwb || saveAwb;
  const booked = [], failed = [];
  let stop = '';
  for (const r of rows) {
    if (stop) { failed.push({ order_id: r.order_id, kind: 'not_sent', error: 'not sent after the wallet ran out' }); continue; }
    const tried = [];
    let done = null;
    for (const c of r.couriers || []) {
      if (r.amazon && AMAZON_NEVER.has(c.key)) continue;   // never, even from an old saved quote
      if (isAvoided(r.avoid, c.name)) { tried.push(`${c.name}: ${reasonFor(r.avoid)}`); continue; }
      const out = await call('/v2/shipments/book', { method: 'POST', body: { order_id: r.np_id, courier_id: c.id }, ms: 45000 });
      await wait(GAP_MS);
      const d = out.data && out.data.data;
      if (out.httpStatus >= 200 && out.httpStatus < 300 && d && d.awb) { done = { c, d }; break; }
      const why = errText(out) || `HTTP ${out.httpStatus}`;
      tried.push(`${c.name}: ${why}`);
      if (/insufficient|wallet|balance/i.test(why)) { stop = 'wallet'; break; }
    }
    if (!done) { failed.push({ order_id: r.order_id, np_id: r.np_id, kind: stop || 'refused', error: tried.join(' | ') || 'no courier' }); continue; }
    const awb = String(done.d.awb);
    const name = done.d.courier_name || done.c.name;
    if (r.amazon) {
      booked.push({ order_id: r.order_id, np_id: r.np_id, awb, courier: name, key: done.c.key, price: num(done.d.price && done.d.price.total), fallback: tried.length, amazon: true });
      continue;
    }
    const saved = await save(supabase, { order_id: r.order_id, awb, courier: name, tracking_url: done.d.tracking_url || '' }, deps)
      .catch((e) => ({ ok: false, error: e.message }));
    booked.push({ order_id: r.order_id, np_id: r.np_id, awb, courier: name, key: done.c.key, price: num(done.d.price && done.d.price.total), fallback: tried.length, saved: !!saved.ok, notified: !!saved.notified, save_error: saved.ok ? undefined : saved.error });
  }
  return { booked, failed, stop };
}

/** AWB onto our order (only while unshipped, no AWB) + the customer's shipped message. */
async function saveAwb(supabase, { order_id: orderId, awb, courier, tracking_url: trackingUrl }, deps = {}) {
  const { buildTrackingUrl } = require('./tracking-url');
  const { data: rows, error: e1 } = await supabase.from('orders').select('*').eq('razorpay_order_id', orderId).limit(1);
  if (e1) return { ok: false, error: e1.message };
  const o = rows && rows[0];
  if (!o) return { ok: false, error: 'order not found' };
  const now = new Date().toISOString();
  const update = {
    status: 'shipped', tracking_id: awb, courier_name: courier,
    tracking_url: trackingUrl || buildTrackingUrl({ courier, awb, orderNumber: o.razorpay_order_id }),
    ...(o.shipped_at ? {} : { shipped_at: now }), awb_assigned_at: now,
  };
  const { data, error } = await supabase.from('orders').update(update).eq('id', o.id).in('status', UNSHIPPED).is('tracking_id', null).select('id');
  if (error) return { ok: false, error: error.message };
  if (!data || !data.length) return { ok: false, error: 'order changed meanwhile; AWB not saved (check it)' };
  // Fire-once mark, as in xpressbees-ship: without it nobody could tell these
  // customers had been told, and a resend would have messaged them twice.
  // The order row was won above (only one caller can fill an empty AWB), so this
  // always sends: a re-booked order still carries the mark of its first parcel,
  // and the customer needs the new tracking number.
  const claim = await supabase.from('orders').update({ shipped_notified_at: now }).eq('id', o.id);
  const send = deps.sendShippedNotification || require('./shipped-notification').sendShippedNotification;
  const n = await send({ ...o, ...update }, { awb, courier, trackingUrl: update.tracking_url }).catch((e) => ({ error: e.message }));
  const reached = !!(n && ((n.whatsapp && n.whatsapp.ok) || (n.email && n.email.ok)));
  // Nothing went out: take the mark off so admin-resend-shipped can retry.
  if (!claim.error && !reached) await supabase.from('orders').update({ shipped_notified_at: null }).eq('id', o.id);
  return { ok: true, notified: reached };
}

/**
 * Book NAMED orders now (admin "Ship via NimbusPost", 13 Dec 2026): the v1
 * create-shipment call nimbuspost-ship used refuses every order ("Consignee
 * name is required..."), so the button now does what Auto-ship does for one
 * list of orders. The orders must already be in NimbusPost's New tab (the
 * caller pushes them first). Same courier order, same AWB save + shipped
 * message. Never recharges: a short wallet stops the run and says so.
 */
async function shipNamed({ call, supabase }, ids, deps = {}) {
  const now = deps.now || Date.now();
  const want = [...new Set((ids || []).map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
  const rows = [];
  for (let i = 0; i < want.length; i += 20) {
    const numbers = want.slice(i, i + 20).flatMap((id) => NUMBERS.map((x) => id + x));
    rows.push(...((await (deps.listOrders || v2.listOrders)(call, {
      order_number: numbers.join(','), date_from: new Date(now - 89 * 86400e3).toISOString(), date_to: new Date(now).toISOString(),
    }, { max: 500, pageSize: 200 })) || []));
  }
  const wanted = new Set(want);
  const byNumber = new Map();
  const booked_already = [];
  for (const r of rows) {
    if (!r || !r.order_id) continue;
    const s = slimNp(r);
    if (!wanted.has(s.order_id)) continue;
    if (r.shipment && r.shipment.awb) { booked_already.push({ order_id: s.order_id, awb: String(r.shipment.awb) }); continue; }
    if (String(r.status_tab || '').toLowerCase() !== 'new' || byNumber.has(s.order_id)) continue;
    byNumber.set(s.order_id, s);
  }
  const missing = want.filter((id) => !byNumber.has(id) && !booked_already.some((b) => b.order_id === id));
  const list = [...byNumber.values()];
  if (!list.length) return { booked: [], failed: [], missing, booked_already, stop: '' };
  // Which of them must not go back to the courier that returned them.
  const { data: ours, error: oursErr } = await supabase.from('orders').select('razorpay_order_id, cart_items').in('razorpay_order_id', list.map((r) => r.order_id));
  if (oursErr) throw new Error(`orders lookup failed: ${oursErr.message}`);
  const byId = new Map((ours || []).map((o) => [String(o.razorpay_order_id).toUpperCase(), o]));
  const pickup = await (deps.pickupPincode || pickupPincode)(call);
  const quoted = await quoteChunk(call, list.map((r) => withAvoid(r, byId.get(r.order_id))), { pickup }, deps);
  const failed = quoted.filter((r) => !r.couriers).map((r) => ({
    order_id: r.order_id, np_id: r.np_id, kind: r.none ? 'no_service' : 'quote',
    error: r.none ? `none of ${PREFERRED.filter((c) => !isAvoided(r.avoid, c.name)).map((c) => c.name).join(', ')} serves pincode ${r.pin}${r.avoid ? ` (${reasonFor(r.avoid)})` : ''}` : r.error,
  }));
  const res = await bookChunk({ call, supabase }, quoted.filter((r) => r.couriers), deps);
  return { booked: res.booked, failed: [...failed, ...res.failed], missing, booked_already, stop: res.stop };
}

module.exports = { shipNamed, NUMBERS, AMAZON_FROM, isAmazonRow, PREFERRED, GST, BUFFER, rankCouriers, grams, slimNp, pickupPincode, listShippable, quoteChunk, freightOf, walletBalance, remittanceAvailable, fundNp, bookChunk, saveAwb };

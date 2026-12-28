/**
 * Fake or missing address -> no full Cash on Delivery at checkout.
 *
 * Owner, 29 Dec 2026: "address validation based blocking of cod for fake
 * orders". Until now such an order was accepted, held, asked for its address
 * and cancelled after 24 h (utils/address-ask). Now it cannot be placed as
 * full COD at all; paying 10% (partial COD) or online stays open.
 *
 * What counts, measured on COD orders placed 1 Sep - 28 Dec 2026 (parcels that
 * were delivered or came back; other COD orders: RTO 25%):
 *   missing  no house, street or area, only city / state / pincode
 *            ("House", "Kolkata")                              RTO 56%
 *   tiny     under 5 characters, a bare house number ("113")   RTO 76%
 *   made up  no number and every word unlike any address we
 *            ever delivered to ("Jdhfhdjdidjjdhdud")           RTO 80%, rare
 *   Together 256 orders in four months: 62 came back, 28 were delivered.
 *   google   OFF until tested on past orders (rule.google): short with no
 *            number (utils/cod-weak-address), where short is not normal for the
 *            pincode, AND Google Maps cannot place it. Google lists India as
 *            "preview" for address checks (Dec 2026), so it only warns the
 *            customer for now and never stops an address with a number.
 *   returned an earlier COD parcel to this same address came back and none was
 *            ever delivered there, unless the courier never really tried
 *            (utils/returned-address, rebuilt nightly)          RTO 43%, rare
 * NOT blocked: a real place name without a house number ("Kharadi, Pune").
 * That is the owner's separate short-address rule, off since 18 Dec 2026; the
 * 24 h address question still covers those orders.
 *
 * A phone with a delivered order is never stopped. The answer uses the code
 * and wording of the short-address rule, so the checkout already knows it and
 * the customer is not told it is about the address (owner, 17 Dec 2026).
 *
 * Switch: KV catalog `cod-fake-address` { on, google }; missing = on, google off. Every read error
 * fails OPEN. Stopped checkouts are kept 45 days in the KV store `cod-fake`
 * so the owner can see who was stopped (admin -> Tools -> COD blocklist).
 */
'use strict';

const crypto = require('crypto');
const { addressRisk } = require('./address-risk');
const { thinAddress } = require('./address-thin');
const weak = require('./cod-weak-address');
const { returnedAddress } = require('./returned-address');

const RULE_KEY = 'cod-fake-address';
const LOG_STORE = 'cod-fake';
const LOG_TTL = 45 * 86400;

const cleanRule = (v) => ({ on: !(v && v.on === false), google: !!(v && v.google === true), updated_at: (v && v.updated_at) || null });
const readRule = async (store) => cleanRule(await (store || require('@netlify/blobs').getStore('catalog')).get(RULE_KEY, { type: 'json' }));

const pinOf = (address) => (String(address || '').match(/\b\d{6}\b/g) || []).pop() || '';

/** Pure: { kind: 'missing'|'tiny'|'made_up', why } or null. Without a model only missing / tiny are judged. */
function fakeAddress(address, model) {
  const r = addressRisk(address, model);
  if (r.risk === 'missing') return { kind: 'missing', why: r.why };
  if (r.risk === 'fake') return { kind: 'made_up', why: r.why };
  if (r.tiny) return { kind: 'tiny', why: r.why };
  return null;
}

/** Google's saved answer for this address (the checkout asked a moment ago); never a new paid lookup. */
async function googleVerdict(address) {
  if (!process.env.GOOGLE_MAPS_API_KEY) return null;
  const c = await require('./address-validation').checkAddress({ address, pincode: pinOf(address) }, { cacheOnly: true });
  return c && c.checked ? c.verdict : null;
}

/** What is wrong with this address, or null. deps: { model, googleVerdict }; rule.google lets Google decide too. */
async function judge(address, deps = {}, rule = {}) {
  const plain = fakeAddress(address, null);
  if (plain) return plain;
  // A number in it: neither made up nor short, so the model is not needed.
  if (/\d/.test(thinAddress(address).left) && !weak.weakAddress(address)) return null;
  const model = deps.model !== undefined ? deps.model : await weak.readModel();
  const learnt = fakeAddress(address, model);
  if (learnt) return learnt;
  if (rule.google && weak.weakAddress(address) && !weak.shortIsNormalHere(address, model && model.pins)
    && await (deps.googleVerdict || googleVerdict)(address) === 'bad') {
    return { kind: 'google', why: 'short, and Google Maps cannot find it' };
  }
  return null;
}

const last10 = (s) => String(s || '').replace(/\D/g, '').slice(-10);
const istDay = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);

/** One record per customer + address + day, however often the page asks. */
async function remember({ phone, address, kind, why }, { store, now = Date.now() } = {}) {
  try {
    const s = store || require('@netlify/blobs').getStore(LOG_STORE);
    const id = crypto.createHash('sha1').update(`${last10(phone)}|${String(address).toLowerCase()}`).digest('hex').slice(0, 16);
    await s.setJSON(`${istDay(now)}/${id}`, { at: new Date(now).toISOString(), phone: last10(phone), address: String(address).slice(0, 300), kind, why }, { ttl: LOG_TTL });
  } catch (e) { console.warn('[cod-fake-address] log:', e.message); }
}

/** { blocked:false } or { blocked:true, code:'cod_weak_address', message, partial_ok:true, fake:<kind> }. */
async function fakeAddressGate(db, { cart, phone, address, name } = {}, deps = {}) {
  try {
    if (!String(address || '').trim()) return { blocked: false };
    const rule = deps.fakeRule || await readRule(deps.store);
    const found = rule.on ? await judge(address, deps, rule) || await (deps.returnedAddress || returnedAddress)(db, { address, name }, deps) : null;
    if (!found) return { blocked: false };
    if (await (deps.deliveredBefore || weak.deliveredBefore)(db, phone)) return { blocked: false };
    // Only with a cart: those callers are rate-limited, so this cannot be used to fill the log.
    if (Array.isArray(cart) && cart.length) await (deps.remember || remember)({ phone, address, ...found }, { now: deps.now });
    return { blocked: true, code: 'cod_weak_address', message: weak.WEAK_ADDRESS_MESSAGE, partial_ok: true, fake: found.kind };
  } catch (e) {
    console.error('[cod-fake-address] check failed (failing open):', e.message);
    return { blocked: false };
  }
}

/** Pure: what a stopped customer did next, from their orders (newest first or not). */
function outcome(entry, orders) {
  const from = Date.parse(entry.at) - 120e3;
  const mine = (orders || []).filter((o) => last10(o.customer_phone) === entry.phone && Date.parse(o.created_at) >= from);
  const paid = mine.filter((o) => o.razorpay_payment_id);
  const pick = (list, did) => ({ did, order: list[0].razorpay_order_id });
  const part = paid.filter((o) => o.pay_mode === 'partial_cod');
  if (part.length) return pick(part, 'paid_part');
  if (paid.length) return pick(paid, 'paid_online');
  const cod = mine.filter((o) => !/fail/i.test(o.cancellation_reason || '') && !['payment_pending', 'created'].includes(o.status));
  if (cod.length) return pick(cod, 'cod');
  if (mine.length) return pick(mine, 'payment_not_finished');
  return { did: 'none', order: null };
}

/** The latest stopped checkouts with what the customer did next. */
async function recent(db, { store, limit = 60 } = {}) {
  const s = store || require('@netlify/blobs').getStore(LOG_STORE);
  const { blobs = [] } = await s.list();
  const keys = blobs.map((b) => b.key).sort().reverse();
  const rows = (await Promise.all(keys.slice(0, limit).map((k) => s.get(k, { type: 'json' }).catch(() => null))))
    .filter((r) => r && r.at).sort((a, b) => (a.at < b.at ? 1 : -1));
  let orders = [];
  const phones = [...new Set(rows.map((r) => r.phone).filter((p) => /^\d{10}$/.test(p)))];
  if (db && phones.length) {
    const { data, error } = await db.from('orders')
      .select('razorpay_order_id, customer_phone, status, razorpay_payment_id, cancellation_reason, created_at, pay_mode:cart_items->0->_payment->>mode')
      .in('customer_phone', phones.flatMap((p) => [p, `91${p}`, `+91${p}`]))
      .gte('created_at', new Date(Date.parse(rows[rows.length - 1].at) - 120e3).toISOString())
      .order('created_at', { ascending: false }).limit(500);
    if (error) {   // the list is still useful without what they did next
      console.error('[cod-fake-address] orders:', error.message);
      return { total: keys.length, rows: rows.map((r) => ({ ...r, did: '', order: null })), orders_error: error.message };
    }
    orders = data || [];
  }
  return { total: keys.length, rows: rows.map((r) => ({ ...r, ...outcome(r, orders) })) };
}

module.exports = { fakeAddress, judge, fakeAddressGate, googleVerdict, cleanRule, readRule, remember, outcome, recent, RULE_KEY, LOG_STORE };

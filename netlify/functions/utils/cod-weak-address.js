/**
 * Weak address -> no full Cash on Delivery (partial COD and prepaid stay open).
 *
 * Owner, 17 Dec 2026, after the Peer-e-Kamil RTO study: "partial COD only for
 * short-address orders"; then "utilise the already delivered orders addresses
 * make it smarter". Measured on COD orders since 1 Aug 2026 that were
 * delivered or came back (RTO), history = orders placed 7+ days earlier:
 *
 *   short = address field with NO number and 6 words or fewer
 *     all short                           19% of COD orders  RTO 34.5%
 *     ...where 20%+ of the addresses delivered in that pincode were
 *        short too (villages: that is how addresses look there)   RTO 19.7%
 *     ...where they almost never are (<20%, 3+ deliveries)        RTO 53.8%
 *     ...pincode with under 3 deliveries                          RTO 34.4%
 *   Rule: short, unless short is normal for the pincode. Oct-Dec: flags 14%
 *   of COD orders, RTO 41% vs 21% for the rest (simple rule: 19%, 36%).
 *   Tried and not used: words seen / unseen in delivered addresses (no
 *   difference), a regression on address structure (worse than this).
 *   Customers whose phone already had a delivered order are never stopped.
 *
 * Pincode counts come from the delivered-address model (utils/address-risk
 * buildModel `pins`, KV addr-ask/model, rebuilt daily by address-ask).
 * Without them (model missing) every short address counts.
 *
 * Partial COD comes back far less (Peer-e-Kamil: 11.6% vs 28.2% full COD).
 *
 * Words are counted in the address field the customer typed, without the
 * city / state / pincode fields (utils/address-thin `typed`).
 *
 * Scope is the owner's switch, KV catalog `cod-address-rule`:
 *   { mode: 'off' | 'books' | 'all', slugs: [...] }   missing = off.
 * Fails OPEN on any read error.
 */
'use strict';

const { thinAddress } = require('./address-thin');

const RULE_KEY = 'cod-address-rule';
const MAX_WORDS = 6;
const MODES = ['off', 'books', 'all'];

// Owner, 17 Dec 2026: don't tell the customer it is about the address.
const WEAK_ADDRESS_MESSAGE =
  'To avoid non-delivery of your order, we require you to pay partially (10% now, the rest on delivery) or in full online.';

const PIN_MIN_DELIVERED = 3;
const PIN_SHORT_NORMAL = 0.2;   // 20%+ of delivered addresses there were short too

const words = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);

/** Pure: no number anywhere in the typed address and MAX_WORDS words or fewer. */
function weakAddress(address) {
  const t = thinAddress(address);
  const typed = t.typed || '';
  if (/\d/.test(typed)) return false;
  return words(typed).length <= MAX_WORDS;
}

function cleanRule(v) {
  const mode = MODES.includes(v && v.mode) ? v.mode : 'off';
  const slugs = [...new Set((Array.isArray(v && v.slugs) ? v.slugs : [])
    .map((s) => String(s || '').trim().toLowerCase().replace(/^.*\/product\//, '').replace(/[/?#].*$/, ''))
    .filter((s) => /^[a-z0-9][a-z0-9-]{1,200}$/.test(s)))].slice(0, 200);
  return { mode, slugs, updated_at: (v && v.updated_at) || null };
}

async function readRule(store) {
  try {
    const s = store || require('@netlify/blobs').getStore('catalog');
    return cleanRule(await s.get(RULE_KEY, { type: 'json' }));
  } catch (e) {
    console.error('[cod-weak-address] rule read failed (failing open):', e.message);
    return cleanRule(null);
  }
}

/** Pure: does the rule cover this cart? */
function ruleCovers(rule, cart) {
  if (!rule || rule.mode === 'off') return false;
  if (rule.mode === 'all') return true;
  const want = new Set(rule.slugs || []);
  if (!want.size) return false;
  const { extractSlug } = require('./pricing');
  return (Array.isArray(cart) ? cart : []).some((i) => i && want.has(extractSlug(i)));
}

/** The delivered-address model (utils/address-risk buildModel); null if unavailable. Cached 10 min. */
let _model = null;
let _modelAt = 0;
async function readModel() {
  if (_model && Date.now() - _modelAt < 10 * 60e3) return _model;
  try {
    const m = await require('@netlify/blobs').getStore('addr-ask').get('model', { type: 'json' });
    if (m && m.tri) { _model = m; _modelAt = Date.now(); return _model; }
  } catch (e) {
    console.error('[cod-weak-address] model read failed:', e.message);
  }
  return null;
}
/** { pincode: [delivered, short] } from that model; null if unavailable. */
async function readPins() {
  const m = await readModel();
  return m && m.pins && typeof m.pins === 'object' ? m.pins : null;
}

/** Pure: are short addresses normal in this address's pincode? */
function shortIsNormalHere(address, pins) {
  const pin = (String(address || '').match(/\b\d{6}\b/g) || []).pop();
  const c = pin && pins ? pins[pin] : null;
  return !!(Array.isArray(c) && c[0] >= PIN_MIN_DELIVERED && c[1] / c[0] >= PIN_SHORT_NORMAL);
}

/** Has this phone had a delivered order before? Errors -> true (fail open: don't block). */
async function deliveredBefore(db, phone) {
  const p10 = String(phone || '').replace(/\D/g, '').slice(-10);
  if (!db || p10.length !== 10) return false;
  try {
    const variants = [...new Set([p10, `91${p10}`, `+91${p10}`, `0${p10}`, `+91 ${p10}`, String(phone || '').trim()].filter(Boolean))];
    const { data, error } = await db.from('orders').select('id').in('customer_phone', variants).eq('status', 'delivered').limit(1);
    if (error) throw new Error(error.message);
    return (data || []).length > 0;
  } catch (e) {
    console.error('[cod-weak-address] history read failed (failing open):', e.message);
    return true;
  }
}

/**
 * Full-COD check. { blocked:false } or
 * { blocked:true, code:'cod_weak_address', message, partial_ok:true }.
 */
async function weakAddressGate(db, { cart, phone, address } = {}, deps = {}) {
  if (!address || !weakAddress(address)) return { blocked: false };
  const rule = deps.rule || await readRule(deps.store);
  if (!ruleCovers(rule, cart)) return { blocked: false };
  const pins = deps.pins !== undefined ? deps.pins : await readPins();
  if (shortIsNormalHere(address, pins)) return { blocked: false };
  if (await (deps.deliveredBefore || deliveredBefore)(db, phone)) return { blocked: false };
  return { blocked: true, code: 'cod_weak_address', message: WEAK_ADDRESS_MESSAGE, partial_ok: true };
}

module.exports = {
  weakAddress, weakAddressGate, readRule, cleanRule, ruleCovers, deliveredBefore, shortIsNormalHere, readPins, readModel,
  RULE_KEY, MAX_WORDS, MODES, WEAK_ADDRESS_MESSAGE, PIN_MIN_DELIVERED, PIN_SHORT_NORMAL,
};

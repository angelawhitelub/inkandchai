/**
 * Weak address -> no full Cash on Delivery (partial COD and prepaid stay open).
 *
 * Owner, 17 Dec 2026, after the Peer-e-Kamil RTO study: "partial COD only for
 * short-address orders". Measured on COD orders since 1 Aug 2026 that were
 * delivered or came back (RTO):
 *
 *   address field with NO number and 6 words or fewer
 *     whole site     2,266 of 12,040 COD orders (19%)  RTO 34.5%  others 21.1%
 *     Peer-e-Kamil     293 of  1,526                   RTO 40.6%  others 25.3%
 *   (customers whose phone already had a delivered order are left out)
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

const WEAK_ADDRESS_MESSAGE =
  'Cash on Delivery needs a complete address: please add your house / flat number, street and a landmark. '
  + 'Or keep this address and pay just 10% now (Partial COD) or pay online.';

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
  if (await (deps.deliveredBefore || deliveredBefore)(db, phone)) return { blocked: false };
  return { blocked: true, code: 'cod_weak_address', message: WEAK_ADDRESS_MESSAGE, partial_ok: true };
}

module.exports = {
  weakAddress, weakAddressGate, readRule, cleanRule, ruleCovers, deliveredBefore,
  RULE_KEY, MAX_WORDS, MODES, WEAK_ADDRESS_MESSAGE,
};

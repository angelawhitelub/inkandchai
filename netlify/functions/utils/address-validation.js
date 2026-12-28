/**
 * Google Maps Address Validation for Indian delivery addresses.
 * Owner, 1 Dec 2026: "implement this" (Address Validation API overview).
 *
 * One call: POST addressvalidation.googleapis.com/v1:validateAddress with
 * regionCode IN. India is a supported region; data quality there is uneven
 * (villages often have no house number and Google cannot confirm them), so
 * the verdict is advisory -- it never blocks a checkout or an order.
 *
 *   good   -- Google placed it on a building, or says ACCEPT
 *   review -- something unconfirmed: worth a look before shipping COD
 *   bad    -- Google says FIX, or it could not even find the locality
 *
 * Needs the Worker secret GOOGLE_MAPS_API_KEY (Address Validation API enabled
 * on it). Without it every call returns { checked:false } and nothing changes.
 * Results are cached in KV by the normalised address for 30 days, so the
 * checkout check and the order-time check pay Google once.
 *
 * Cost: at most ADDRESS_CHECK_MONTHLY_MAX (default 4,500) lookups a month, so
 * it stays inside Google's free allowance: 5,000 a month on the main price
 * list, 35,000 on the India list (pricing pages read 29 Dec 2026). Google
 * lists India as "preview" for this API. address-check asks only about
 * doubtful addresses: about 2,000 different ones a month.
 */

const crypto = require('crypto');

const ENDPOINT = 'https://addressvalidation.googleapis.com/v1:validateAddress';
const CACHE_TTL = 30 * 86400;
const TIMEOUT_MS = 2500;

/** Same address however it was typed (case, spaces, commas, dashes). */
function normalise(address) {
  return String(address || '').toLowerCase().replace(/[–—-]/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}
function cacheKey(address) {
  return 'addr-check:' + crypto.createHash('sha1').update(normalise(address)).digest('hex').slice(0, 20);
}

const FRIENDLY = {
  street_number: 'house / flat number',
  premise: 'house / building',
  subpremise: 'flat / floor',
  route: 'street / road',
  sublocality: 'area / locality',
  sublocality_level_1: 'area / locality',
  locality: 'city / town',
  postal_code: 'pincode',
  administrative_area_level_1: 'state',
};
const friendly = (t) => FRIENDLY[t] || String(t || '').replace(/_/g, ' ');

/**
 * Pure: Google's response -> { verdict, issues[], next, granularity,
 * formatted, pincode_google, lat, lng }. `pin` is the pincode the customer
 * typed, so a different one from Google is called out.
 */
function classify(resp, pin) {
  const r = (resp && resp.result) || {};
  const v = r.verdict || {};
  const a = r.address || {};
  const comps = Array.isArray(a.addressComponents) ? a.addressComponents : [];
  const gran = v.validationGranularity || 'GRANULARITY_UNSPECIFIED';
  const next = v.possibleNextAction || '';
  const issues = [];

  const missing = (a.missingComponentTypes || []).filter((t) => FRIENDLY[t]);
  if (missing.length) issues.push(`missing: ${[...new Set(missing.map(friendly))].join(', ')}`);

  const suspicious = comps.filter((c) => c && c.confirmationLevel === 'UNCONFIRMED_AND_SUSPICIOUS');
  if (suspicious.length) issues.push(`could not confirm: ${suspicious.map((c) => (c.componentName && c.componentName.text) || friendly(c.componentType)).join(', ')}`);

  const gPin = String(((a.postalAddress || {}).postalCode) || '').replace(/\D/g, '');
  const pinComp = comps.find((c) => c && c.componentType === 'postal_code');
  const pinMismatch = !!(pin && gPin && gPin.length === 6 && gPin !== String(pin) && !(pinComp && pinComp.confirmationLevel === 'CONFIRMED'));
  if (pinMismatch) issues.push(`pincode ${pin} may not match this area (Google: ${gPin})`);

  const unresolved = (a.unresolvedTokens || []).filter(Boolean);
  if (unresolved.length) issues.push(`not understood: ${unresolved.slice(0, 6).join(' ')}`);

  const locality = comps.find((c) => c && /^(locality|sublocality|sublocality_level_1|administrative_area_level_2)$/.test(c.componentType));
  const onBuilding = /^(SUB_PREMISE|PREMISE|PREMISE_PROXIMITY)$/.test(gran);

  let verdict;
  if (next === 'FIX' || (!locality && !onBuilding) || (pinMismatch && suspicious.length)) verdict = 'bad';
  else if (next === 'ACCEPT' || (onBuilding && !suspicious.length && !pinMismatch)) verdict = 'good';
  else verdict = 'review';

  const loc = (r.geocode && r.geocode.location) || {};
  return {
    verdict, issues, next: next || null, granularity: gran,
    formatted: a.formattedAddress || '', pincode_google: gPin || null,
    lat: typeof loc.latitude === 'number' ? loc.latitude : null,
    lng: typeof loc.longitude === 'number' ? loc.longitude : null,
  };
}

/** Pure: the request body (address lines + pincode, India). */
function requestBody({ address, pincode }) {
  const lines = String(address || '').split(/\s*\n\s*/).map((s) => s.trim()).filter(Boolean).slice(0, 4);
  const body = { address: { regionCode: 'IN', addressLines: lines.length ? lines : [''] } };
  if (/^\d{6}$/.test(String(pincode || ''))) body.address.postalCode = String(pincode);
  return body;
}

/** Counts one paid lookup against this month's cap. Cannot count = do not ask. */
const MONTHLY_MAX = 4500;
async function takeMonthly(store, now = Date.now()) {
  try {
    const max = Number(process.env.ADDRESS_CHECK_MONTHLY_MAX) || MONTHLY_MAX;
    const key = `addr-check-count:${new Date(now).toISOString().slice(0, 7)}`;
    const n = Number(((await store.get(key, { type: 'json' })) || {}).n) || 0;
    if (n >= max) return false;
    await store.setJSON(key, { n: n + 1 }, { ttl: 62 * 86400 });
    return true;
  } catch { return false; }
}

function kv(store) {
  try { return store || require('@netlify/blobs').getStore('catalog'); } catch { return null; }
}

/**
 * Validate one address. Never throws; { checked:false, reason } when there is
 * no key, the address is too short, or Google is slow/down.
 *   deps: { key, fetch, store, cacheOnly }
 */
async function checkAddress({ address, pincode } = {}, deps = {}) {
  const key = deps.key !== undefined ? deps.key : process.env.GOOGLE_MAPS_API_KEY;
  const addr = String(address || '').trim();
  if (normalise(addr).length < 8) return { checked: false, reason: 'too short' };
  const store = kv(deps.store);
  const ck = cacheKey(`${addr} ${pincode || ''}`);
  try {
    const hit = store && await store.get(ck, { type: 'json' });
    if (hit && hit.verdict) return { checked: true, cached: true, ...hit };
  } catch { /* cache is optional */ }
  if (deps.cacheOnly) return { checked: false, reason: 'not cached' };
  if (!key) return { checked: false, reason: 'no GOOGLE_MAPS_API_KEY' };

  if (!store || !(await takeMonthly(store, deps.now))) return { checked: false, reason: 'monthly limit' };

  const doFetch = deps.fetch || fetch;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), deps.timeoutMs || TIMEOUT_MS) : null;
  try {
    const res = await doFetch(ENDPOINT, {
      method: 'POST',
      // Key in a header, not the URL, so it never lands in a fetch log.
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
      body: JSON.stringify(requestBody({ address: addr, pincode })),
      signal: ctrl ? ctrl.signal : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || `HTTP ${res.status}`;
      console.warn('[address-validation]', msg.slice(0, 200));
      return { checked: false, reason: msg.slice(0, 200) };
    }
    const out = { ...classify(data, pincode), at: new Date().toISOString() };
    try { if (store) await store.setJSON(ck, out, { ttl: CACHE_TTL }); } catch { /* optional */ }
    return { checked: true, ...out };
  } catch (e) {
    return { checked: false, reason: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** What the order row keeps (cart_items[0]._addr_check): small, no lat/lng noise. */
function forOrder(c) {
  if (!c || !c.checked) return null;
  return { v: c.verdict, issues: (c.issues || []).slice(0, 4), g: c.formatted || '', pin: c.pincode_google || null, at: c.at || new Date().toISOString() };
}

/** Customer-facing hint at checkout: only when something specific is worth fixing. */
function customerHint(c) {
  if (!c || !c.checked || c.verdict === 'good') return null;
  const bits = [];
  for (const i of c.issues || []) {
    if (/^missing: /.test(i)) bits.push(`Add your ${i.slice(9)}`);
    else if (/^pincode /.test(i)) bits.push(`Check your pincode — ${c.pincode_google} may be the right one for this area`);
  }
  if (!bits.length && c.verdict !== 'bad') return null;
  if (!bits.length) bits.push('Add a house number, street and nearby landmark');
  return { message: 'We couldn’t fully match this address on Google Maps. ' + bits.join('. ') + ' so the courier can find you.', suggestion: c.formatted || '' };
}

module.exports = { checkAddress, classify, requestBody, normalise, cacheKey, forOrder, customerHint, ENDPOINT };

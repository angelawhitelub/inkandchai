'use strict';

/**
 * Books that must not open in some countries (owner, 19 Dec 2026), switched per
 * book in the admin product editor (country chips, or the one-click India Only).
 * No SQL migration. The list lives in the DOC_STORE Durable Object, because
 * blocking several books in a row is the normal use and KV can read back a list
 * up to 60 s old: the second save would undo the first. Every save is mirrored to
 * KV (`catalog:country-blocks`), which the product pages and checkout read.
 *
 *   { slug, title, outside_india, countries: ['AE', 'GB'], updated_at }
 *
 * What a visitor in a blocked country gets:
 *   - the book's address does not open: the Worker answers 404, "This product does
 *     not exist", before any page is read (worker/index.js);
 *   - its cards are hidden on every listing and in search (/browse-hidden.json
 *     `blocked`, read by public/js/cart.js);
 *   - checkout refuses it (findCountryBlock), for a visitor there AND for a
 *     delivery there, whatever the visitor's own address. A VPN can show the
 *     page, it cannot get the book sent.
 *
 * India is not on the list on purpose: taking a book off sale in India is
 * "Remove From Sale" or Delete, which also tell the feeds and the bot.
 *
 * Search engines are let through (isSearchCrawler). Google reads the site from
 * the United States, so blocking a book there would otherwise drop it from
 * Google and Google Shopping in India as well.
 */
let blobs = null;
try { blobs = require('@netlify/blobs'); } catch { blobs = null; }
const getStore = (name) => {
  if (!blobs || typeof blobs.getStore !== 'function') throw new Error('Blob store is not available');
  return blobs.getStore(name);
};
const bindings = require('../../../worker/shims/runtime-bindings');
const { normSlug } = require('./product-id');
const { cleanCountry, isCrawler } = require('./currency');
const { countryByCode } = require('./international');

const STORE = 'catalog';
const KEY = 'country-blocks';
const MAX_ITEMS = 5000;
const TTL_MS = 60000;

// Every country and territory (ISO 3166-1) but India. Not utils/international's
// list: that is where we deliver, and it leaves out Pakistan and Italy.
const CODES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
  + 'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IO IQ IR IS IT JE JM JO JP '
  + 'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ '
  + 'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
  + 'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ '
  + 'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');
const KNOWN = new Set(CODES);

const cleanCodes = (list) => [...new Set((Array.isArray(list) ? list : [])
  .map((c) => String(c || '').trim().toUpperCase()).filter((c) => KNOWN.has(c)))].sort();

function docStub() {
  const ns = bindings.get('DOC_STORE');
  return ns ? ns.get(ns.idFromName(KEY)) : null;
}
async function stubCall(stub, body) {
  const res = await stub.fetch('https://doc-store.internal/', { method: 'POST', body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409) return { conflict: true };
  if (!res.ok) throw new Error(`doc store: HTTP ${res.status}`);
  return data;
}

function shape(doc) {
  const items = doc && Array.isArray(doc.items) ? doc.items : [];
  return items
    .map((i) => ({ ...i, slug: normSlug(i && i.slug), outside_india: !!(i && i.outside_india === true), countries: cleanCodes(i && i.countries) }))
    .filter((i) => i.slug && (i.outside_india || i.countries.length));
}
/** The copy product pages and checkout read. */
const readMirror = async () => shape(await getStore(STORE).get(KEY, { type: 'json' }));

/** The list as last saved, for the admin. Without the binding (tests) it is the KV copy. */
async function readDoc() {
  const stub = docStub();
  if (!stub) return { items: await readMirror(), rev: null };
  const { value, rev } = await stubCall(stub, { op: 'get' });
  return { items: shape(value), rev };
}
const readList = async () => (await readDoc()).items;

const toMap = (items) => Object.fromEntries(items.map((i) => [i.slug, { outside_india: i.outside_india, countries: i.countries }]));
let cache = null;
let at = 0;

/** { slug: { outside_india, countries } }, cached a minute per isolate; a failed read keeps the last good map. */
async function blockMap() {
  if (cache && Date.now() - at < TTL_MS) return cache;
  try {
    cache = toMap(await readMirror());
  } catch (e) {
    console.warn('[country-blocks] read failed:', e.message);
    cache = cache || {};
  }
  at = Date.now();
  return cache;
}

/** Sets one book's blocked countries; none and no outside_india takes it off the list. */
async function setBlocks(slug, { countries, outsideIndia = false, title = '' } = {}) {
  const s = normSlug(slug);
  if (!s) throw new Error('Missing product slug');
  const codes = cleanCodes(countries);
  // Someone else saved in between: do it again on the newer list.
  for (let attempt = 1; ; attempt += 1) {
    const { items: list, rev } = await readDoc();
    const prev = list.find((i) => i.slug === s);
    const items = list.filter((i) => i.slug !== s);
    const now = new Date().toISOString();
    if (outsideIndia || codes.length) {
      items.unshift({ slug: s, title: String(title || (prev && prev.title) || '').slice(0, 200),
        outside_india: outsideIndia === true, countries: codes, updated_at: now });
    }
    if (items.length > MAX_ITEMS) throw new Error(`At most ${MAX_ITEMS} books can be blocked by country.`);
    const doc = { items, updated_at: now };
    if (rev !== null) {
      const r = await stubCall(docStub(), { op: 'put', value: doc, ifRev: rev });
      if (r.conflict) {
        if (attempt >= 5) throw new Error('The list of blocked books changed while saving. Please try again.');
        continue;
      }
    }
    await getStore(STORE).setJSON(KEY, doc);
    cache = toMap(items);
    at = Date.now();
    return items;
  }
}

/** Blocked in this country? India and an unknown country never are. */
function isBlockedIn(entry, country) {
  const cc = cleanCountry(country);
  if (!entry || !cc || cc === 'IN') return false;
  return entry.outside_india === true || (entry.countries || []).includes(cc);
}

/** A search or ad crawler, by name or network. No user agent at all is not one here: it gets the block. */
const isSearchCrawler = (ua, asn) => !!String(ua || '').trim() && isCrawler(ua, asn);

/** The slugs this visitor must not see. Reads nothing for a visitor in India. */
async function blockedSlugsFor({ country, ua, asn } = {}) {
  const cc = cleanCountry(country);
  if (!cc || cc === 'IN' || isSearchCrawler(ua, asn)) return new Set();
  const map = await blockMap();
  return new Set(Object.keys(map).filter((s) => isBlockedIn(map[s], cc)));
}

const lineSlug = (i) => normSlug((i && i.slug) || '');

/**
 * A priced cart (resolveCartPrices) with a book blocked where the visitor is or
 * where it would be delivered. Same shape as findShippingRestriction.
 *   headers: the request's, for Cloudflare's cf-ipcountry
 *   deliverTo: ISO code of a delivery abroad, or nothing
 */
async function findCountryBlock(cart, { headers = {}, deliverTo = '' } = {}) {
  const here = cleanCountry(headers && headers['cf-ipcountry']);
  const to = cleanCountry(deliverTo);
  if ((!here || here === 'IN') && (!to || to === 'IN')) return { blocked: false };
  const map = await blockMap();
  const lines = (Array.isArray(cart) ? cart : []).filter((i) => i && lineSlug(i));
  const deliver = lines.filter((i) => isBlockedIn(map[lineSlug(i)], to));
  const hit = deliver.length ? deliver : lines.filter((i) => isBlockedIn(map[lineSlug(i)], here));
  if (!hit.length) return { blocked: false };
  const titles = [...new Set(hit.map((i) => i.title || 'A book in your cart'))];
  const many = titles.length > 1;
  const name = deliver.length ? (countryByCode(to) || {}).name || 'that country' : '';
  return {
    blocked: true,
    code: 'product_country_blocked',
    title: titles[0],
    country: deliver.length ? to : here,
    error: `${titles.join(', ')} ${name
      ? `cannot be delivered to ${name}`
      : `${many ? 'are' : 'is'} not available`}. Please remove ${many ? 'them' : 'it'} from your cart to continue.`,
  };
}

function _reset() { cache = null; at = 0; }

module.exports = { CODES, KEY, readList, blockMap, setBlocks, isBlockedIn, isSearchCrawler, blockedSlugsFor, findCountryBlock, _reset };

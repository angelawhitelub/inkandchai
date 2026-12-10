'use strict';
/**
 * Prices in the visitor's own currency (owner, 10 Dec 2026: "automatically
 * change currency being shown if the viewer is international based; website
 * should match the currency of the recipient").
 *
 * DISPLAY ONLY. Every price, order, payment and refund stays in Indian rupees;
 * Razorpay charges rupees. public/js/currency.js rewrites the ₹ amounts on the
 * page using what the Worker's /currency.json answers from this file.
 *
 *   country  = where the visitor's IP address is, from Cloudflare. Nothing
 *              else decides it (owner: "the system should check it via ip").
 *   currency = that country's; countries not listed here get US dollars.
 *
 * CRAWLERS ALWAYS GET RUPEES. Googlebot and Merchant Center's Storebot come
 * from US addresses: a page showing $3.23 against a ₹299 feed price is a
 * "mismatched price" disapproval, on every book at once.
 *
 * Rates: a free public daily table (no key), kept in KV, refreshed after 12 h.
 * A rate that moved more than 10% in a day is treated as a bad file and the
 * old one kept. Nothing usable for 7 days -> rupees, never a stale price.
 */

const EUR = ['AT', 'BE', 'BG', 'CY', 'DE', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PT', 'SI', 'SK',
  'AD', 'MC', 'SM', 'VA', 'ME', 'XK', 'GF', 'GP', 'MQ', 'RE', 'YT'];
const COUNTRY_CURRENCY = {
  IN: 'INR', BT: 'INR',
  AE: 'AED', SA: 'SAR', QA: 'QAR', KW: 'KWD', OM: 'OMR', BH: 'BHD', US: 'USD', GB: 'GBP', CA: 'CAD', AU: 'AUD', SG: 'SGD', NP: 'NPR',
  GG: 'GBP', JE: 'GBP', IM: 'GBP', NZ: 'NZD', CH: 'CHF', LI: 'CHF', NO: 'NOK', SE: 'SEK', DK: 'DKK', PL: 'PLN', CZ: 'CZK', HU: 'HUF', RO: 'RON',
  JP: 'JPY', KR: 'KRW', CN: 'CNY', HK: 'HKD', TW: 'TWD', MY: 'MYR', TH: 'THB', ID: 'IDR', PH: 'PHP', VN: 'VND',
  BD: 'BDT', LK: 'LKR', PK: 'PKR', MV: 'MVR', MU: 'MUR', ZA: 'ZAR', KE: 'KES', TZ: 'TZS', UG: 'UGX', IL: 'ILS', TR: 'TRY', JO: 'JOD',
  MX: 'MXN', BR: 'BRL',
};
for (const c of EUR) COUNTRY_CURRENCY[c] = 'EUR';
const CURRENCIES = [...new Set([...Object.values(COUNTRY_CURRENCY), 'USD'])].filter((c) => c !== 'INR');

const KEY = 'catalog:fx-rates';
const FRESH_MS = 12 * 3600 * 1000;
const MAX_AGE_MS = 7 * 86400 * 1000;
const MAX_MOVE = 0.10;
const SOURCES = [
  'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/inr.json',
  'https://latest.currency-api.pages.dev/v1/currencies/inr.json',
];
// Units of the currency per rupee on 10 Dec 2026: only to reject a broken file
// the very first time, when there is no earlier rate to compare with.
const FIRST = {
  USD: 1 / 92.54, GBP: 1 / 120.53, EUR: 1 / 100.57, AED: 1 / 25.2, SAR: 1 / 24.68, QAR: 1 / 25.42, KWD: 1 / 295.5,
  OMR: 1 / 240.5, BHD: 1 / 246.1, CAD: 1 / 64.9, AUD: 1 / 60.9, SGD: 1 / 71.5, NPR: 1.6,
};

const CRAWLER_UA = /bot\b|bot[/;_-]|crawl|spider|slurp|google(?:other|-inspection|-extended|-read-aloud|producer)|apis-google|mediapartners|feedfetcher|lighthouse|pagespeed|facebookexternalhit|facebookcatalog|meta-external|whatsapp\/|headlesschrome|prerender|curl\/|wget\/|python-requests|python-urllib/i;
// Crawlers that send an ordinary browser's user agent still come from these networks.
const CRAWLER_ASN = new Set([15169, 396982, 19527, 32934, 8075]);

function isCrawler(ua, asn) {
  const s = String(ua || '');
  return !s || CRAWLER_UA.test(s) || CRAWLER_ASN.has(Number(asn));
}

/** Two-letter code, or '' (Cloudflare's XX = unknown, T1 = Tor). */
function cleanCountry(v) {
  const c = String(v || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== 'XX' ? c : '';
}
/** Unknown country -> rupees, the price that is really charged. */
function currencyFor(country) {
  const c = cleanCountry(country);
  return c ? (COUNTRY_CURRENCY[c] || 'USD') : 'INR';
}

/** The day's table -> the rates we keep. A wild move keeps the previous rate. */
function acceptRates(table, prev) {
  const out = {};
  for (const cur of CURRENCIES) {
    const v = Number(table && table[cur.toLowerCase()]);
    const last = Number(prev && prev[cur]) || 0;
    const base = last || FIRST[cur] || 0;
    const limit = last ? MAX_MOVE : 0.35;
    if (v > 0 && Number.isFinite(v) && (!base || Math.abs(v / base - 1) <= limit)) out[cur] = v;
    else if (last) out[cur] = last;
  }
  return out;
}

async function fetchTable(fetchFn) {
  let why = '';
  for (const url of SOURCES) {
    try {
      const ctl = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? { signal: AbortSignal.timeout(4000) } : {};
      const res = await fetchFn(url, ctl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      if (d && d.inr && Number(d.inr.usd) > 0) return { date: String(d.date || ''), inr: d.inr };
      throw new Error('no rates in the file');
    } catch (e) { why = `${url}: ${e.message}`; }
  }
  throw new Error(why || 'no exchange-rate source answered');
}

async function refresh(kv, fetchFn, now, prev) {
  const t = await fetchTable(fetchFn);
  const rates = acceptRates(t.inr, prev && prev.rates);
  if (!rates.USD) throw new Error('the exchange-rate file looks wrong (US dollar)');
  const doc = { at: now, date: t.date, rates };
  await kv.put(KEY, JSON.stringify(doc));
  return doc;
}

/** The rates to use now, or null. `later` runs a background refresh (ctx.waitUntil). */
async function loadRates({ kv, fetchFn, now = Date.now(), later }) {
  let doc = null;
  try { doc = await kv.get(KEY, { type: 'json', cacheTtl: 300 }); } catch { doc = null; }
  const age = doc && doc.rates ? now - Number(doc.at || 0) : Infinity;
  if (age < FRESH_MS) return doc;
  const run = () => refresh(kv, fetchFn, now, doc);
  if (age < MAX_AGE_MS && later) {
    later(run().catch((e) => console.error('[currency] rates not refreshed:', e.message)));
    return doc;
  }
  try { return await run(); } catch (e) {
    console.error('[currency] no exchange rates:', e.message);
    return age < MAX_AGE_MS ? doc : null;
  }
}

/** What /currency.json answers. Rupees whenever anything is in doubt. */
async function answer({ country, ua, asn, kv, fetchFn, now, later }) {
  const rupees = (extra) => ({ currency: 'INR', rate: 1, ...extra });
  if (isCrawler(ua, asn)) return rupees({ country: 'IN' });
  const cc = cleanCountry(country);
  const currency = currencyFor(cc);
  if (currency === 'INR') return rupees({ country: cc || 'IN' });
  const doc = await loadRates({ kv, fetchFn, now, later });
  const rate = Number(doc && doc.rates && doc.rates[currency]);
  if (!(rate > 0)) return rupees({ country: cc });
  return { country: cc, currency, rate, date: doc.date || '' };
}

module.exports = { answer, loadRates, acceptRates, currencyFor, isCrawler, cleanCountry, COUNTRY_CURRENCY, CURRENCIES, KEY };

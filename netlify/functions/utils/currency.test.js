const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('./currency');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const TABLE = { usd: 0.0108, gbp: 0.0083, eur: 0.00994, aed: 0.0397, kwd: 0.00338, npr: 1.6, sar: 0.0405, qar: 0.0393, omr: 0.00416, bhd: 0.00406, cad: 0.0154, aud: 0.0164, sgd: 0.014, jpy: 1.68 };
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1';
function kv(doc) {
  const m = new Map(doc ? [[C.KEY, JSON.stringify(doc)]] : []);
  return { m, async get(k) { const v = m.get(k); return v ? JSON.parse(v) : null; }, async put(k, v) { m.set(k, v); } };
}
const ok = (inr = TABLE) => async () => ({ ok: true, json: async () => ({ date: '2026-12-10', inr }) });
const down = async () => { throw new Error('offline'); };
const ask = (o) => C.answer({ ua: UA, kv: kv(), fetchFn: ok(), now: NOW, ...o });

test('the IP country decides the currency', async () => {
  for (const [cc, cur] of [['US', 'USD'], ['GB', 'GBP'], ['AE', 'AED'], ['DE', 'EUR'], ['NP', 'NPR'], ['KW', 'KWD'], ['NG', 'USD']]) {
    const a = await ask({ country: cc });
    assert.equal(a.currency, cur, cc);
    assert.ok(a.rate > 0);
  }
  assert.equal((await ask({ country: 'GB' })).rate, 0.0083);
});

test('India, unknown countries and Tor see rupees', async () => {
  for (const cc of ['IN', 'BT', 'XX', 'T1', '', undefined]) assert.equal((await ask({ country: cc })).currency, 'INR', String(cc));
});

test('crawlers always see rupees, whatever country they come from', async () => {
  for (const ua of [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (X11; Linux x86_64; Storebot-Google/1.0) AppleWebKit/537.36 Chrome/130 Safari/537.36',
    'AdsBot-Google (+http://www.google.com/adsbot.html)',
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)',
    'facebookexternalhit/1.1', 'meta-externalagent/1.1', 'Mozilla/5.0 (compatible; bingbot/2.0)', '',
  ]) assert.equal((await ask({ country: 'US', ua })).currency, 'INR', ua);
  assert.equal((await ask({ country: 'US', asn: 15169 })).currency, 'INR');
  assert.equal((await ask({ country: 'US', asn: 7922 })).currency, 'USD');
});

test('rates: fresh copy used as it is, old one refreshed, very old one never shown', async () => {
  const doc = (hours) => ({ at: NOW - hours * 3600e3, date: 'x', rates: { USD: 0.0105 } });
  assert.equal((await ask({ country: 'US', kv: kv(doc(2)), fetchFn: down })).rate, 0.0105);
  const store = kv(doc(20)); const jobs = [];
  assert.equal((await ask({ country: 'US', kv: store, later: (p) => jobs.push(p) })).rate, 0.0105);   // no waiting
  await Promise.all(jobs);
  assert.equal(JSON.parse(store.m.get(C.KEY)).rates.USD, 0.0108);
  assert.equal((await ask({ country: 'US', kv: kv(doc(20)), fetchFn: down })).rate, 0.0105);
  assert.equal((await ask({ country: 'US', kv: kv(doc(24 * 8)), fetchFn: down })).currency, 'INR');
  assert.equal((await ask({ country: 'US', fetchFn: down })).currency, 'INR');
});

test('a broken rate file never reaches a price', () => {
  assert.equal(C.acceptRates({ usd: 0.5 }, { USD: 0.0108 }).USD, 0.0108);   // keeps the last good one
  assert.equal(C.acceptRates({ usd: 0.5 }, null).USD, undefined);            // first run: refused
  assert.equal(C.acceptRates({ usd: 0.0111 }, { USD: 0.0108 }).USD, 0.0111);
});

test('every country we deliver to has its own currency', () => {
  const { COUNTRIES } = require('./international');
  // Not listed -> US dollars; Bhutan's ngultrum is worth a rupee, and rupees are taken there.
  for (const c of COUNTRIES) assert.ok(c.code === 'BT' ? C.currencyFor('BT') === 'INR' : C.currencyFor(c.code) !== 'INR', c.code);
});

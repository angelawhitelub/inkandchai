const test = require('node:test');
const assert = require('node:assert/strict');
const av = require('./address-validation');

const comp = (componentType, text, confirmationLevel = 'CONFIRMED') => ({ componentType, componentName: { text }, confirmationLevel });
const resp = ({ gran = 'PREMISE', next, comps = [], missing, pin = '110006', unresolved } = {}) => ({
  result: {
    verdict: { validationGranularity: gran, ...(next ? { possibleNextAction: next } : {}) },
    address: {
      formattedAddress: 'X, Delhi ' + pin,
      postalAddress: { postalCode: pin },
      addressComponents: comps,
      ...(missing ? { missingComponentTypes: missing } : {}),
      ...(unresolved ? { unresolvedTokens: unresolved } : {}),
    },
    geocode: { location: { latitude: 28.6, longitude: 77.2 } },
  },
});
const CITY = [comp('locality', 'Delhi'), comp('postal_code', '110006')];

test('a building-level match is good', () => {
  const c = av.classify(resp({ comps: CITY }), '110006');
  assert.equal(c.verdict, 'good');
  assert.deepEqual(c.issues, []);
  assert.equal(c.lat, 28.6);
});

test('FIX, or no locality at all, is bad', () => {
  assert.equal(av.classify(resp({ next: 'FIX', comps: CITY }), '110006').verdict, 'bad');
  assert.equal(av.classify(resp({ gran: 'OTHER', comps: [comp('postal_code', '110006')] }), '110006').verdict, 'bad');
});

test('route-level match with a missing house number is review, with a plain reason', () => {
  const c = av.classify(resp({ gran: 'ROUTE', comps: CITY, missing: ['street_number'] }), '110006');
  assert.equal(c.verdict, 'review');
  assert.deepEqual(c.issues, ['missing: house / flat number']);
  assert.match(av.customerHint({ checked: true, ...c }).message, /Add your house \/ flat number/);
});

test('a different, unconfirmed pincode is called out', () => {
  const c = av.classify(resp({ comps: [comp('locality', 'Delhi'), comp('postal_code', '110007', 'UNCONFIRMED_BUT_PLAUSIBLE')], pin: '110007' }), '110006');
  assert.equal(c.verdict, 'review');
  assert.match(c.issues[0], /pincode 110006 may not match this area \(Google: 110007\)/);
  assert.match(av.customerHint({ checked: true, ...c }).message, /110007 may be the right one/);
});

test('a confirmed pincode Google merely reformatted is not a mismatch', () => {
  const c = av.classify(resp({ comps: [comp('locality', 'Delhi'), comp('postal_code', '110007')], pin: '110007' }), '110006');
  assert.ok(!c.issues.some((i) => /pincode/.test(i)));
});

test('good addresses never prompt the customer; review with nothing specific does not either', () => {
  assert.equal(av.customerHint({ checked: true, verdict: 'good', issues: [] }), null);
  assert.equal(av.customerHint({ checked: true, verdict: 'review', issues: ['could not confirm: Foo'] }), null);
  assert.ok(av.customerHint({ checked: true, verdict: 'bad', issues: [] }).message);
});

test('request is India with the pincode; same address however typed shares a cache key', () => {
  assert.deepEqual(av.requestBody({ address: '12B MG Road\nLajpat Nagar', pincode: '110024' }),
    { address: { regionCode: 'IN', addressLines: ['12B MG Road', 'Lajpat Nagar'], postalCode: '110024' } });
  assert.equal(av.cacheKey('12B, MG Road – Delhi'), av.cacheKey('12b mg road - delhi'));
});

function memStore() {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? m.get(k) : null), setJSON: async (k, v) => { m.set(k, v); } };
}

test('checkAddress: no key = not checked, nothing fetched', async () => {
  let calls = 0;
  const out = await av.checkAddress({ address: '12B MG Road Delhi', pincode: '110006' }, { key: '', store: memStore(), fetch: async () => { calls++; } });
  assert.equal(out.checked, false);
  assert.equal(calls, 0);
});

test('checkAddress: key goes in a header, result is cached, second call is free', async () => {
  const store = memStore();
  const seen = [];
  const fetch = async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200, json: async () => resp({ comps: CITY }) }; };
  const a = await av.checkAddress({ address: '12B MG Road Delhi', pincode: '110006' }, { key: 'k1', store, fetch });
  assert.equal(a.checked, true);
  assert.equal(a.verdict, 'good');
  assert.equal(seen.length, 1);
  assert.ok(!seen[0].url.includes('k1'), 'key not in URL');
  assert.equal(seen[0].init.headers['X-Goog-Api-Key'], 'k1');
  const b = await av.checkAddress({ address: '12b, mg road, delhi', pincode: '110006' }, { key: 'k1', store, fetch });
  assert.equal(b.cached, true);
  assert.equal(seen.length, 1);
  const c = await av.checkAddress({ address: 'Somewhere Else Delhi', pincode: '110006' }, { key: 'k1', store, fetch, cacheOnly: true });
  assert.equal(c.checked, false);
  assert.equal(seen.length, 1);
});

test('checkAddress: Google errors and throws fail open', async () => {
  const bad = await av.checkAddress({ address: '12B MG Road Delhi' }, { key: 'k', store: memStore(), fetch: async () => ({ ok: false, status: 403, json: async () => ({ error: { message: 'API not enabled' } }) }) });
  assert.deepEqual(bad, { checked: false, reason: 'API not enabled' });
  const boom = await av.checkAddress({ address: '12B MG Road Delhi' }, { key: 'k', store: memStore(), fetch: async () => { throw new Error('net'); } });
  assert.equal(boom.checked, false);
});

test('forOrder keeps a small record', () => {
  assert.equal(av.forOrder({ checked: false }), null);
  const r = av.forOrder({ checked: true, verdict: 'review', issues: ['a', 'b', 'c', 'd', 'e'], formatted: 'F', pincode_google: '110006', at: 'T' });
  assert.deepEqual(r, { v: 'review', issues: ['a', 'b', 'c', 'd'], g: 'F', pin: '110006', at: 'T' });
});

test('address-check endpoint: cache first, limiter only for a fresh lookup, hint passed through', async () => {
  const { _handle } = require('../address-check');
  const ev = (b) => ({ httpMethod: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4' }, body: JSON.stringify(b) });
  const calls = [];
  const checkAddress = async (q, o = {}) => { calls.push(o.cacheOnly ? 'cache' : 'live'); return o.cacheOnly ? { checked: false } : { checked: true, verdict: 'review', issues: ['missing: house / flat number'] }; };
  let limited = false;
  const out = JSON.parse((await _handle(ev({ address: 'Lajpat Nagar Delhi', pincode: '110024' }), { checkAddress, overLimit: async () => limited })).body);
  assert.deepEqual(calls, ['cache', 'live']);
  assert.equal(out.verdict, 'review');
  assert.match(out.hint.message, /house \/ flat number/);
  limited = true; calls.length = 0;
  const lim = JSON.parse((await _handle(ev({ address: 'Lajpat Nagar Delhi' }), { checkAddress, overLimit: async () => limited })).body);
  assert.equal(lim.checked, false);
  assert.deepEqual(calls, ['cache']);
});

test('monthly cap: past it, or when it cannot be counted, Google is not asked', async () => {
  let calls = 0;
  const fetch = async () => { calls++; return { ok: true, status: 200, json: async () => resp({ comps: CITY }) }; };
  const store = memStore();
  const now = Date.parse('2026-12-29T00:00:00Z');
  const ask = (address, st = store) => av.checkAddress({ address, pincode: '110006' }, { key: 'k', store: st, fetch, now });
  assert.equal((await ask('MG Road Delhi one')).checked, true);
  assert.deepEqual(store.m.get('addr-check-count:2026-12'), { n: 1 });
  store.m.set('addr-check-count:2026-12', { n: 4500 });
  assert.deepEqual(await ask('MG Road Delhi two'), { checked: false, reason: 'monthly limit' });
  assert.equal((await ask('MG Road Delhi one')).cached, true, 'saved answers still work');
  assert.equal((await ask('MG Road Delhi three', { get: async () => { throw new Error('kv'); } })).checked, false);
  assert.equal(calls, 1);
});

test('address-check endpoint: a normal address is never sent to Google', async () => {
  const { _handle } = require('../address-check');
  let calls = 0;
  const checkAddress = async () => { calls++; return { checked: false }; };
  const ask = (address) => _handle({ httpMethod: 'POST', headers: {}, body: JSON.stringify({ address, pincode: '411014' }) }, { checkAddress, overLimit: async () => false });
  await ask('Flat 4B Sunrise Towers, Pune, Maharashtra, 411014');
  assert.equal(calls, 0);
  await ask('Kharadi, Pune, Maharashtra, 411014');
  await ask('House, Pune, Maharashtra, 411014');
  assert.equal(calls, 4, 'saved answer first, then a lookup, for each doubtful one');
});

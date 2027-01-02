/**
 * Netlify Function: address-check  (PUBLIC)
 * POST { address, pincode, street, city, state, fit: 1 } -> { checked, verdict, hint, pin }
 *
 * The checkout calls this before placing an order. It never blocks an order:
 * on any failure the answer is { checked:false } and checkout carries on.
 *
 * pin: the pincode does not seem to fit the address (utils/pincode-match;
 * owner, 2 Jan 2027). The page asks "Use 380055" / "400012 is right". Off
 * unless PINCODE_CHECK = "on".
 * POST { id, chose: 'use'|'change'|'keep' }   what the customer answered
 * GET  ?report=30            (owner)          questions asked, and the answers
 * POST { test: [address, ...] } (owner)       up to 25 addresses, every source
 *                                             shown; works while it is off
 *
 * hint: Google Maps cannot match the address ("Add your house / flat number"),
 * shown with "Edit address" / "Use as entered".
 *
 * Only doubtful addresses are looked up (no real address, or short without a
 * number); one with a house number or a longer line is not sent to Google.
 * Every lookup costs money, so: results are cached 30 days by address (see
 * utils/address-validation), and each IP gets ADDR_LIMIT fresh lookups per
 * hour through the same Durable Object limiter Ink AI uses.
 */

const bindings = require('../../worker/shims/runtime-bindings');
const { clientIp } = require('./utils/order-ip');
const { checkAddress, customerHint } = require('./utils/address-validation');
const { addressRisk } = require('./utils/address-risk');
const { weakAddress } = require('./utils/cod-weak-address');
const { checkPincode, parts } = require('./utils/pincode-match');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};
const ADDR_LIMIT = 12;
const PIN_LIMIT = 30;   // phone networks put many customers behind one IP
const ADDR_WINDOW_SEC = 3600;

async function overLimit(ip, kind = 'addr', limit = ADDR_LIMIT) {
  const ns = bindings.get('INK_AI_LIMIT');
  if (!ns || typeof ns.idFromName !== 'function' || !ip) return false;
  try {
    const key = `${kind}:${ip}`;
    const res = await ns.get(ns.idFromName(key)).fetch(
      `https://addr-limit/?key=${encodeURIComponent(key)}&limit=${limit}&window=${ADDR_WINDOW_SEC}`);
    return (await res.json()).allowed === false;
  } catch (e) {
    console.warn('[address-check] limiter:', e.message);
    return false;
  }
}

const doubtful = (address) => !!addressRisk(address, null).risk || weakAddress(address);

const reply = (body) => ({ statusCode: 200, headers: CORS, body: JSON.stringify(body) });

/** Google's hint for a doubtful address: { checked, verdict, hint }. */
async function googleHint({ address, pincode }, ip, deps) {
  if (!deps.checkAddress && !process.env.GOOGLE_MAPS_API_KEY) return { checked: false };
  if (!doubtful(address)) return { checked: false };
  // Cached answers are free, so only a fresh lookup counts against the limit.
  const check = deps.checkAddress || checkAddress;
  let c = await check({ address, pincode }, { cacheOnly: true });
  if (!c.checked) {
    if (await (deps.overLimit || overLimit)(ip)) return { checked: false, reason: 'limit' };
    c = await check({ address, pincode });
  }
  return c.checked ? { checked: true, verdict: c.verdict, hint: customerHint(c) } : { checked: false };
}

/** The question about the pincode, or null. */
async function pinQuestion({ address, pincode, street, city, state }, ip, deps) {
  if (!deps.checkPincode && process.env.PINCODE_CHECK !== 'on') return null;
  const p = street ? { street: String(street).slice(0, 400), city: String(city || '').slice(0, 60), state: String(state || '').slice(0, 60), pincode } : parts(address);
  if (!p) return null;
  const allow = async () => !(await (deps.overLimit || overLimit)(ip, 'pin', PIN_LIMIT));
  const r = await (deps.checkPincode || checkPincode)(p, { allow, later: deps.later });
  return r && r.ask ? r : null;
}

const asked = (deps) => deps.asked || require('@netlify/blobs').getStore('pincode-asked');
/** Keep what the customer answered: place and pincodes only, 120 days. */
async function saveAnswer({ id, chose }, deps) {
  if (!/^[0-9a-f]{24}$/.test(id) || !['use', 'change', 'keep'].includes(chose)) return;
  const q = await (deps.store || require('@netlify/blobs').getStore('pincode')).get(`fit:${id}`, { type: 'json' });
  if (!q || !q.ask) return;   // not a question of ours
  const at = new Date(deps.now || Date.now()).toISOString();
  await asked(deps).setJSON(`${at.slice(0, 10)}:${id}`, { at, chose, kind: q.kind, area: q.area, typed: q.typed, typed_place: q.typed_place, use: q.use, use_place: q.use_place }, { ttl: 120 * 86400 });
}
async function report(days, deps) {
  const since = new Date((deps.now || Date.now()) - days * 86400e3).toISOString().slice(0, 10);
  const keys = (await asked(deps).list()).blobs.map((b) => b.key).filter((k) => k.slice(0, 10) >= since).sort().reverse();
  const list = (await Promise.all(keys.slice(0, 400).map((k) => asked(deps).get(k, { type: 'json' })))).filter(Boolean);
  const count = (c) => list.filter((x) => x.chose === c).length;
  return { on: process.env.PINCODE_CHECK === 'on', days, answered: keys.length, use: count('use'), change: count('change'), keep: count('keep'), list };
}

async function handle(event, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const q = event.queryStringParameters || {};
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { /* empty */ }

  if ((event.httpMethod === 'GET' && q.report) || Array.isArray(body.test)) {
    const block = (deps.requireAdmin || require('./utils/admin-auth').requireAdmin)(event, CORS);
    if (block) return block;
    if (q.report) return reply(await report(Math.min(120, Math.max(1, Number(q.report) || 30)), deps));
    const usage = [];
    const out = await Promise.all(body.test.slice(0, 25).map(async (a) => {
      const t = Date.now();
      const r = await (deps.checkPincode || checkPincode)(parts(a) || {}, { fresh: true, trace: true, model: body.model, usage });
      return { ...r, ms: Date.now() - t };
    }));
    return reply({ on: process.env.PINCODE_CHECK === 'on', out, usage });
  }
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };
  if (body.chose) {
    try { await saveAnswer({ id: String(body.id || ''), chose: String(body.chose) }, deps); } catch (e) { console.warn('[address-check] answer:', e.message); }
    return reply({ ok: true });
  }

  const address = String(body.address || '').slice(0, 400);
  const pincode = String(body.pincode || '').replace(/\D/g, '').slice(0, 6);
  const ip = clientIp(event.headers || {});
  const [google, pin] = await Promise.all([
    googleHint({ address, pincode }, ip, deps),
    body.fit ? pinQuestion({ ...body, address, pincode }, ip, deps) : null,
  ]);
  return reply(pin ? { ...google, pin } : google);
}

exports.handler = (event, context) => handle(event, { later: context && context.waitUntil });
exports._handle = handle;

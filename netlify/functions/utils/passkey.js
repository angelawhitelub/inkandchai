/**
 * Shared helpers for admin WebAuthn passkey endpoints.
 *
 * RP (Relying Party) is locked to inkandchai.in. Override via env:
 *   PASSKEY_RP_ID      (default 'inkandchai.in')
 *   PASSKEY_RP_ORIGIN  (default 'https://inkandchai.in')
 */

const crypto = require('crypto');
const { getAdminPayload, getSigningSecret, legacyKeyOk, signAdminToken } = require('./admin-auth');
const { isStaff } = require('./staff-permissions');

const RP_ID     = process.env.PASSKEY_RP_ID     || 'inkandchai.in';
const RP_ORIGIN = process.env.PASSKEY_RP_ORIGIN || 'https://inkandchai.in';
const RP_NAME   = 'Ink & Chai Admin';
const USERNAME  = 'admin';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;  // 5 minutes

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type':                 'application/json',
};

function json(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body) };
}

function preflight(event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  return null;
}

// The OWNER only: a passkey signs in as owner, so an employee's login must never
// be able to set one up (until 25 Dec 2026 any valid login could; only the page
// hid the button). Accept either the owner's session token (header, or the
// remembered-browser cookie) OR the legacy X-Admin-Key (ADMIN_SECRET / ADMIN_PASSWORD). All comparisons are
// constant-time via utils/admin-auth (and the inline ADMIN_PASSWORD branch
// below uses crypto.timingSafeEqual).
function adminAuthOk(event) {
  const payload = getAdminPayload(event);
  if (payload && !isStaff(payload)) return true;
  const sent = (event.headers || {})['x-admin-key'] || (event.headers || {})['X-Admin-Key'] || '';
  if (!sent) return false;
  if (legacyKeyOk(sent)) return true;
  const password = process.env.ADMIN_PASSWORD || '';
  if (!password) return false;
  const a = Buffer.from(String(sent));
  const b = Buffer.from(password);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch { return false; }
}

// What we hand back to the browser after a successful passkey login.
//   • adminToken: signed, time-bounded — preferred for all new requests
//   • adminKey:   raw ADMIN_SECRET — kept for one transition release so
//                 already-deployed admin SPAs keep working until refresh
function adminSessionResponse() {
  return {
    adminToken: signAdminToken({ sub: 'admin' }),
    adminKey:   process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD || '',
  };
}

// Back-compat alias — older callers used this name. Returns ONLY the legacy
// key; new code should use adminSessionResponse() instead.
function adminSecretValue() {
  return process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD || '';
}

// Registered devices: public keys only, kept in KV like the staff permissions.
// (Until 25 Dec 2026 this used two Supabase tables that were never created, so
// no passkey could ever be set up.) KV reads can be up to a minute old.
const STORE = 'admin';
const KEY = 'passkeys';
const MAX_PASSKEYS = 20;
const store = () => require('@netlify/blobs').getStore(STORE);

async function readPasskeys(st = store()) {
  const list = await st.get(KEY, { type: 'json' });
  return Array.isArray(list) ? list : [];
}

/** False when this device is already saved. */
async function addPasskey(cred, st = store()) {
  const list = await readPasskeys(st);
  if (list.some((c) => c.credential_id === cred.credential_id)) return false;
  if (list.length >= MAX_PASSKEYS) throw new Error(`There are already ${MAX_PASSKEYS} passkeys. Remove one first.`);
  await st.setJSON(KEY, [...list, { ...cred, created_at: new Date().toISOString() }]);
  return true;
}

// Only some security keys count their uses (Touch ID and phones always say 0).
// Kept apart from the list, so a sign-in never rewrites it from an old copy.
const counterKey = (id) => `passkey-counter/${id}`;
async function readCounter(cred, st = store()) {
  return Math.max(Number(cred.counter) || 0, Number(await st.get(counterKey(cred.credential_id), { type: 'json' })) || 0);
}
async function saveCounter(id, counter, st = store()) {
  if (counter > 0) await st.setJSON(counterKey(id), counter);
}

// The one-time code a device signs: purpose, time and random bytes, sealed with
// the admin signing secret. Nothing is stored until it is used. The sealed text
// starts with a word no admin token can contain, so neither passes as the other.
const PURPOSES = { register: 1, login: 2 };
const HEAD = 25;                                     // purpose 1 + time 8 + random 16
function seal(head) {
  const secret = getSigningSecret();
  if (!secret) throw new Error('Admin auth not configured');
  return crypto.createHmac('sha256', secret).update('passkey-challenge|').update(head).digest();
}
function newChallenge(purpose, now = Date.now()) {
  const head = Buffer.alloc(HEAD);
  head[0] = PURPOSES[purpose];
  head.writeBigUInt64BE(BigInt(now), 1);
  crypto.randomBytes(16).copy(head, 9);
  return new Uint8Array(Buffer.concat([head, seal(head)]));
}

/** True once for a code this site made for this purpose in the last 5 minutes. */
async function consumeChallenge(challenge, purpose, st = store(), now = Date.now()) {
  const raw = Buffer.from(String(challenge || ''), 'base64url');
  if (raw.length !== HEAD + 32) return false;
  const head = raw.subarray(0, HEAD);
  if (!crypto.timingSafeEqual(raw.subarray(HEAD), seal(head))) return false;
  const age = now - Number(head.readBigUInt64BE(1));
  if (head[0] !== PURPOSES[purpose] || age < 0 || age > CHALLENGE_TTL_MS) return false;
  const used = `passkey-used/${raw.toString('hex', 9, HEAD)}`;
  if (await st.get(used)) return false;
  await st.setJSON(used, 1, { ttl: 600 });
  return true;
}

module.exports = { RP_ID, RP_ORIGIN, RP_NAME, USERNAME, CORS, json, preflight, adminAuthOk, adminSecretValue, adminSessionResponse, readPasskeys, addPasskey, readCounter, saveCounter, newChallenge, consumeChallenge };

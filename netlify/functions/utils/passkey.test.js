'use strict';
// Owner, 25 Dec 2026: "Set up Passkey" said "Sign in with your password first"
// although a remembered login was open. And a passkey signs in as the owner, so
// an employee's login must never be able to set one up.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

process.env.ADMIN_SECRET = 'test-secret-value';
delete process.env.ADMIN_TOKEN_SECRET;
const auth = require('./admin-auth');

/** The passkey functions over an in-memory settings store. */
function load() {
  const kv = new Map();
  const st = {
    get: async (k, o) => { const v = kv.get(k); return v === undefined ? null : o && o.type === 'json' ? JSON.parse(v) : v; },
    setJSON: async (k, v) => { kv.set(k, JSON.stringify(v)); },
  };
  const real = Module._load;
  const fake = function (request, ...rest) { return request === '@netlify/blobs' ? { getStore: () => st } : real.call(this, request, ...rest); };
  Module._load = fake;
  try {
    delete require.cache[require.resolve('./passkey')];
    const out = { kv, st, lib: require('./passkey'), saved: () => JSON.parse(kv.get('passkeys') || '[]') };
    for (const n of ['passkey-register-options', 'passkey-register-verify', 'passkey-login-options', 'passkey-login-verify']) {
      const f = path.join(__dirname, `../${n}.js`);
      delete require.cache[f];
      const { handler } = require(f);
      out[n] = async (headers = {}, body = {}) => { Module._load = fake; let r; try { r = await handler({ httpMethod: 'POST', path: `/.netlify/functions/${n}`, headers, body: JSON.stringify(body) }); } finally { Module._load = real; } return { status: r.statusCode, body: JSON.parse(r.body) }; };
    }
    return out;
  } finally { Module._load = real; }
}

/** A pretend Touch ID: answers registration and sign-in the way a browser does. */
function device() {
  const b64 = (b) => Buffer.from(b).toString('base64url');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }), id = crypto.randomBytes(32);
  const head = (flags) => Buffer.concat([crypto.createHash('sha256').update('inkandchai.in').digest(), Buffer.from([flags, 0, 0, 0, 0])]);
  const client = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: 'https://inkandchai.in', crossOrigin: false }));
  const bytes = (b) => Buffer.concat([Buffer.from([0x58, b.length]), b]);
  const text = (s) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);
  return {
    create(o) {
      const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), bytes(Buffer.from(jwk.x, 'base64url')), Buffer.from([0x22]), bytes(Buffer.from(jwk.y, 'base64url'))]);
      const data = Buffer.concat([head(0x45), Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
      const att = Buffer.concat([Buffer.from([0xa3]), text('fmt'), text('none'), text('attStmt'), Buffer.from([0xa0]), text('authData'), bytes(data)]);
      return { id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(client('webauthn.create', o.challenge)), attestationObject: b64(att), transports: ['internal'] } };
    },
    get(o) {
      const data = head(0x05), json = client('webauthn.get', o.challenge);
      const signature = crypto.sign('sha256', Buffer.concat([data, crypto.createHash('sha256').update(json).digest()]), privateKey);
      return { id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(json), authenticatorData: b64(data), signature: b64(signature) } };
    },
  };
}

const cookie = (opts) => ({ cookie: `iac_admin_session=${auth.signAdminToken(opts)}` });
const owner = { sub: 'email:owner@example.com', role: 'owner' };
const staff = { sub: 'email:staff@example.com', role: 'support' };

test('a remembered owner login sets up a passkey and the passkey signs in', async () => {
  const api = load(), touch = device(), session = cookie(owner);
  const opts = await api['passkey-register-options'](session);
  assert.equal(opts.status, 200);
  const saved = await api['passkey-register-verify'](session, { attResp: touch.create(opts.body), deviceLabel: 'Mac (Touch ID)' });
  assert.deepEqual(saved, { status: 200, body: { ok: true } });
  assert.equal(api.saved().length, 1);
  // the same answer cannot be sent twice, and the same device is not saved twice
  assert.equal((await api['passkey-register-verify'](session, { attResp: touch.create(opts.body) })).status, 400);
  const twice = await api['passkey-register-options'](session);
  assert.deepEqual(twice.body.excludeCredentials.map((c) => c.id), [api.saved()[0].credential_id]);
  assert.equal((await api['passkey-register-verify'](session, { attResp: touch.create(twice.body) })).body.already, true);
  assert.equal(api.saved().length, 1);
  const ask = await api['passkey-login-options']();
  assert.equal(ask.body.hasPasskeys, true);
  const answer = touch.get(ask.body.options);
  const signedIn = await api['passkey-login-verify']({}, { authResp: answer });
  assert.equal(signedIn.status, 200);
  assert.equal(auth.verifyAdminToken(signedIn.body.adminToken).role, 'owner');
  assert.equal((await api['passkey-login-verify']({}, { authResp: answer })).status, 400);   // replayed
  // a second device keeps the first one
  const phone = device(), more = await api['passkey-register-options'](session);
  await api['passkey-register-verify'](session, { attResp: phone.create(more.body) });
  assert.equal(api.saved().length, 2);
  // another device's signature does not
  const again = await api['passkey-login-options']();
  const fake = { ...device().get(again.body.options), id: touch.create(opts.body).id, rawId: touch.create(opts.body).id };
  assert.notEqual((await api['passkey-login-verify']({}, { authResp: fake })).status, 200);
});

test('an employee, a stranger or an old session cannot set up a passkey', async () => {
  const api = load();
  const refused = [cookie(staff), { 'x-admin-token': auth.signAdminToken(staff) }, { ...cookie(staff), 'x-admin-key': 'their own password' },
    {}, { 'x-admin-key': 'wrong' }, cookie({ ...owner, ttlMs: -1 }), { cookie: 'iac_admin_session=v1.e30.x' }];
  for (const headers of refused) {
    for (const n of ['passkey-register-options', 'passkey-register-verify']) assert.equal((await api[n](headers, { attResp: { response: { clientDataJSON: 'e30' } } })).status, 401);
  }
  assert.equal(api.kv.size, 0);
  assert.equal((await api['passkey-register-options']({ 'x-admin-key': 'test-secret-value' })).status, 200);
});

test('a one-time code is only good for its purpose, for 5 minutes, unchanged', async () => {
  const { lib, st } = load();
  const text = (u8) => Buffer.from(u8).toString('base64url');
  const now = Date.now(), ok = (c, p, at = now) => lib.consumeChallenge(c, p, st, at);
  const code = text(lib.newChallenge('login', now));
  assert.equal(await ok(code, 'register'), false);
  assert.equal(await ok(code, 'login', now + 5 * 60e3 + 1), false);
  assert.equal(await ok(code, 'login', now - 1), false);
  const bent = Buffer.from(code, 'base64url'); bent[0] = 1;
  assert.equal(await ok(text(bent), 'register'), false);
  for (const junk of ['', null, 'none', text(Buffer.alloc(57)), auth.signAdminToken(owner)]) assert.equal(await ok(junk, 'login'), false);
  assert.equal(await ok(code, 'login'), true);
  assert.equal(await ok(code, 'login'), false);
  assert.equal(auth.verifyAdminToken(code), null);
});

test('the admin button works in every signed-in state', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../../../public/admin/index.html'), 'utf8');
  const cut = (name) => { const at = html.indexOf(`async function ${name}(`); return html.slice(at, html.indexOf('\n}\n', at) + 3); };
  const press = async (state) => {
    const alerts = [], calls = [];
    const sdk = { startRegistration: async () => ({ id: 'x' }) };
    const fetch = async (url, o) => { calls.push([url.split('/').pop(), o]); return { ok: true, json: async () => ({ ok: true }) }; };
    await new Function('window', 'document', 'alert', 'fetch', 'navigator', 'SimpleWebAuthnBrowser', 'adminToken', 'adminKey', 'adminCookieSession',
      `${cut('adminFetch')}${cut('passkeyRegister')}return passkeyRegister();`)({ PublicKeyCredential: {}, SimpleWebAuthnBrowser: sdk }, { getElementById: () => null }, (m) => alerts.push(m), fetch, { userAgent: 'Macintosh' }, sdk, state.token || '', state.key || '', !!state.cookie);
    return { alerts, calls };
  };
  for (const state of [{ cookie: true }, { token: 't' }, { key: 'p' }]) {
    const { alerts, calls } = await press(state);
    assert.match(alerts[0], /Passkey set up/);
    assert.deepEqual(calls.map((c) => c[0]), ['passkey-register-options', 'passkey-register-verify']);
    assert.ok(calls.every((c) => c[1].credentials === 'same-origin'));
  }
  const out = await press({});
  assert.match(out.alerts[0], /Sign in first/);
  assert.equal(out.calls.length, 0);
});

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

Object.assign(process.env, { ADMIN_SECRET: 'test-secret-value', SUPABASE_URL: 'x', SUPABASE_SERVICE_KEY: 'x' });
delete process.env.ADMIN_TOKEN_SECRET;
const auth = require('./admin-auth');

/** The passkey functions over two in-memory tables. */
function load(tables = { admin_passkeys: [], webauthn_challenges: [] }, broken = '') {
  const from = (name) => {
    const where = []; let op = 'select', value;
    const rows = () => tables[name].filter((r) => where.every(([k, v]) => r[k] === v));
    const run = () => {
      if (broken === name) return { data: null, error: { message: `no table ${name}` } };
      if (op === 'insert') { tables[name].push({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...value }); return { data: null, error: null }; }
      if (op === 'delete') { const gone = rows(); tables[name] = tables[name].filter((r) => !gone.includes(r)); return { data: null, error: null }; }
      if (op === 'update') rows().forEach((r) => Object.assign(r, value));
      return { data: rows(), error: null };
    };
    const q = {
      select: () => q, eq: (k, v) => { where.push([k, v]); return q; },
      insert: (v) => { op = 'insert'; value = v; return q; }, update: (v) => { op = 'update'; value = v; return q; }, delete: () => { op = 'delete'; return q; },
      maybeSingle: async () => { const r = run(); return { data: r.data && r.data[0] ? r.data[0] : null, error: r.error }; },
      then: (ok, no) => Promise.resolve(run()).then(ok, no),
    };
    return q;
  };
  const real = Module._load;
  Module._load = function (request, ...rest) { return request === '@supabase/supabase-js' ? { createClient: () => ({ from }) } : real.call(this, request, ...rest); };
  try {
    delete require.cache[require.resolve('./passkey')];
    const out = { tables };
    for (const n of ['passkey-register-options', 'passkey-register-verify', 'passkey-login-options', 'passkey-login-verify']) {
      const f = path.join(__dirname, `../${n}.js`);
      delete require.cache[f];
      const { handler } = require(f);
      out[n] = async (headers = {}, body = {}) => { const r = await handler({ httpMethod: 'POST', path: `/.netlify/functions/${n}`, headers, body: JSON.stringify(body) }); return { status: r.statusCode, body: JSON.parse(r.body) }; };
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
  assert.equal(api.tables.admin_passkeys.length, 1);
  assert.equal(api.tables.webauthn_challenges.length, 0);
  const ask = await api['passkey-login-options']();
  assert.equal(ask.body.hasPasskeys, true);
  const signedIn = await api['passkey-login-verify']({}, { authResp: touch.get(ask.body.options) });
  assert.equal(signedIn.status, 200);
  assert.equal(auth.verifyAdminToken(signedIn.body.adminToken).role, 'owner');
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
  assert.deepEqual(api.tables, { admin_passkeys: [], webauthn_challenges: [] });
  assert.equal((await api['passkey-register-options']({ 'x-admin-key': 'test-secret-value' })).status, 200);
});

test('a missing table is reported, not shown as an expired request', async () => {
  for (const name of ['admin_passkeys', 'webauthn_challenges']) {
    const r = await load(undefined, name)['passkey-register-options'](cookie(owner));
    assert.equal(r.status, 500);
    assert.match(r.body.error, new RegExp(`no table ${name}`));
  }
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

'use strict';

// Owner, 24 Dec 2026: Gmail connected, but the page loaded twice and showed
// "Google OAuth exchange failed: Bad Request" (Google's code works once).
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-secret';
const G = require('./gmail');
const { signAdminToken } = require('./admin-auth');
let row = null; let used = false;
Object.assign(G, {
  requireConfig: () => {}, encrypt: (v) => v, decrypt: (v) => v,
  exchangeCode: async () => { if (used) throw new Error('Google OAuth exchange failed: Bad Request'); used = true; return { access_token: 'a', refresh_token: 'r' }; },
  accessToken: async (r) => { if (r !== 'r') throw new Error('ended'); return 'a'; },
  gmailFetch: async () => ({ emailAddress: 's@example.test', historyId: '1' }),
  getIntegration: async () => row,
  saveIntegration: async (v) => { row = { ...v, updated_at: new Date().toISOString() }; },
});
const { handler } = require('../gmail-oauth-callback');
const call = () => handler({ queryStringParameters: { code: 'c', state: signAdminToken({ sub: 'gmail-oauth', role: 'owner', ttlMs: 60e3 }) } });

test('a second load of the same Google answer goes to the admin, not an error', async () => {
  assert.equal((await call()).statusCode, 302);
  assert.equal((await call()).statusCode, 302);
});

test('a real failure still shows, and a forged link is refused', async () => {
  row = { ...row, refresh_token_encrypted: 'old', updated_at: '2026-08-04T00:00:00Z' };
  const r = await call();
  assert.equal(r.statusCode, 500);
  assert.match(r.body, /Gmail setup failed/);
  assert.equal((await handler({ queryStringParameters: { code: 'c', state: 'x' } })).statusCode, 400);
});

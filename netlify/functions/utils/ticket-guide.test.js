'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signAdminToken } = require('./admin-auth');
const { accessFor } = require('./staff-permissions');
const { handle } = require('../admin-support-tickets');

process.env.ADMIN_TOKEN_SECRET = 'ticket-guide-test-only';
process.env.SUPABASE_URL = 'https://example.invalid';
process.env.SUPABASE_SERVICE_KEY = 'unused';

function call(email, write = false, role = 'support', tickets = true) {
  return {
    path: '/.netlify/functions/admin-support-tickets',
    httpMethod: write ? 'POST' : 'GET',
    queryStringParameters: write ? {} : { guide: '1' },
    headers: email ? { 'x-admin-token': signAdminToken({ sub: 'email:' + email, role }) } : {},
    staffAccess: accessFor([email], { [email]: { tickets } }),
    body: write ? JSON.stringify({ action: 'guide_seen', email: 'other@example.com' }) : '',
  };
}

test('the guide follows the signed employee across sessions, without affecting colleagues', async () => {
  const saved = new Map();
  const deps = { guideStore: { get: k => saved.get(k), setJSON: (k,v) => saved.set(k,v) } };
  const read = async email => JSON.parse((await handle(call(email), deps)).body);
  const me = 'care@example.com';
  assert.equal((await read(me)).seen, false);
  assert.equal((await handle(call(me, true), deps)).statusCode, 200);
  assert.equal((await read(me)).seen, true);
  assert.equal((await read('other@example.com')).seen, false);
  assert.equal(saved.size, 1);
});

test('only staff with ticket permission can see or acknowledge the guide', async () => {
  for (const write of [false, true]) {
    assert.equal((await handle(call('', write), {})).statusCode, 401);
    assert.equal((await handle(call('o@example.com', write, 'owner'), {})).statusCode, 403);
    assert.equal((await handle(call('s@example.com', write, 'support', false), {})).statusCode, 403);
  }
});

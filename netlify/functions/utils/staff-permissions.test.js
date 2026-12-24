'use strict';
// Tick boxes per employee (owner, 24 Dec 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || 'test-signing-secret-for-staff-permissions';

const { signAdminToken, requireAdmin, staffMay, STAFF_ENDPOINT_PERMISSIONS } = require('./admin-auth');
const P = require('./staff-permissions');

const EMAIL = 'care@example.com';
const token = signAdminToken({ sub: `email:${EMAIL}`, role: 'support' });
const owner = signAdminToken({ sub: 'email:owner@example.com', role: 'owner' });
/** A call as the Worker hands it over, with this login's saved ticks. */
const call = (name, body, saved, t = token) => ({
  path: `/.netlify/functions/${name}`, httpMethod: 'POST', headers: { 'x-admin-token': t }, body: JSON.stringify(body || {}),
  staffAccess: P.accessFor([EMAIL], saved ? { [EMAIL]: saved } : {}),
});
const code = (...a) => (requireAdmin(call(...a)) || { statusCode: 200 }).statusCode;

test('a login with no ticks keeps everything it had; only the new things start off', () => {
  for (const [name, body] of [['phonepe-refund'], ['razorpay-refund'], ['admin-not-picked-up-cancel'], ['cancel-replacement'],
    ['admin-create-replacement'], ['admin-clone-order'], ['process-return', { action: 'approve' }], ['process-return', { action: 'issue_wallet' }],
    ['update-order-status', { status: 'cancelled' }], ['update-order-status', { status: 'refunded' }], ['update-order-details'], ['admin-support-tickets', { action: 'reply' }],
    ['bot-inbox'], ['upload-site-reel'], ['mark-refund-upi-paid'], ['get-orders'], ['admin-change-password']]) {
    assert.equal(code(name, body), 200, name);
    assert.equal(requireAdmin({ ...call(name, body), staffAccess: undefined }), null, `${name} in-process`);
  }
  assert.equal(code('admin-issue-store-credit'), 403);
  assert.equal(code('admin-apply-store-credit'), 403);
  assert.equal(code('admin-support-tickets', { action: 'close', quiet: true }), 403);
  assert.equal(code('admin-support-tickets', { action: 'close' }), 200);
});

test('store credit works once ticked, and says who to ask when it is not', () => {
  assert.equal(code('admin-issue-store-credit', {}, { store_credit: true }), 200);
  const r = requireAdmin(call('admin-issue-store-credit'));
  assert.match(JSON.parse(r.body).error, /Give store credit.*owner/);
});

test('refunds off closes every way to send money back', () => {
  const off = { refunds: false };
  for (const [name, body] of [['phonepe-refund'], ['razorpay-refund'], ['phonepe-retry-refunds-background'], ['admin-not-picked-up-cancel'], ['cancel-replacement'],
    ['courier-void-stuck'], ['mark-refund-upi-paid'], ['request-refund-upi'], ['process-return', { action: 'refund_phonepe' }],
    ['process-return', { action: 'mark_refunded' }], ['process-return', { action: 'issue_wallet' }], ['update-order-status', { status: 'refunded' }]]) {
    assert.equal(code(name, body, off), 403, `${name} ${JSON.stringify(body || {})}`);
  }
  assert.equal(code('process-return', { action: 'approve' }, off), 200);
  assert.equal(code('process-return', { action: 'issue_wallet' }, { refunds: false, store_credit: true }), 200);
  assert.equal(code('update-order-status', { status: 'shipped' }, off), 200);
  assert.equal(staffMay(call('update-order-status', {}, off), 'refunds'), false);
  assert.equal(staffMay(call('update-order-status', {}), 'refunds'), true);
});

test('each other box closes its own thing only', () => {
  const only = (id, name, body) => {
    assert.equal(code(name, body, { [id]: false }), 403, `${id} ${name}`);
    assert.equal(code('get-orders', {}, { [id]: false }), 200);
  };
  only('replacements', 'admin-create-replacement');
  only('clone_orders', 'admin-clone-order');
  only('returns', 'process-return', { action: 'approve' });
  only('cancel_orders', 'update-order-status', { status: 'cancelled' });
  only('edit_orders', 'update-order-status', { status: 'delivered' });
  only('edit_orders', 'update-order-details');
  only('tickets', 'admin-support-tickets', { action: 'reply' });
  only('bot_inbox', 'bot-inbox');
  only('reels', 'admin-site-reels');
  assert.equal(code('admin-clone-order', {}, { replacements: false }), 200);
});

test('the owner is never limited, and nothing outside the staff list opens', () => {
  const none = Object.fromEntries(P.PERMISSIONS.map((p) => [p.id, false]));
  assert.equal(code('phonepe-refund', {}, none, owner), 200);
  assert.equal(staffMay(call('x', {}, none, owner), 'refunds'), true);
  const every = Object.fromEntries(P.PERMISSIONS.map((p) => [p.id, true]));
  for (const name of ['admin-users', 'xpressbees-ship', 'delete-order', 'update-product-override', 'admin-promotions']) assert.equal(code(name, {}, every), 403, name);
  for (const name of Object.keys(P.NEEDS)) assert.ok(STAFF_ENDPOINT_PERMISSIONS[name], `${name} is reachable by staff at all`);
});

test('ticks that cannot be read refuse rather than guess', () => {
  const ev = { ...call('phonepe-refund'), staffAccess: P.accessFor([EMAIL], undefined) };
  assert.match(JSON.parse(requireAdmin(ev).body).error, /try again/);
  assert.equal(staffMay(ev, 'refunds'), false);
  assert.equal(requireAdmin({ ...ev, path: '/.netlify/functions/get-orders' }), null);
  // Ticks belong to the signed email, not to another login on the same request.
  assert.equal(requireAdmin({ ...ev, staffAccess: P.accessFor(['other@example.com'], {}) }).statusCode, 403);
});

test('saving: known boxes only, other logins untouched, a header cannot fake it', () => {
  assert.deepEqual(P.clean({ refunds: false, store_credit: 'yes', owner: true }), { refunds: false });
  assert.equal(P.effective({ refunds: false }).refunds, false);
  assert.equal(P.effective(null).store_credit, false);
  const src = fs.readFileSync(path.join(__dirname, 'staff-permissions.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '../../../worker/index.js'), 'utf8');
  assert.ok(!/x-staff/i.test(src));
  assert.match(src, /if \(staffAccess\) event\.staffAccess = staffAccess;/);
});

test('cancelling an order paid online needs refunds, before anything is changed', async () => {
  const { handler } = require('../update-order-status');
  const src = fs.readFileSync(path.join(__dirname, '../update-order-status.js'), 'utf8');
  assert.equal(typeof handler, 'function');
  const gate = src.indexOf("!staffMay(event, 'refunds')");
  assert.ok(gate > 0 && gate < src.indexOf(".from('orders').update("), 'checked before the first write');
});

test('the admin page knows every box, and hides by functions that exist', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../../public/admin/index.html'), 'utf8');
  const block = html.slice(html.indexOf('const STAFF_BUTTONS = {'), html.indexOf('function applyStaffButtons()'));
  const map = new Function(`${block}; return STAFF_BUTTONS;`)();
  const ids = new Set(P.PERMISSIONS.map((p) => p.id));
  for (const [id, fns] of Object.entries(map)) {
    assert.ok(ids.has(id), id);
    for (const fn of fns) assert.match(html, new RegExp(`function ${fn}\\(`), fn);
  }
  const can = new Function('adminRole', 'adminPerms', `${html.slice(html.indexOf('function staffCan(id) {'), html.indexOf('let adminIdleTimer'))}; return staffCan;`);
  assert.equal(can('owner', null)('store_credit'), true);
  assert.equal(can('support', null)('store_credit'), false);
  assert.equal(can('support', null)('refunds'), true);
  assert.equal(can('support', { refunds: false, store_credit: true })('refunds'), false);
  assert.equal(can('support', { refunds: false, store_credit: true })('store_credit'), true);
});

test('one box saved for one login leaves the rest as they were; the credit list keeps the newest', async () => {
  const kv = { 'staff-permissions': { 'other@example.com': { refunds: false } } };
  const st = { get: async (k) => (kv[k] === undefined ? null : JSON.parse(JSON.stringify(kv[k]))), setJSON: async (k, v) => { kv[k] = v; } };
  const saved = await P.savePermissions('Care@Example.com', { store_credit: true, nonsense: true }, st);
  assert.equal(saved.store_credit, true);
  assert.equal(saved.refunds, true);
  assert.ok(!('nonsense' in saved));
  assert.deepEqual(kv['staff-permissions']['other@example.com'], { refunds: false });
  assert.equal((await P.savePermissions(EMAIL, { refunds: false }, st)).store_credit, true);
  await P.logStaffCredit({ code: 'A' }, st); await P.logStaffCredit({ code: 'B' }, st);
  assert.deepEqual((await P.readStaffCredits(st)).map((c) => c.code), ['B', 'A']);
  // Storage down: the save fails, it does not start again from an empty list.
  await assert.rejects(P.savePermissions(EMAIL, { refunds: true }, { get: async () => { throw new Error('kv down'); }, setJSON: async () => assert.fail('must not write') }));
});

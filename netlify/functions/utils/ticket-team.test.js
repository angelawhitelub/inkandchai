'use strict';

// Owner, 23 Dec 2026: "i want record the no of tickets the employee resolves".
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || 'test-signing-secret-for-ticket-team';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://db.example.test';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test';

const { signAdminToken } = require('./admin-auth');
const Team = require('./ticket-team');
const A = require('./support-ticket-actions');
const T = require('./support-ticket');
const { handle } = require('../admin-support-tickets');

const NOW = Date.parse('2026-12-23T12:00:00Z');   // 5:30 PM in India
const EMAIL = 'care@example.test';

function setup(n = 3) {
  const clock = { now: NOW };
  const tables = {
    orders: [], support_ticket_events: [],
    support_tickets: Array.from({ length: n }, (_, i) => ({ id: crypto.randomUUID(), ticket_no: `TKT-AAAA${i + 2}2`, order_id: `IC-${i}`, category: 'other', message: 'Where is it', status: 'open',
      customer_email: `buyer${i}@example.test`, created_at: new Date(NOW - 9e6).toISOString(), respond_by: new Date(NOW).toISOString(), due_at: new Date(NOW).toISOString(), evidence: [], reopened_count: 0 })),
  };
  const from = (name) => {
    const f = []; let op = 'select'; let payload; let single = false; let range = null;
    const api = {
      select: () => api, order: () => api, limit: () => api,
      insert(p) { op = 'insert'; payload = p; return api; }, update(p) { op = 'update'; payload = p; return api; },
      eq(c, v) { f.push((r) => r[c] === v); return api; }, neq(c, v) { f.push((r) => r[c] !== v); return api; },
      in(c, v) { f.push((r) => v.includes(r[c])); return api; }, is(c, v) { f.push((r) => (r[c] ?? null) === v); return api; },
      like(c, v) { f.push((r) => String(r[c] || '').startsWith(v.replace('%', ''))); return api; },
      gte(c, v) { f.push((r) => r[c] >= v); return api; }, lt(c, v) { f.push((r) => r[c] < v); return api; },
      range(a, b) { range = [a, b + 1]; return api; },
      maybeSingle() { single = true; return api; }, single() { single = true; return api; },
      then: (ok, no) => Promise.resolve().then(() => {
        if (op === 'insert') { for (const p of [].concat(payload)) tables[name].push({ id: tables[name].length + 1, ...p }); return { data: null, error: null }; }
        let hit = tables[name].filter((r) => f.every((x) => x(r)));
        if (op === 'update') { hit.forEach((r) => Object.assign(r, payload)); return { data: hit, error: null }; }
        if (range) hit = hit.slice(...range);
        return { data: single ? hit[0] || null : hit, error: null };
      }).then(ok, no),
    };
    return api;
  };
  const mails = [];
  const deps = { db: { from }, now: () => clock.now, whatsappOn: false, ownerEmail: 'owner@example.test', aiStore: { get: async () => null },
    sendEmail: async (m) => { mails.push(m); return { ok: true }; }, sendWhatsApp: async () => ({ ok: true }), r2: { configured: false } };
  const call = async (token, method, body, q = {}) => {
    const r = await handle({ httpMethod: method, path: '/.netlify/functions/admin-support-tickets', headers: { 'x-admin-token': token }, queryStringParameters: q, body: body && JSON.stringify(body) }, deps);
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  return { tables, deps, clock, mails, call, tickets: tables.support_tickets };
}
const staff = signAdminToken({ sub: `email:${EMAIL}`, role: 'support' });
const owner = signAdminToken({ sub: 'email:owner@example.test', role: 'owner' });
const person = (rec, by) => rec.body.people.find((p) => p.by === by);

test('counts the tickets each person resolved, and only for the owner to see', async () => {
  const s = setup(4);
  const [a, b, c, d] = s.tickets;
  assert.equal((await s.call(staff, 'POST', { action: 'reply', id: a.id, message: 'It leaves tomorrow.' })).status, 200);
  await s.call(staff, 'POST', { action: 'close', id: a.id, resolution: 'Sent the tracking link.' });
  await s.call(staff, 'POST', { action: 'close', id: b.id, resolution: 'Refund was made.' });
  await s.call(owner, 'POST', { action: 'close', id: c.id, resolution: 'Spoke to the customer.' });
  await A.staffClose(s.deps, { id: d.id, resolution: 'Closed by our automatic job.' });

  assert.equal((await s.call(staff, 'GET', null, { team: 'today' })).status, 403);
  const rec = await s.call(owner, 'GET', null, { team: 'today' });
  assert.deepEqual(rec.body.people.map((p) => p.by), [EMAIL, 'owner']);
  const p = person(rec, EMAIL);
  assert.deepEqual([p.resolved, p.came_back, p.replies, p.tickets_answered], [2, 0, 1, 1]);
  assert.deepEqual(p.tickets.map((t) => t.ticket_no).sort(), [a.ticket_no, b.ticket_no].sort());
  assert.deepEqual(p.days, [{ day: '2026-12-23', resolved: 2, replies: 1 }]);
  assert.equal(person(rec, 'owner').resolved, 1);
  assert.equal((await s.call(owner, 'GET', null, { team: 'yesterday' })).body.people.length, 0);
});

test('only the owner can close a ticket without telling the customer', async () => {
  const s = setup(1); const [a] = s.tickets;
  const body = { action: 'close', id: a.id, resolution: 'Delivered on 10 Nov.', quiet: true };
  assert.equal((await s.call(staff, 'POST', body)).status, 403);
  assert.notEqual(a.status, 'closed');
  assert.deepEqual((await s.call(owner, 'POST', body)).body, { ok: true, status: 'closed', messaged: false });
  assert.equal(s.mails.length, 0);
});

test('a reopened ticket stops counting; closing it again counts it once, for whoever closed it last', async () => {
  const s = setup(1); const [a] = s.tickets;
  await s.call(staff, 'POST', { action: 'close', id: a.id, resolution: 'Should be fine now.' });
  s.clock.now += 3600e3;
  await s.call(owner, 'POST', { action: 'reopen', id: a.id });
  let p = person(await s.call(owner, 'GET', null, { team: 'today' }), EMAIL);
  assert.deepEqual([p.resolved, p.came_back], [0, 1]);
  s.clock.now += 3600e3;
  await s.call(staff, 'POST', { action: 'close', id: a.id, resolution: 'Replacement sent.' });
  p = person(await s.call(owner, 'GET', null, { team: 'today' }), EMAIL);
  assert.deepEqual([p.resolved, p.came_back], [1, 0]);
  s.clock.now += 3600e3;
  await s.call(owner, 'POST', { action: 'reopen', id: a.id });
  s.clock.now += 3600e3;
  await s.call(owner, 'POST', { action: 'close', id: a.id, resolution: 'Called and settled.' });
  const rec = await s.call(owner, 'GET', null, { team: 'today' });
  assert.deepEqual([person(rec, EMAIL).resolved, person(rec, 'owner').resolved], [0, 1]);
});

test('the name shows in the admin and never reaches the customer', async () => {
  const s = setup(1); const [a] = s.tickets;
  await s.call(staff, 'POST', { action: 'reply', id: a.id, message: 'It leaves tomorrow.' });
  await s.call(staff, 'POST', { action: 'note', id: a.id, body: '👤 close · someone@example.test' });
  await s.call(staff, 'POST', { action: 'close', id: a.id, resolution: 'Delivered on Monday.' });
  const d = await s.call(owner, 'GET', null, { id: a.id });
  assert.deepEqual(d.body.events.map((e) => [e.kind, e.by]), [['message', EMAIL], ['note', EMAIL], ['status', EMAIL]]);
  const seen = JSON.stringify(T.publicTicket(s.tickets[0], s.tables.support_ticket_events)) + JSON.stringify(s.mails);
  assert.ok(!seen.includes(EMAIL));
  assert.ok(seen.includes('It leaves tomorrow.'));
  // A note typed to look like a record is not one.
  assert.ok(!person(await s.call(owner, 'GET', null, { team: 'today' }), 'someone@example.test'));
});

test('periods follow the Indian day and month', () => {
  const at = (p, now) => Team.periodRange(p, Date.parse(now)).map((x) => new Date(x).toISOString());
  assert.deepEqual(at('today', '2026-12-31T19:00:00Z'), ['2026-12-31T18:30:00.000Z', '2027-01-01T18:30:00.000Z']);
  assert.deepEqual(at('last_month', '2026-12-31T19:00:00Z'), ['2026-11-30T18:30:00.000Z', '2026-12-31T18:30:00.000Z']);
  assert.deepEqual(at('7d', '2026-12-23T12:00:00Z'), ['2026-12-16T18:30:00.000Z', '2026-12-23T18:30:00.000Z']);
  assert.equal(Team.personOf({ sub: 'system:job', role: 'owner' }), null);
  assert.equal(Team.personOf(null), 'owner');
});

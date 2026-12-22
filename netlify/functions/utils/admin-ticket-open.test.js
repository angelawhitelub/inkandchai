'use strict';

// Admin ticket screen on a poor connection (owner, 22 Dec 2026: "stuck at
// loading ticket"): ask again, say so, and never draw a late answer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../../../public/admin/index.html'), 'utf8');
const cut = (from, to) => {
  const a = html.indexOf(from); const b = html.indexOf(to, a);
  assert.ok(a > 0 && b > a, from);
  return html.slice(a, b);
};
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const hang = (signal) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted'))));

function tkGetWith(answers, token = 'signed') {
  const calls = [];
  const call = (kind) => (url, opts) => { calls.push({ kind, credentials: opts.credentials, signal: opts.signal }); return answers[calls.length - 1](opts.signal); };
  const tkGet = new Function('adminFetch', 'fetch', 'adminToken', `${cut('function tkGet(', 'function tkWhen(')}; return tkGet;`)(call('normal'), call('separate'), token);
  return { tkGet, calls };
}
const FAST = { again: [20, 50], giveUp: 120 };

test('a request that hangs is asked again and the answer is used', async () => {
  const { tkGet, calls } = tkGetWith([hang, async () => reply({ ticket: 1 })]);
  let slow = 0;
  assert.deepEqual(await tkGet('/t', { ...FAST, onSlow: () => { slow += 1; } }), { ticket: 1 });
  assert.equal(slow, 1);
  assert.deepEqual(calls.map((c) => c.kind), ['normal', 'separate']);
  assert.equal(calls[1].credentials, 'omit');
  assert.equal(calls[0].signal.aborted, true);
});

test('a quick answer is asked for once', async () => {
  const { tkGet, calls } = tkGetWith([async () => reply({ ok: 1 })]);
  await tkGet('/t', FAST);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(calls.length, 1);
});

test('no answer at all ends with a message, not an endless wait', async () => {
  const { tkGet, calls } = tkGetWith([hang, hang, hang, hang]);
  await assert.rejects(tkGet('/t', FAST), /no answer after .* connection/);
  assert.equal(calls.length, 3);
});

test('a dropped connection is retried at once; "not found" is final', async () => {
  const drop = async () => { throw new Error('Failed to fetch'); };
  const a = tkGetWith([drop, async () => reply({ ok: 1 })]);
  assert.deepEqual(await a.tkGet('/t', { again: [5000, 9000], giveUp: 10000 }), { ok: 1 });
  const b = tkGetWith([async () => reply({ error: 'Ticket not found' }, 404)]);
  await assert.rejects(b.tkGet('/t', FAST), /Ticket not found/);
  assert.equal(b.calls.length, 1);
  const c = tkGetWith([drop, drop, drop]);
  await assert.rejects(c.tkGet('/t', FAST), /Failed to fetch/);
});

test('without a signed token the retry keeps the login cookie', async () => {
  const { tkGet, calls } = tkGetWith([hang, async () => reply({ ok: 1 })], '');
  await tkGet('/t', FAST);
  assert.deepEqual(calls.map((c) => c.kind), ['normal', 'normal']);
});

test('a late answer for another ticket never replaces the open one', async () => {
  const els = {}; const waiting = {}; const drawn = [];
  const document = { getElementById: (id) => (els[id] ||= { style: {}, innerHTML: '', textContent: '' }) };
  const src = `let tkOpenId = null, tkOpenTurn = 0, tkListAt = Date.now(), tkLoaded = [{ id: 'A', ticket_no: 'TKT-A', preview: 'Where is it' }];
    const TK_API = '/api'; const loadTickets = () => {};
    ${cut('function tkBack()', 'async function loadTickets(')}
    ${cut('async function openTicket(', '// Contact-page tickets have no order')}
    return { openTicket, tkBack };`;
  const page = new Function('document', 'tkGet', 'renderTicketDetail', 'esc', 'tkOrderLabel', 'tkStageChip', src)(
    document, (url) => new Promise((ok) => { waiting[url.slice(-1)] = ok; }), (d) => drawn.push(d.id), String, () => 'General enquiry', () => '');
  const a = page.openTicket('A');
  assert.match(els.tkDetail.innerHTML, /All tickets.*TKT-A.*Where is it/);   // shown before any answer
  const b = page.openTicket('B');
  waiting.B({ id: 'B' }); waiting.A({ id: 'A' });
  await Promise.all([a, b]);
  assert.deepEqual(drawn, ['B']);
  const again = page.openTicket('A');
  page.tkBack();
  waiting.A({ id: 'A' });
  await again;
  assert.deepEqual(drawn, ['B']);
  assert.equal(els.tkDetail.style.display, 'none');
});

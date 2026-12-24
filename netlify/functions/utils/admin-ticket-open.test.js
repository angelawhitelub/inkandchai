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
  const document = { getElementById: (id) => (els[id] ||= { style: {}, innerHTML: '', textContent: '', classList: { toggle() {} } }) };
  const src = `let tkOpenId = null, tkOpenTurn = 0, tkListAt = Date.now(), tkLoaded = [{ id: 'A', ticket_no: 'TKT-A', preview: 'Where is it' }];
    const TK_API = '/api'; const loadTickets = () => {};
    const location = { hash: '#tickets' }, history = { state: null, pushState() {}, back() { tkShowList(); } }, window = { scrollY: 0, scrollTo() {} };
    ${cut("let tkOpenNo = '';", 'async function loadTickets(')}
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

// Owner, 24 Dec 2026: "each ticket shall open in new url so that when i press
// backkey it sends me back to the ticket section not home page".
function browser({ hash = '#tickets', active = true, loaded = true } = {}) {
  const els = {}; const log = [];
  const el = (id) => (els[id] ||= { style: {}, innerHTML: '', textContent: '', classList: { contains: () => els.active !== false, toggle: (_c, on) => { els.onePage = on; } } });
  els.active = active;
  const stack = [{ hash: '#orders', state: null }, { hash, state: null }]; let at = 1;
  const location = { get hash() { return stack[at].hash; } };
  const page = {};
  const history = {
    get state() { return stack[at].state; },
    pushState(state, _t, url) { stack.length = at + 1; stack.push({ hash: url.slice(url.indexOf('#')), state }); at += 1; },
    back() { at -= 1; page.initTabFromHash(); },
  };
  const window = { scrollY: 0, scrollTo: (_x, y) => { window.scrollY = y; }, open: (u) => log.push('newtab ' + u) };
  const src = `let tkOpenId = null, tkOpenTurn = 0, tkListAt = Date.now(), adminTabInitialized = false;
    let tkLoaded = ${loaded} ? [{ id: 'uuid-1', ticket_no: 'TKT-AAAAAA', preview: 'Hi' }] : null;
    const TK_API = '/api', staffTabOpen = () => true, openOrderFromLink = () => {};
    const loadTickets = () => { log.push('reload'); };
    const switchTab = (t, push) => { log.push('tab ' + t); els.active = t === 'tickets'; };
    ${cut("let tkOpenNo = '';", 'async function loadTickets(')}
    ${cut('async function openTicket(', '// Contact-page tickets have no order')}
    ${cut('function initTabFromHash()', '// Orders arrive after login')}
    return { openTicket, tkBack, tkClick, initTabFromHash, open: () => ({ id: tkOpenId, no: tkOpenNo }) };`;
  Object.assign(page, new Function('document', 'tkGet', 'renderTicketDetail', 'esc', 'tkOrderLabel', 'tkStageChip', 'location', 'history', 'window', 'log', 'els', src)(
    { getElementById: el }, async (url) => { log.push('get ' + url); return { ticket: { id: 'uuid-1', ticket_no: 'TKT-AAAAAA' } }; },
    () => {}, String, () => '', () => '', location, history, window, log, els));
  return { page, els, log, location, history, window, stack };
}

test('a ticket has its own address and the Back key returns to the same list', async () => {
  const b = browser();
  b.window.scrollY = 900;
  const plain = { preventDefault() {}, stopPropagation() {} };
  assert.equal(b.page.tkClick(plain, 'TKT-AAAAAA'), false);
  await new Promise((r) => setTimeout(r));
  assert.equal(b.location.hash, '#tickets/TKT-AAAAAA');
  assert.equal(b.els.tkList.style.display, 'none');
  assert.equal(b.els.onePage, true);
  await b.page.openTicket('uuid-1', 'Reply sent');            // refresh after an action
  assert.equal(b.stack.length, 3);                             // adds no second entry
  b.window.scrollY = 0;
  b.history.back();
  assert.equal(b.location.hash, '#tickets');
  assert.equal(b.els.tkList.style.display, '');
  assert.equal(b.els.tkDetail.style.display, 'none');
  assert.equal(b.window.scrollY, 900);
  assert.equal(b.els.onePage, false);
  assert.ok(!b.log.includes('reload') && !b.log.some((l) => l.startsWith('tab')), 'the list is kept, not read again');
});

test('the "All tickets" button does the same as Back, and works on a ticket opened by its link', async () => {
  const b = browser();
  await b.page.openTicket('TKT-AAAAAA');
  b.page.tkBack();
  assert.equal(b.location.hash, '#tickets');
  assert.equal(b.stack.findIndex((e) => e.hash === '#tickets'), 1);

  const c = browser({ hash: '#tickets/TKT-AAAAAA', active: false, loaded: false });
  c.page.initTabFromHash();
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(c.log.slice(0, 2), ['tab tickets', 'get /api?id=TKT-AAAAAA']);
  assert.deepEqual(c.page.open(), { id: 'uuid-1', no: 'TKT-AAAAAA' });   // actions use the row id
  c.page.initTabFromHash();                                              // asked again: nothing typed is lost
  assert.equal(c.log.length, 2);
  c.page.tkBack();
  assert.equal(c.location.hash, '#tickets');
});

test('a ticket can be opened in a new browser tab', () => {
  const b = browser();
  const e = { metaKey: true, target: { closest: () => null } };
  assert.equal(b.page.tkClick(e, 'TKT-AAAAAA'), true);
  assert.deepEqual(b.log, ['newtab /admin/#tickets/TKT-AAAAAA']);
  assert.equal(b.location.hash, '#tickets');
});

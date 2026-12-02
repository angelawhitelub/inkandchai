'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ask = require('./duplicate-ask');
const sched = require('../duplicate-ask-scheduled');

const NOW = Date.parse('2026-12-03T08:00:00Z');
const ADDR = 'House 12, Sector 5, Noida, Uttar Pradesh 201301';
const order = (id, over = {}) => ({
  id: `u-${id}`, razorpay_order_id: id, status: 'cod_pending', amount_paise: 56900,
  created_at: '2026-12-03T06:00:00Z', customer_name: 'Riya Sharma', customer_phone: '9876543210',
  customer_address: ADDR, cart_items: [{ title: 'Atomic Habits', qty: 1 }], tracking_id: null,
  ...over,
});

function memStore() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; },
    async setJSON(k, v) { m.set(k, JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
  };
}

// Just enough PostgREST: from().select().in() / eq / order / limit, awaited.
function fakeDb(orders, inbound = []) {
  return {
    from(table) {
      const rows = table === 'orders' ? orders : inbound;
      const f = [];
      const q = {
        select() { return q; },
        in(col, vals) { f.push((r) => vals.includes(r[col])); return q; },
        eq(col, v) { f.push((r) => r[col] === v); return q; },
        order() { return q; },
        limit() { return q; },
        then(res, rej) { return Promise.resolve({ data: rows.filter((r) => f.every((t) => t(r))), error: null }).then(res, rej); },
      };
      return q;
    },
  };
}

test('daytime window is 09:00-21:00 IST', () => {
  assert.equal(sched.__test.daytimeIST(Date.parse('2026-12-03T03:00:00Z')), false); // 08:30 IST
  assert.equal(sched.__test.daytimeIST(Date.parse('2026-12-03T04:00:00Z')), true);  // 09:30 IST
  assert.equal(sched.__test.daytimeIST(Date.parse('2026-12-03T15:45:00Z')), false); // 21:15 IST
});

test('groups join held orders to their earlier sibling, oldest first', () => {
  const a = order('IC-A'); const b = order('IC-B', { created_at: '2026-12-03T06:10:00Z' });
  const c = order('IC-C', { customer_phone: '9999999999' });
  const holds = new Map([['IC-B', { of: 'IC-A' }]]);
  const g = ask.buildGroups(holds, [b, a, c]);
  assert.equal(g.length, 1);
  assert.deepEqual(g[0].map((o) => o.razorpay_order_id), ['IC-A', 'IC-B']);
});

test('the template carries the orders on one line; address only when they differ', () => {
  const a = order('IC-A'); const b = order('IC-B', { created_at: '2026-12-03T06:10:00Z' });
  const p = ask.askParams([a, b]);
  assert.equal(p[0], 'Riya');
  assert.equal(p[1], 'Atomic Habits');
  assert.match(p[2], /^Order 1: IC-A, ₹569 cash on delivery, 3 Dec.*\. Order 2: IC-B/);
  assert.doesNotMatch(p[2], /\n|201301/);
  const far = order('IC-B', { customer_address: 'Flat 3, MG Road, Pune 411001' });
  assert.match(ask.askParams([a, far])[2], /to House 12, Sector 5 201301.*to Flat 3, MG Road 411001/);
  assert.match(ask.orderLine(order('IC-P', { status: 'paid', razorpay_payment_id: 'pay_1' }), 1), /paid online/);
  assert.match(ask.orderLine(order('IC-S', { status: 'shipped', tracking_id: 'X1' }), 1), /already shipped/);
});

test('answers: buttons, typed numbers, codes, both, and what is left to a person', () => {
  const os = [order('IC-20261202-JUM7N'), order('IC-20261202-VPSB8')];
  assert.deepEqual(ask.choiceOf('Keep order 1 only', os), { keep: 1 });
  assert.deepEqual(ask.choiceOf('Keep order 2 only', os), { keep: 2 });
  assert.deepEqual(ask.choiceOf('I want both orders', os), { both: true });
  assert.deepEqual(ask.choiceOf('2', os), { keep: 2 });
  assert.deepEqual(ask.choiceOf('cancel the second one', os), { cancel: 2 });
  assert.deepEqual(ask.choiceOf('please cancel VPSB8', os), { cancel: 2 });
  assert.deepEqual(ask.choiceOf('cancel one order', os), { cancelRepeat: true });
  assert.deepEqual(ask.choiceOf('cancel the extra one', os), { cancelRepeat: true });
  assert.deepEqual(ask.choiceOf('keep order one', os), { keep: 1 });
  assert.deepEqual(ask.choiceOf('pehla wala rakho', os), { keep: 1 });
  assert.deepEqual(ask.choiceOf('ordered by mistake', os), { cancelRepeat: true });
  assert.deepEqual(ask.choiceOf('dono chahiye', os), { both: true });
  assert.equal(ask.choiceOf('cancel both', os), null);
  assert.equal(ask.choiceOf('yes', os), null);
  assert.equal(ask.choiceOf('when will it arrive?', os), null);
  assert.ok(ask.isOwnButton('keep order 2 only'));
  assert.ok(!ask.isOwnButton('Cancel'));
});

test('sendAsks: template send once per group, waits 15 min, skips opted out', async () => {
  const a = order('IC-A'); const b = order('IC-B', { created_at: '2026-12-03T07:00:00Z' });
  const store = memStore(); const sent = [];
  const deps = {
    db: fakeDb([a, b]), store, now: () => NOW,
    holds: async () => new Map([['IC-B', { of: 'IC-A' }]]),
    send: async (m) => { sent.push(m); return { ok: true }; },
    isOptedOut: async () => false,
  };
  const s1 = await ask.sendAsks(deps, { template: 'duplicate_order_check' });
  assert.equal(s1.sent.length, 1);
  assert.equal(sent[0].template, 'duplicate_order_check');
  assert.equal(sent[0].params.length, 3);
  assert.deepEqual(JSON.parse(store.m.get('9876543210')).orders, ['IC-A', 'IC-B']);
  const s2 = await ask.sendAsks(deps, { template: 'duplicate_order_check' });
  assert.equal(s2.sent.length, 0);
  assert.match(s2.skipped[0].reason, /already asked/);

  const fresh = order('IC-C', { created_at: '2026-12-03T07:55:00Z', customer_phone: '9111111111' });
  const fresh0 = order('IC-D', { customer_phone: '9111111111' });
  const s3 = await ask.sendAsks({ ...deps, db: fakeDb([fresh, fresh0]), store: memStore(), holds: async () => new Map([['IC-C', { of: 'IC-D' }]]) }, { template: 't' });
  assert.match(s3.skipped[0].reason, /15 min/);

  const s4 = await ask.sendAsks({ ...deps, store: memStore(), isOptedOut: async () => true }, { template: 't' });
  assert.match(s4.skipped[0].reason, /opted out/);
});

test('sendAsks without a template: only inside the 24 h window, as buttons', async () => {
  const a = order('IC-A'); const b = order('IC-B', { created_at: '2026-12-03T07:00:00Z' });
  const holds = async () => new Map([['IC-B', { of: 'IC-A' }]]);
  const buttons = [];
  const base = { holds, now: () => NOW, sendButtons: async (to, text, titles) => { buttons.push({ to, text, titles }); return { ok: true }; } };
  const out = await ask.sendAsks({ ...base, db: fakeDb([a, b], []), store: memStore() }, { template: '' });
  assert.match(out.skipped[0].reason, /no template/);
  const inbound = [{ customer_phone: '919876543210', role: 'user', created_at: '2026-12-03T05:00:00Z' }];
  const ok = await ask.sendAsks({ ...base, db: fakeDb([a, b], inbound), store: memStore() }, { template: '' });
  assert.equal(ok.sent[0].via, 'text');
  assert.deepEqual(buttons[0].titles, ['Keep order 1 only', 'Keep order 2 only', 'I want both orders']);
  assert.match(buttons[0].text, /Order 1: IC-A.*\nOrder 2: IC-B/);
});

test('a failed send forgets the claim so the next run retries', async () => {
  const a = order('IC-A'); const b = order('IC-B', { created_at: '2026-12-03T07:00:00Z' });
  const store = memStore();
  const out = await ask.sendAsks({
    db: fakeDb([a, b]), store, now: () => NOW,
    holds: async () => new Map([['IC-B', { of: 'IC-A' }]]),
    send: async () => ({ ok: false, status: 400 }),
  }, { template: 't' });
  assert.equal(out.failed.length, 1);
  assert.equal(store.m.size, 0);
});

function replyDeps(orders, over = {}) {
  const calls = { cancelled: [], allowed: [], queued: [] };
  const store = memStore();
  return {
    calls, store,
    deps: {
      db: fakeDb(orders), store,
      cancelCod: async (o, note) => { calls.cancelled.push([o.razorpay_order_id, note]); return true; },
      allow: async (id) => { calls.allowed.push(id); },
      xbBooked: async () => false,
      queue: async (r) => { calls.queued.push(r); },
      ...over,
    },
  };
}
const entry = (ids) => ({ phone: '9876543210', orders: ids, asked_at: new Date(NOW).toISOString(), state: 'asked' });

test('keep 1 cancels the COD repeat and closes the question', async () => {
  const { deps, calls, store } = replyDeps([order('IC-A'), order('IC-B', { created_at: '2026-12-03T07:00:00Z' })]);
  const out = await ask.handleReply(deps, 'Keep order 1 only', entry(['IC-A', 'IC-B']));
  assert.equal(out.handled, true);
  assert.deepEqual(calls.cancelled.map((c) => c[0]), ['IC-B']);
  assert.match(calls.cancelled[0][1], /kept IC-A/);
  assert.match(out.reply, /cancelled IC-B/);
  assert.match(out.reply, /IC-A stays/);
  assert.equal(calls.queued.length, 0);
  assert.equal(JSON.parse(store.m.get('9876543210')).state, 'closed');
});

test('a paid order is never cancelled here: it goes to the agent queue', async () => {
  const paid = order('IC-B', { status: 'paid', razorpay_payment_id: 'pay_X' });
  const { deps, calls } = replyDeps([order('IC-A'), paid]);
  const out = await ask.handleReply(deps, 'Keep order 1 only', entry(['IC-A', 'IC-B']));
  assert.deepEqual(calls.cancelled, []);
  assert.equal(calls.queued.length, 1);
  assert.match(calls.queued[0], /cancel IC-B \(paid online\)/);
  assert.match(out.reply, /paid online, so our team will cancel it and arrange your refund/);
  assert.match(out.reply, /next available agent/);
});

test('part-paid and Pay Later are also left to the team', async () => {
  const part = order('IC-B', { status: 'partial_cod_pending', razorpay_payment_id: 'pay_Y' });
  const { deps, calls } = replyDeps([order('IC-A'), part]);
  await ask.handleReply(deps, '1', entry(['IC-A', 'IC-B']));
  assert.deepEqual(calls.cancelled, []);
  assert.equal(calls.queued.length, 1);
});

test('a shipped order or one booked on the XpressBees panel is not cancelled', async () => {
  const shipped = order('IC-A', { status: 'shipped', tracking_id: 'AWB1' });
  const r1 = replyDeps([shipped, order('IC-B')]);
  const out = await ask.handleReply(r1.deps, 'Keep order 2 only', entry(['IC-A', 'IC-B']));
  assert.deepEqual(r1.calls.cancelled, []);
  assert.match(out.reply, /IC-A has already been handed to the courier/);
  assert.equal(r1.calls.queued.length, 1);

  const fed = order('IC-A', { xpressbees_feed_at: '2026-12-03T06:05:00Z' });
  const r2 = replyDeps([fed, order('IC-B')], { xbBooked: async () => true });
  await ask.handleReply(r2.deps, 'Keep order 2 only', entry(['IC-A', 'IC-B']));
  assert.deepEqual(r2.calls.cancelled, []);
  // Panel unreadable: treated as booked, never cancelled blind.
  const r3 = replyDeps([fed, order('IC-B')], { xbBooked: async () => { throw new Error('down'); } });
  await ask.handleReply(r3.deps, 'Keep order 2 only', entry(['IC-A', 'IC-B']));
  assert.deepEqual(r3.calls.cancelled, []);
  // Not booked: cancelled.
  const r4 = replyDeps([fed, order('IC-B')]);
  await ask.handleReply(r4.deps, 'Keep order 2 only', entry(['IC-A', 'IC-B']));
  assert.deepEqual(r4.calls.cancelled.map((c) => c[0]), ['IC-A']);
});

test('both releases every unshipped order of the group', async () => {
  const { deps, calls } = replyDeps([order('IC-A', { status: 'shipped', tracking_id: 'X' }), order('IC-B')]);
  const out = await ask.handleReply(deps, 'I want both orders', entry(['IC-A', 'IC-B']));
  assert.deepEqual(calls.allowed, ['IC-B']);
  assert.deepEqual(calls.cancelled, []);
  assert.match(out.reply, /send all 2 orders/);
});

test('"cancel the extra one" to two different addresses asks which, cancelling nothing', async () => {
  const b = order('IC-B', { customer_address: 'Flat 3, MG Road, Pune 411001' });
  const { deps, calls, store } = replyDeps([order('IC-A'), b]);
  const out = await ask.handleReply(deps, 'cancel the extra one', entry(['IC-A', 'IC-B']));
  assert.equal(out.handled, true);
  assert.deepEqual(calls.cancelled, []);
  assert.deepEqual(out.buttons, ['Keep order 1 only', 'Keep order 2 only', 'I want both orders']);
  assert.equal(store.m.size, 0); // still open
});

test('a failed cancel is handed to the team, not reported as done', async () => {
  const { deps, calls } = replyDeps([order('IC-A'), order('IC-B')], { cancelCod: async () => false });
  const out = await ask.handleReply(deps, 'Keep order 1 only', entry(['IC-A', 'IC-B']));
  assert.doesNotMatch(out.reply, /Done/);
  assert.equal(calls.queued.length, 1);
});

test('unrelated text is left to the AI, with the question in its context', async () => {
  const { deps } = replyDeps([order('IC-A'), order('IC-B')]);
  const out = await ask.handleReply(deps, 'what is the delivery time?', entry(['IC-A', 'IC-B']));
  assert.equal(out.handled, false);
  assert.match(ask.contextFor(entry(['IC-A', 'IC-B'])), /order 1 = IC-A, order 2 = IC-B/);
});

test('findOpen ignores answered and stale questions', async () => {
  const store = memStore();
  await store.setJSON('9876543210', entry(['IC-A', 'IC-B']));
  assert.ok(await ask.findOpen('+91 98765 43210', { store, now: () => NOW + 3600e3 }));
  assert.equal(await ask.findOpen('9876543210', { store, now: () => NOW + 80 * 3600e3 }), null);
  await store.setJSON('9876543210', { ...entry(['IC-A', 'IC-B']), state: 'closed' });
  assert.equal(await ask.findOpen('9876543210', { store, now: () => NOW }), null);
});

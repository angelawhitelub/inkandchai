'use strict';

// Owner, 2 Jan 2027: "cod orders shall be cancelled if customer says on whatsapp
// (provided order is not in transit)". Every order, number and chat here is made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('./cod-chat-cancel');
const J = require('../cod-chat-cancel-scheduled');
const { cancelUnpickedOrder } = require('../cancel-unpicked-order');
process.env.ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || 'test-secret-for-signing-0123456789';

const NOW = Date.parse('2027-01-10T06:00:00Z');        // 11:30 IST
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(NOW - ms).toISOString();
const PHONE = '9000000001';

const order = (code, more = {}) => ({
  id: `row-${code}`, razorpay_order_id: `IC-20270105-${code}`, status: 'shipped', created_at: ago(5 * DAY), amount_paise: 49900,
  customer_name: 'Asha Test', customer_phone: PHONE, tracking_id: `14300000${code}`, courier_name: 'Xpressbees', last_courier_status: 'pending pickup',
  shipment_payment_type: 'cod', razorpay_payment_id: null, cart_items: [{ title: `Book ${code}`, qty: 1, price: 499 }], ...more,
});
const msg = (role, message, before) => ({ role, message, created_at: ago(before), customer_phone: `91${PHONE}` });
const talk = (chat, heard) => A.talkOf(chat, heard);
const yes = (id, words) => ({ cancel: [{ order_id: id, words }], left: [] });

test('only unpaid COD that no courier has can be cancelled this way', () => {
  const ids = (o) => A.cancellable([o], NOW).map(A.idOf);
  assert.equal(ids(order('AAAAA')).length, 1);
  assert.equal(ids(order('AAAAA', { status: 'cod_pending', tracking_id: null, last_courier_status: null, created_at: ago(HOUR) })).length, 1, 'from the first hour');
  const not = {
    'picked up': { last_courier_status: 'in transit' }, 'moved by our record': { shipment_moved_at: ago(DAY) }, delivered: { status: 'delivered' }, cancelled: { status: 'cancelled' },
    'paid online': { shipment_payment_type: 'prepaid', razorpay_payment_id: 'pay_x' },
    '10% paid': { shipment_payment_type: 'partial_cod', advance_paid_paise: 4990, razorpay_payment_id: 'pay_x' },
    'pay later': { shipment_payment_type: null, cart_items: [{ title: 'B', _payment: { mode: 'pay_later' } }] },
    replacement: { razorpay_order_id: 'IC-R-20270105-AAAAA' }, 'asked already': { cancellation_requested_at: ago(HOUR) },
  };
  for (const [what, more] of Object.entries(not)) assert.equal(ids(order('AAAAA', more)).length, 0, what);
});

test('a clear request is accepted with the words the customer wrote', () => {
  const o = order('AAAAA');
  const t = talk([msg('user', 'When will it come?', 2 * DAY), msg('bot', 'It is waiting for pickup.', 2 * DAY - 1), msg('user', 'Kindly cancel the order.', DAY)]);
  const r = A.accept(yes(A.idOf(o), 'kindly cancel the order'), { talk: t, can: [o] });
  assert.deepEqual(r.left, {});
  assert.deepEqual(r.cancel, [{ order_id: A.idOf(o), words: 'Kindly cancel the order.', at: NOW - DAY, via: 'WhatsApp' }]);
});

test('the record quotes the message that asks, not the "please" or the order number after it', () => {
  const o = order('AAAAA');
  const quote = (chat, words) => A.accept(yes(A.idOf(o), words), { talk: talk(chat), can: [o] }).cancel[0].words;
  assert.equal(quote([msg('user', 'Cancel', 2 * HOUR), msg('user', 'Please', HOUR)], 'Please'), 'Cancel');
  assert.equal(quote([msg('user', 'cancel my order', 2 * HOUR), msg('bot', 'Which one?', HOUR + 1), msg('user', '20270105', HOUR)], '20270105'), 'cancel my order');
  const long = `Order ID: ${A.idOf(o)} Amount: ₹499 (COD) Delivery address: ${'some street and house number, '.repeat(8)} I want to cancel this order.`;
  assert.match(quote([msg('user', long, HOUR)], long), /^….*I want to cancel this order\.$/);
});

test('the AI cannot cancel on its own: invented words, another order, no cancel word', () => {
  const o = order('AAAAA');
  const t = talk([msg('user', 'I want my money back', DAY), msg('user', 'hello', HOUR)]);
  for (const reply of [yes(A.idOf(o), 'please cancel my order'), yes('IC-20270105-ZZZZZ', 'hello'), yes(A.idOf(o), 'I want my money back'), null, {}, { cancel: 'all' }]) {
    const r = A.accept(reply, { talk: t, can: [o] });
    assert.equal(r.cancel.length, 0, JSON.stringify(reply));
    assert.ok(r.left[A.idOf(o)]);
  }
});

test('an order listed as both is left, and so is one they asked for again afterwards', () => {
  const o = order('AAAAA');
  const t = talk([msg('user', 'cancel my order', 2 * DAY), msg('user', "I don't want to cancel, please send it", DAY)]);
  assert.match(A.accept(yes(A.idOf(o), 'cancel my order'), { talk: t, can: [o] }).left[A.idOf(o)], /want the books/);
  const both = { cancel: [{ order_id: A.idOf(o), words: 'cancel my order' }], left: [{ order_id: A.idOf(o), why: 'changed their mind' }] };
  assert.deepEqual(A.accept(both, { talk: t, can: [o] }), { cancel: [], left: { [A.idOf(o)]: 'changed their mind' } });
});

test('a request older than the order is not about it', () => {
  const o = order('AAAAA', { created_at: ago(DAY) });
  const t = talk([msg('user', 'cancel my order', 2 * DAY)]);
  assert.equal(A.accept(yes(A.idOf(o), 'cancel my order'), { talk: t, can: [o] }).cancel.length, 0);
});

test('asked to confirm with YES and silent: a day later, not at once', () => {
  const o = order('AAAAA');
  const chat = [msg('user', 'cancel my order', 3 * HOUR), msg('bot', `You can cancel ${A.idOf(o)} here. Reply YES to confirm.`, 3 * HOUR - 1000)];
  const wait = A.accept(yes(A.idOf(o), 'cancel my order'), { talk: talk(chat), can: [o] }).cancel[0].wait_until;
  assert.equal(wait, NOW - 3 * HOUR + 1000 + DAY);
  const answered = A.accept(yes(A.idOf(o), 'cancel my order'), { talk: talk([...chat, msg('user', 'YES', 2 * HOUR)]), can: [o] });
  assert.equal(answered.cancel[0].wait_until, undefined);
});

test('messages to the shop\'s own number count, and say so', () => {
  const o = order('AAAAA');
  const t = talk([], [{ phone: PHONE, at: NOW - DAY, text: 'order cancel krdo' }]);
  assert.equal(A.accept(yes(A.idOf(o), 'order cancel krdo'), { talk: t, can: [o] }).cancel[0].via, 'Team WhatsApp');
  assert.match(A.question({ orders: [o], can: [o], talk: t, now: NOW }), /CUSTOMER \(other number\): order cancel krdo/);
});

test('cancel words in several languages, and words that are none', () => {
  for (const w of ['cancel', 'Cancle it', 'canceled', 'cancal', 'kansal karo', 'कैंसिल कर दो', 'रद्द करें', 'nahi chahiye', "I don't want it", 'mat bhejo']) assert.ok(A.CANCEL_WORD.test(w), w);
  for (const w of ['where is my order', 'kab aayega', 'send it', 'thank you', 'refund']) assert.ok(!A.CANCEL_WORD.test(w), w);
});

test('the AI sees every order with its state and both sides of the chat', () => {
  const a = order('AAAAA');
  const b = order('BBBBB', { created_at: ago(2 * DAY), last_courier_status: 'in transit', shipment_moved_at: ago(HOUR) });
  const c = order('CCCCC', { created_at: ago(DAY), shipment_payment_type: 'prepaid', razorpay_payment_id: 'pay_x' });
  const q = A.question({ orders: [c, b, a], can: [a], talk: talk([msg('user', 'cancel the first one', HOUR), msg('admin', 'Which one?', HOUR - 1)]), now: NOW });
  assert.match(q, /1\. IC-20270105-AAAAA \[CAN BE CANCELLED\] \| placed .* \| ₹499 \| Cash on Delivery \| waiting, not picked up/);
  assert.match(q, /2\. IC-20270105-BBBBB \| .* \| on the way to the customer/);
  assert.match(q, /3\. IC-20270105-CCCCC \| .* \| paid online \| waiting/);
  assert.match(q, /CUSTOMER: cancel the first one\n\[.*\] SHOP TEAM: Which one\?$/);
});

// ── the hourly run ──────────────────────────────────────────────────────────

const memory = (init = {}) => { const m = JSON.parse(JSON.stringify(init)); return { m, get: async (k) => (m[k] ? JSON.parse(JSON.stringify(m[k])) : null), setJSON: async (k, v) => { m[k] = JSON.parse(JSON.stringify(v)); } }; };
function fakeDb(tables) {
  return { from: (name) => {
    let rows = tables[name] || [];
    const q = {
      select: () => q, order: () => q, limit: () => q, gte: () => q,
      or: (s) => { rows = rows.filter((r) => s.split(',').some((p) => p === `customer_phone.eq.${r.customer_phone}`)); return q; },
      in: (k, v) => { rows = rows.filter((r) => v.includes(r[k])); return q; },
      then: (ok) => ok({ data: JSON.parse(JSON.stringify(rows)), error: null }),
    };
    return q;
  } };
}
const asked = (o, more = {}) => ({ [o.razorpay_order_id]: { cancel: true, cancel_at: NOW - DAY, ...more } });

function setup({ orders, chat = [], heard = [], marks, saved, reply, outcome }) {
  const kv = memory({ marks: { orders: marks || Object.assign({}, ...orders.map((o) => asked(o))), heard: {} }, heard: { list: heard }, ...(saved ? { 'cod-cancel': saved } : {}) });
  const log = { asked: 0, cancelled: [], slept: 0 };
  const deps = {
    kv, db: fakeDb({ orders, bot_messages: chat }), listNotPicked: async () => ({ orders }),
    askAI: async (input) => { log.asked += 1; return reply(input); },
    cancelUnpickedOrder: async (db, o, d) => { log.cancelled.push([o.razorpay_order_id, d]); return outcome ? outcome(o, d) : { status: 200, body: { success: true, outcome: 'cancelled' } }; },
    sleep: async () => { log.slept += 1; },
  };
  return { kv, log, go: (mode = 'cron', now = NOW) => J._test.run({ mode, now }, deps) };
}
const all = (input) => ({ cancel: input.can.map((o) => ({ order_id: A.idOf(o), words: 'cancel my order' })), left: [] });

test('a run cancels what was asked, once, and remembers it', async () => {
  const o = order('AAAAA');
  const s = setup({ orders: [o], chat: [msg('user', 'cancel my order', DAY)], reply: all });
  const r = await s.go();
  assert.deepEqual(r.results, [{ order_id: o.razorpay_order_id, outcome: 'cancelled' }]);
  const [, d] = s.log.cancelled[0];
  assert.deepEqual([d.codNow, d.untilShipped, d.stockNotice, d.anyPayment, d.reason], [true, false, false, undefined, 'cancel my order']);
  const done = s.kv.m['cod-cancel'].done[o.razorpay_order_id];
  assert.deepEqual([done.outcome, done.amount_rs, done.books, done.via], ['cancelled', 499, 'Book AAAAA', 'WhatsApp']);
});

test('looking changes nothing; checking keeps the reading for the next run', async () => {
  const o = order('AAAAA');
  const s = setup({ orders: [o], chat: [msg('user', 'cancel my order', DAY)], reply: all });
  const look = await s.go('look');
  assert.deepEqual(look.would_cancel.map((x) => [x.order_id, x.words]), [[o.razorpay_order_id, 'cancel my order']]);
  assert.deepEqual([s.log.cancelled.length, s.kv.m['cod-cancel']], [0, undefined]);
  await s.go('check');
  assert.deepEqual([s.log.cancelled.length, s.log.asked], [0, 2]);
  const r = await s.go('cron');
  assert.deepEqual([r.results.length, r.read_now, s.log.asked], [1, 0, 2], 'the same chat is not read again');
});

test('a new message means the chat is read again', async () => {
  const o = order('AAAAA');
  const chat = [msg('user', 'cancel my order', DAY)];
  const s = setup({ orders: [o], chat, reply: (i) => (i.talk.length > 1 ? { cancel: [], left: [{ order_id: A.idOf(o), why: 'wants the books after all' }] } : all(i)) });
  await s.go('check');
  chat.push(msg('user', 'leave it, when will it come?', HOUR));
  const r = await s.go('cron');
  assert.deepEqual([r.results, r.left], [[], { [o.razorpay_order_id]: 'wants the books after all' }]);
});

test('not read at all: paid orders, requests made by email, a chat without a cancel word', async () => {
  const paid = order('AAAAA', { shipment_payment_type: 'prepaid', razorpay_payment_id: 'pay_x' });
  const s1 = setup({ orders: [paid], chat: [msg('user', 'cancel my order', DAY)], reply: all });
  const s2 = setup({ orders: [order('BBBBB')], chat: [msg('user', 'where is it', DAY)], reply: all });
  for (const s of [s1, s2]) { const r = await s.go(); assert.deepEqual([r.results, s.log.asked, s.log.cancelled.length], [[], 0, 0]); }
});

test('still talking to the bot, or asked to confirm: not yet', async () => {
  const o = order('AAAAA');
  const now = setup({ orders: [o], chat: [msg('user', 'cancel my order', 5 * 60e3)], reply: all });
  const wait = setup({ orders: [o], chat: [msg('user', 'cancel my order', 2 * HOUR), msg('bot', 'Reply YES to cancel it.', 2 * HOUR - 1000)], reply: all });
  for (const s of [now, wait]) { const r = await s.go(); assert.deepEqual([r.results.length, r.waiting.length], [0, 1]); }
  const later = await wait.go('cron', NOW + DAY);
  assert.equal(later.results.length, 1);
});

test('the courier has it: not cancelled; courier silent: left for the owner with the reason', async () => {
  const o = order('AAAAA');
  const chat = [msg('user', 'cancel my order', DAY)];
  const moved = setup({ orders: [o], chat, reply: all, outcome: () => ({ status: 422, body: { reason: 'moved', error: 'on its way' } }) });
  assert.equal((await moved.go()).results[0].outcome, 'moved');
  const hand = setup({ orders: [o], chat, reply: all, outcome: (x, d) => d.alertOwner(x, 'needs_manual: no courier answered\nCustomer\'s reason: …').then(() => ({ status: 202, body: { success: true, outcome: 'requested' } })) });
  assert.deepEqual((await hand.go()).results[0], { order_id: o.razorpay_order_id, outcome: 'requested', note: 'needs_manual: no courier answered' });
  const busy = setup({ orders: [o], chat, reply: all, outcome: () => ({ status: 422, body: { reason: 'booked', error: 'just been booked' } }) });
  assert.equal((await busy.go()).results[0].outcome, 'not_done');
  assert.deepEqual(busy.kv.m['cod-cancel'].done, {}, 'tried again next hour');
});

test('an AI that fails cancels nothing, and does not stop the others', async () => {
  const a = order('AAAAA');
  const b = order('BBBBB', { customer_phone: '9000000002' });
  const s = setup({ orders: [a, b], chat: [msg('user', 'cancel my order', DAY), { ...msg('user', 'cancel my order', DAY), customer_phone: '919000000002' }], reply: (i) => { if (A.idOf(i.can[0]).endsWith('AAAAA')) throw new Error('the AI answered 500'); return all(i); } });
  const r = await s.go();
  assert.deepEqual([r.errors, r.results.map((x) => x.order_id)], [['the AI answered 500'], [b.razorpay_order_id]]);
});

test('nothing is cancelled at night, and visitors are refused', async () => {
  const s = setup({ orders: [order('AAAAA')], chat: [msg('user', 'cancel my order', DAY)], reply: all });
  for (const utc of ['2027-01-10T15:40:00Z', '2027-01-10T20:00:00Z', '2027-01-10T03:20:00Z']) assert.match((await s.go('run', Date.parse(utc))).error, /at night/, utc);
  assert.equal(s.log.cancelled.length, 0);
  process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-only-secret';
  assert.equal((await J.handler({ httpMethod: 'GET', headers: {}, path: '/x' })).statusCode, 401);
  const read = (f) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', '..', f), 'utf8');
  assert.ok(read('jobs.toml').includes('[functions."cod-chat-cancel-scheduled"]\n  schedule = "20 4-15 * * *"'));
  assert.ok(read('wrangler.toml').includes('"20 4-15 * * *"') && read('worker/scheduled-jobs.mjs').includes("'cod-chat-cancel-scheduled'"));
});

test('the question to the AI: private, strict, and an answer that is missing or cut off is an error', async () => {
  const o = order('AAAAA');
  const input = { orders: [o], can: [o], talk: talk([msg('user', 'cancel my order', DAY)]), now: NOW };
  let sent;
  const answer = (content, ok = true) => async (url, init) => { sent = JSON.parse(init.body); return { ok, status: ok ? 200 : 500, json: async () => ({ choices: [{ message: { content } }] }) }; };
  const good = JSON.stringify(yes(A.idOf(o), 'cancel my order'));
  assert.deepEqual(await A.askAI(input, { apiKey: 'k', fetchImpl: answer(good) }), yes(A.idOf(o), 'cancel my order'));
  assert.deepEqual([sent.model, sent.store, sent.response_format.json_schema.strict, sent.reasoning_effort], [A.MODEL, false, true, 'medium']);
  assert.ok(!JSON.stringify(sent).includes(PHONE) && !JSON.stringify(sent).includes('Asha'), 'no name or phone number leaves the shop');
  await assert.rejects(A.askAI(input, { apiKey: 'k', fetchImpl: answer('') }), /no answer/);
  await assert.rejects(A.askAI(input, { apiKey: 'k', fetchImpl: answer(good.slice(0, 40)) }));
  await assert.rejects(A.askAI(input, { apiKey: 'k', fetchImpl: answer(good, false) }), /500/);
  await assert.rejects(A.askAI(input, { apiKey: '' }), /not connected/);
});

test('at most PER_RUN orders a run, oldest request first, with a pause between them', async () => {
  const n = J._test.PER_RUN + 3;
  const orders = Array.from({ length: n }, (_, i) => order(`A${String(i).padStart(4, '0')}`, { customer_phone: `90000001${String(i).padStart(2, '0')}` }));
  const chat = orders.map((o, i) => ({ ...msg('user', 'cancel my order', DAY + i * HOUR), customer_phone: `91${o.customer_phone}` }));
  const s = setup({ orders, chat, reply: all });
  const r = await s.go();
  assert.deepEqual([r.results.length, r.more, s.log.slept], [J._test.PER_RUN, 3, J._test.PER_RUN - 1]);
  assert.equal(r.results[0].order_id, orders[n - 1].razorpay_order_id);
});

// ── the cancel itself ───────────────────────────────────────────────────────

function oneOrderDb(row) {
  const updates = [];
  const q = { update: (p) => { updates.push(p); return q; }, eq: () => q, is: () => q, select: () => q, then: (ok) => ok({ data: [{ id: row.id }], error: null }) };
  return { updates, from: () => q };
}

test('the cancel: no 7-day wait, the owner sees how and why, nothing to refund', async () => {
  const o = order('AAAAA', { created_at: new Date(Date.now() - DAY).toISOString() });
  const db = oneOrderDb(o);
  let opts;
  const r = await cancelUnpickedOrder(db, o, { codNow: true, untilShipped: false, stockNotice: false, reason: 'cancel my order', handleOne: async (e, d, x, p) => { opts = p; return { outcome: 'cancelled' }; } });
  assert.deepEqual([r.status, r.body.outcome], [200, 'cancelled']);
  assert.match(r.body.message, /nothing to refund/);
  assert.match(db.updates[0].cancellation_request_note, /^Customer cancel: not picked up yet \(Cash on Delivery.* Reason: cancel my order$/);
  assert.deepEqual([opts.cancelReason, opts.cancelNote, opts.byCustomer, opts.confirmManual], ['customer_request', 'cancel my order', true, false]);
  const without = await cancelUnpickedOrder(db, o, { untilShipped: false, stockNotice: false, handleOne: async () => assert.fail('must not run') });
  assert.equal(without.status, 422);
});

test('no tracking number yet: the XpressBees panel is asked before the order is cancelled', async () => {
  const day = new Date(Date.now() - DAY).toISOString();
  const o = order('AAAAA', { status: 'cod_pending', tracking_id: null, last_courier_status: null, created_at: day, xpressbees_feed_at: day });
  const go = (state) => { let seen; return cancelUnpickedOrder(oneOrderDb(o), o, { codNow: true, untilShipped: false, stockNotice: false,
    xbPanelIndex: async () => new Map(state ? [[o.razorpay_order_id, { state }]] : []), handleOne: async (e, d, x) => { seen = x; return { outcome: 'cancelled' }; } }).then((r) => ({ r, seen })); };
  const booked = await go('booked');
  assert.deepEqual([booked.r.status, booked.r.body.reason, booked.seen], [422, 'booked', undefined]);
  const free = await go('');
  assert.deepEqual([free.r.status, free.seen.xpressbees_feed_at], [200, null]);
});

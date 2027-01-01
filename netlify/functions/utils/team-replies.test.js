'use strict';

// Owner, 2 Jan 2027: "web whatsapp shall also reply to customers if they say the
// order is not being picked". Every order, number and message here is made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./team-replies');
const S = require('../pickup-complaints-scheduled')._test;

const NOW = Date.parse('2027-01-10T10:00:00Z');
const DAY = 86400e3;
const id = (code) => `IC-20270103-${code}`;
const raw = (code, phone = '9000000001', more = {}) => ({ id: `row-${code}`, razorpay_order_id: id(code), created_at: '2027-01-03T06:00:00Z', customer_phone: phone, courier_name: 'Xpressbees', tracking_id: `AWB${code}1234567`, ...more });
const row = (o, more = {}) => ({ order_id: o.razorpay_order_id, bucket: o.tracking_id ? 'awaiting_pickup' : 'not_booked', tracking_id: o.tracking_id, confirmed: true, checked_at: new Date(NOW - 3600e3).toISOString(), ...more });
const said = (text, phone = '9000000001', before = 3600e3) => ({ phone, at: NOW - before, text });
const live = (state) => async (list) => new Map(list.map((o) => [o.id, { state }]));
const go = (input, state = 'waiting') => T.due({ marks: {}, now: NOW, ...input, rows: input.rows || input.orders.map((o) => row(o)) }, { checkPickups: live(state), gentle: () => ({}) });

test('the owner\'s answer, in one message for all orders of that customer', async () => {
  const orders = [raw('AAAAA'), raw('BBBBB')];
  const r = await go({ orders, heard: [said('my order is not picked up yet')] });
  assert.deepEqual(r.map((x) => [x.phone, x.orders]), [['9000000001', [id('AAAAA'), id('BBBBB')]]]);
  assert.match(r[0].text, /^Hello, we are sorry that your orders IC-20270103-AAAAA and IC-20270103-BBBBB have not been picked up yet\. Their shipping labels are being sent to our packing team, and the courier will pick them up today or tomorrow\. - Ink and Chai$/);
  assert.equal((await go({ orders: [orders[0]], heard: [said('not picked up yet')], rows: [row(orders[0], { items: [{ title: 'A', qty: 10 }] })] })).length, 1, 'ten books are still fine');
  assert.match(T.replyText([id('AAAAA')]), /your order IC-20270103-AAAAA has not been picked up yet\. Its shipping label is being sent .* pick it up today or tomorrow/);
});

test('never said where it would not be true', async () => {
  const o = raw('AAAAA');
  const heard = [said('not picked up yet')];
  const none = {
    'asked to cancel': { orders: [o], heard, marks: { [id('AAAAA')]: { cancel: true } } },
    'no courier yet': { orders: [raw('AAAAA', '9000000001', { tracking_id: null })], heard },
    'booking cancelled': { orders: [o], heard, rows: [row(o, { courier_cancelled: true })] },
    'older than 20 days': { orders: [raw('AAAAA', '9000000001', { created_at: '2026-12-10T06:00:00Z' })], heard },
    'told before': { orders: [o], heard, replied: { [id('AAAAA')]: { at: NOW - DAY, known: 1 } } },
    'wrote more than a week ago': { orders: [o], heard: [said('not picked up yet', '9000000001', 8 * DAY)] },
    'a big order': { orders: [o], heard, rows: [row(o, { items: [{ title: 'A', qty: 9 }, { title: 'B', qty: 2 }] })] },
    'a book is missing': { orders: [o], heard, raw: [...heard, said('ok, and which book is not available?')] },
    'wrong address': { orders: [o], heard: [said('not picked up yet, and the pincode is wrong')] },
    'no complaint': { orders: [o], heard: [said('thank you'), said('do you have Ikigai?')] },
    'another phone number': { orders: [o], heard: [said(`${id('AAAAA')} not picked up yet`, '9000000009')] },
  };
  for (const [why, input] of Object.entries(none)) assert.deepEqual(await go(input), [], why);
});

test('the courier is asked first', async () => {
  const input = { orders: [raw('AAAAA')], heard: [said('not picked up yet')] };
  assert.equal((await go(input, 'moved')).length, 0);
  assert.equal((await go(input, 'cancelled')).length, 0);
  assert.equal((await go(input, 'unknown')).length, 1, 'no answer now, but its last scan today says not picked up');
  assert.equal((await go({ ...input, rows: [row(input.orders[0], { confirmed: false })] }, 'unknown')).length, 0);
});

test('at most MAX customers a day, the longest wait first', async () => {
  const orders = Array.from({ length: T.MAX + 2 }, (_, i) => raw(`A${String(i).padStart(4, '0')}`, `90000002${String(i).padStart(2, '0')}`, { created_at: new Date(Date.parse('2027-01-05T06:00:00Z') - i * 3600e3).toISOString() }));
  const r = await go({ orders, heard: orders.map((o) => said('not picked up yet', o.customer_phone)) });
  assert.deepEqual([r.length, r[0].orders[0]], [T.MAX, orders[T.MAX + 1].razorpay_order_id]);
});

test('who was told is remembered, and who writes again is shown', async () => {
  const orders = [raw('AAAAA')];
  const first = [said('not picked up yet', '9000000001', DAY)];
  const replied = T.remember({ old: { at: NOW - 70 * DAY } }, [{ phone: '+91 90000 00001', orders: [id('AAAAA'), 'nonsense'] }, { phone: 'x', orders: [id('BBBBB')] }], first, NOW);
  assert.deepEqual(replied, { [id('AAAAA')]: { at: NOW, known: 1 } });
  assert.deepEqual(T.wroteAgain({ replied, heard: first, orders }), []);
  assert.deepEqual(T.wroteAgain({ replied, heard: [...first, said('ok thank you')], orders }), []);
  assert.deepEqual(T.wroteAgain({ replied, heard: [...first, said('still not picked up!')], orders }), [id('AAAAA')]);
});

test('the daily job hands in the messages, gets the list, and reports who was told', async () => {
  const m = {};
  const kv = { get: async (k) => (m[k] ? JSON.parse(JSON.stringify(m[k])) : null), setJSON: async (k, v) => { m[k] = JSON.parse(JSON.stringify(v)); } };
  const db = { from: () => { const b = new Proxy({}, { get: (_, k) => (k === 'then' ? (ok) => ok({ data: [] }) : () => b) }); return b; } };
  const orders = [raw('AAAAA'), raw('BBBBB', '9000000002')];
  const deps = { kv, db, now: NOW, listNotPicked: async () => ({ orders, rows: orders.map((o) => row(o)) }), checkPickups: live('waiting'), gentle: () => ({}), mail: { connect: async () => ({ token: 't', support: 's' }), gmail: async () => ({}), hasOrder: async () => false } };
  const heard = [{ phone: '9000000001', at: new Date(NOW - 3600e3).toISOString(), text: 'pickup not done yet' }, { phone: '9000000002', at: new Date(NOW - 3600e3).toISOString(), text: 'not picked up, cancel my order' }];
  const r = await S.run({ heard, replies: true }, deps);
  assert.deepEqual(r.replies.map((x) => x.orders), [[id('AAAAA')]], 'nothing to the one who asked to cancel');
  assert.deepEqual(await S.told(r.replies, deps), { saved: 1, told_in_all: 1 });
  assert.deepEqual((await S.run({ heard, replies: true }, deps)).replies, []);
  assert.equal((await S.run({ heard }, deps)).replies, undefined);
});

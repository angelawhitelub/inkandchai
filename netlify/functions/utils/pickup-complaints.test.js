'use strict';

// Owner, 1 Jan 2027: "auto prioritise order if customer complaints regarding non pickup".
// Every message, order and number here is made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('./pickup-complaints');

const kind = (t) => P.readMessage(t).kind;
const cancel = (t) => P.readMessage(t).cancel;
const DAY = 86400e3;
const T0 = Date.parse('2026-12-20T06:00:00Z');
const order = (code, more = {}) => ({ razorpay_order_id: `IC-20261220-${code}`, created_at: new Date(T0).toISOString(), customer_phone: '9000000001', customer_email: 'asha@example.test', tracking_id: '', ...more });
const wa = (day, text, more = {}) => ({ via: 'WhatsApp', who: 'c:919000000001', phone: '919000000001', at: T0 + day * DAY, text, ...more });

test('a pickup complaint, in the words customers use', () => {
  for (const t of ['My order is not picked up yet', 'Why isn’t it being picked up?', 'courier hasn\'t picked the parcel', 'Pickup not done since 4 days', 'pick up pending dikha raha hai',
    'still pending on pickup', 'These are waiting for pickup', 'No pick up after 5 days?', 'When will it be picked up', 'pickup kab hoga', 'pickup nahi hua abhi tak', 'Did XpressBees pick up my order?',
    'please tell them to pick my parcel', 'when will you ship this', 'has my order been shipped yet?', 'Is my order dispatch ?', 'order abhi tak dispatch nahi hua', 'dispatch kab hoga', 'Order not moving',
    'I was told it will be shipped on Monday', 'पिकअप नहीं हुआ', 'If a pick up takes so long, how long is a return?', 'When will the replacement be shipped?']) assert.equal(kind(t), 'pickup', t);
});

test('late or not received', () => {
  for (const t of ['Where is my order', 'Wher is my book? where is my book', 'Where is it?', 'it is 6 days now, where is it', 'I have not received my books yet', 'did not recieved the parcel', 'abhi tak nahi aaya', 'mera order kaha hai', 'Mera order kb tk aayega',
    'मेरा ऑर्डर कब आएगा', 'it is very delayed', 'whats the status??', 'Which date you deliver', 'Book deliver ni hui abhi tak', 'Please let me know books arrival', 'Kbtk book milegi', 'aur kitne din lagenge', 'It has been more than 10 days', "it's 9 days now", 'You told me 3-5 days', 'I ordered on 20/12/2026', 'When will.i receive my order', 'please give me update',
    'delivery already past the promised date', 'Please deliver it fast', 'I need it ASAP', 'missing book not received yet', 'kafi din ho gaye', 'What happened?', 'What happened to my order', 'mere order ka kya hua']) assert.equal(kind(t), 'late', t);
});

test('what is no complaint about a parcel that has not left', () => {
  for (const t of ['', 'Hi', 'ok', 'Thanks!', '[📷 Photo]', '[❤️ Reaction]', 'Future delivery', 'Nobody came', 'I want this order', 'Do you have this book in Hindi?', 'Where is it printed?', 'What happened to my refund?', 'What happened in the last chapter?', 'Which book should I pick?', 'Can I pick it up from your shop?',
    'Can someone come to pick this book for return?', 'I want to return the book', 'The book came damaged, not happy', 'My pick up is done', 'It is out for delivery but not delivered', 'OTP was not received', 'us number par call nahi aayega, sim band hai', 'I have not received my refund', 'please extend the delivery time',
    'Please refund as soon as possible', 'When will I get the refund', 'Hi Asha, your Ink & Chai order is confirmed! Order ID: IC-20261220-AAAAA. Not shipped yet.', '📦 Asha, your order just shipped! When will it arrive?']) assert.equal(kind(t), '', t);
});

test('asks to cancel, says to keep it, or neither', () => {
  for (const t of ['Please cancel the order', 'kindly cancel it', 'I want my money back', 'refund karo', 'how to cancel the order', 'Better cancel it', 'I dont want it now', 'please get it cancelled', 'ऑर्डर कैंसिल करो',
    'I want my order cancelled', 'I want my order to be cancelled please', 'If not yet dispatched please cancel my order', '4 din me nahi mili to cancel kar dijiye', 'Is it possible to cancel the order?', 'cancel nahi ho raha hai', 'order cancel kar do na',
    'why is there no cancellation option']) assert.equal(cancel(t), true, t);
  for (const t of ["I don't want to cancel", 'No cancellation please', "I don't want a refund, I want the books", 'deliver it asap or refund my money', 'i want my order', 'Please do not cancel my order',
    'Dispatch my order immediately and tell me within 24 hours, or process a full refund', 'Either cancel it or deliver it', 'mujhe cancel ni karna', 'cancel mat karo', 'I want shipment, not refund',
    'Can you cancel this courier and send it from another courier service?', 'pls deliver it earliest dont delay', 'Please deliver as soon as possible', 'It is not picked up. Can you help me with the delivery of this order']) assert.equal(cancel(t), false, t);
  for (const t of ['Where is my order', 'Just want to know if all orders are cancelled or only one', 'By mistake my order is cancelled, can you order it again', 'What is your refund policy?', 'Kya hamara order cancel ho gaya hai?', 'book cancel kyu hua hai', 'Should I cancel the order?', 'Did you cancel my order?', 'please do not deliver on Sunday', 'You did not deliver it', 'If I return it, will the refund be full?']) assert.equal(cancel(t), null, t);
  // Both at once: still a complaint, and someone must decide first.
  assert.deepEqual(P.readMessage('Order is not picked up since 6 days, kindly cancel and refund'), { kind: 'pickup', cancel: true });
});

test('order numbers are read however they are typed', () => {
  assert.deepEqual(P.orderRefs('IC20261220-ABCDE, ic-cw-20261221-fgh12 and IC 20261222 - XY9ZZ'), ['20261220-ABCDE', '20261221-FGH12', '20261222-XY9ZZ']);
  assert.deepEqual(P.orderRefs('ordered on 20261220, call 9000000001'), []);
  assert.equal(P.refOf('IC-W-20261220-ABCDE-S2'), '20261220-ABCDE');
});

test('an email reply is read without the letters quoted below it', () => {
  assert.equal(P.ownWords('Still not picked up.\r\n\r\nOn Tue, 29 Dec 2026 at 5:12 pm, Ink & Chai <support@inkandchai.in>\r\nwrote:\r\n> Your order is on its way'), 'Still not picked up.');
  assert.equal(P.ownWords('Where is it?\nSent from my iPhone\n\n-----Original Message-----\nFrom: x'), 'Where is it?');
  assert.equal(P.ownWords('Any update\nFrom: Ink & Chai <a@b.test>\nSent: Monday\nTo: me'), 'Any update');
  const html = Buffer.from('<div>Not <b>picked</b> up&nbsp;yet</div><blockquote>Your order just shipped</blockquote>').toString('base64url');
  assert.match(P.mailText({ mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/html', body: { data: html } }] }), /^\s*Not\s+picked\s+up yet\s*$/);
});

test('which order a message is about', () => {
  const A = order('AAAAA'); const B = order('BBBBB', { tracking_id: '143449612000001' });
  const C = order('CCCCC', { customer_phone: '9000000002', customer_email: 'ravi@example.test' });
  const about = (said) => Object.keys(P.eventsFrom(said, [A, B, C])).map((id) => id.slice(-5)).sort();
  assert.deepEqual(about([wa(5, 'not picked up yet')]), ['AAAAA', 'BBBBB'], 'every waiting order of the phone');
  assert.deepEqual(about([wa(5, 'not picked up yet: IC20261220-AAAAA')]), ['AAAAA'], 'the one it names');
  assert.deepEqual(about([wa(5, 'IC-20261220-BBBBB'), wa(5.01, 'pickup pending since long')]), ['BBBBB'], 'named in another message');
  assert.deepEqual(about([wa(5, '143449612000001'), wa(5.01, 'when will it be picked up')]), ['BBBBB'], 'by tracking number');
  assert.deepEqual(about([wa(5, 'aaaaa'), wa(5.01, 'not picked up yet')]), ['AAAAA'], 'by its short code');
  assert.deepEqual(about([wa(5, 'ic-20261220-4AAAA not received')]), ['AAAAA'], 'one letter wrong');
  assert.deepEqual(about([wa(5, 'IC-20261101-ZZZZZ not received yet')]), [], 'an order that is not waiting');
  assert.deepEqual(about([{ via: 'Email', who: 'm:1', email: 'Ravi@example.test', at: T0 + 5 * DAY, text: 'not received' }]), ['CCCCC'], 'by email address');
  assert.deepEqual(about([{ via: 'Email', who: 'm:2', email: 'other@example.test', refs: ['20261220-CCCCC'], at: T0 + 5 * DAY, text: 'not received' }]), ['CCCCC'], 'by the subject of the email');
  assert.deepEqual(about([{ via: 'Instagram', who: 'c:ig:1', at: T0 + 5 * DAY, text: 'not picked up yet' }]), [], 'Instagram has no phone number');
  assert.deepEqual(about([{ via: 'Ticket', who: 't:1', order_id: C.razorpay_order_id, formal: true, ticket: 'TKT-TEST01', at: T0 + 2 * DAY, text: 'Hello' }]), ['CCCCC'], 'a delivery ticket, whatever its words');
});

test('how old the order must be', () => {
  const counts = (day, text) => !!P.foldAll({}, P.eventsFrom([wa(day, text)], [order('AAAAA')]), [order('AAAAA')])['IC-20261220-AAAAA'];
  assert.equal(counts(0.5, 'when will you ship it'), false);
  assert.equal(counts(1.5, 'when will you ship it'), true);
  assert.equal(counts(2, 'where is my order'), false, 'two days is not late');
  assert.equal(counts(3.5, 'where is my order'), true);
  assert.equal(counts(-2, 'where is my order'), false, 'written before this order was placed');
});

test('reading the same messages again changes nothing; new ones add up', () => {
  const list = [order('AAAAA')];
  const id = list[0].razorpay_order_id;
  const first = [wa(4, 'pickup not done'), wa(4.1, 'please cancel the order')];
  const one = P.foldAll({}, P.eventsFrom(first, list), list, T0 + 5 * DAY);
  assert.deepEqual([one[id].kind, one[id].times, one[id].cancel], ['pickup', 1, true]);
  const again = P.foldAll(one, P.eventsFrom(first, list), list, T0 + 5 * DAY);
  assert.deepEqual(again, one);
  const more = P.foldAll(one, P.eventsFrom([...first, wa(5, 'no, i want my order, where is it'), { ...wa(4.05, 'still not received'), via: 'Email', who: 'm:1', phone: undefined, email: 'asha@example.test' }], list), list, T0 + 5 * DAY);
  assert.equal(more[id].times, 3, 'an email read late still counts');
  assert.equal(more[id].cancel, false, 'the last word decides');
  assert.equal(more[id].text, 'pickup not done', 'the pickup complaint stays the quote');
  assert.deepEqual(more[id].via.sort(), ['Email', 'WhatsApp']);
  assert.equal(more[id].last_at, T0 + 5 * DAY);
});

test('marks of orders that left the list are dropped after a week', () => {
  const marks = { old: { last_at: T0 }, new: { last_at: T0 + 9 * DAY }, 'IC-20261220-AAAAA': { last_at: T0 } };
  assert.deepEqual(Object.keys(P.foldAll(marks, {}, [order('AAAAA')], T0 + 10 * DAY)), ['new', 'IC-20261220-AAAAA']);
  assert.equal(Object.keys(P.foldAll(marks, {}, [], T0 + 10 * DAY)).length, 3, 'an empty list is a fault, not news');
});

test('the admin button over what was read', () => {
  const marks = { orders: { a: { kind: 'late', text: 'where is it', via: ['WhatsApp'], times: 1, first_at: 100, last_at: 100, seen: {} }, b: { cancel: true, cancel_at: 90 } } };
  assert.deepEqual(Object.keys(P.joinMarks({ marks })), ['a'], 'a bare cancel request is not a complaint');
  assert.deepEqual(P.joinMarks({ marks, manual: { a: { off_at: 150 } } }), {}, 'taken away');
  assert.ok(P.joinMarks({ marks, manual: { a: { off_at: 50 } } }).a, 'they wrote again afterwards');
  const j = P.joinMarks({ marks, manual: { c: { at: 200, text: 'called twice' } }, labels: { orders: { a: { at: 300, awb: 'X1' } } } });
  assert.deepEqual([j.c.kind, j.c.text, j.c.via], ['pickup', 'called twice', ['Marked by hand']]);
  assert.deepEqual([j.a.label_at, j.a.label_awb], [300, 'X1']);
  assert.ok(!('seen' in j.a));
});

const memory = (init = {}) => { const m = { ...init }; return { m, get: async (k) => m[k] && JSON.parse(JSON.stringify(m[k])), setJSON: async (k, v) => { m[k] = JSON.parse(JSON.stringify(v)); } }; };
/** Every filter returns the builder; awaiting it gives the table, one page at a time. */
const database = (tables) => ({
  from: (t) => {
    let from = 0; let to = 999;
    const b = new Proxy({}, { get: (_, k) => (k === 'then' ? (ok) => ok(tables[t] instanceof Error ? { error: tables[t] } : { data: (tables[t] || []).slice(from, to + 1) })
      : k === 'range' ? (a, z) => { from = a; to = z; return b; } : () => b) });
    return b;
  },
});

// Owner, 2 Jan 2027: COD orders are cancelled when the customer asks on WhatsApp; the rest is listed for the owner.
test('a cancel request keeps its words and where it was written', () => {
  const e = (at, cancel, text, via = 'WhatsApp') => ({ at, via, kind: '', cancel, text });
  const m = P.fold(null, [e(100, true, 'cancel it'), e(200, null, 'hello')]);
  assert.deepEqual([m.cancel, m.cancel_at, m.cancel_text, m.cancel_via], [true, 100, 'cancel it', 'WhatsApp']);
  const both = P.bothMarks(m, P.fold(null, [e(300, true, 'please cancel', 'Team WhatsApp')]));
  assert.deepEqual([both.cancel_at, both.cancel_text, both.cancel_via], [300, 'please cancel', 'Team WhatsApp']);
  assert.equal(P.bothMarks(m, P.fold(null, [e(300, false, 'keep it', 'Team WhatsApp')])).cancel, false);
});

test('the 4 PM list can ask for those who only wanted to cancel, and who was told "today or tomorrow"', () => {
  const marks = { orders: { a: { times: 0, via: [], seen: {}, cancel: true, cancel_at: 5, cancel_text: 'cancel it' }, b: { times: 0, via: [], seen: {}, cancel: false, cancel_at: 5 }, c: { kind: 'late', last_at: 9, times: 1, via: ['WhatsApp'], seen: {} } } };
  assert.deepEqual(Object.keys(P.joinMarks({ marks })), ['c']);
  const all = P.joinMarks({ marks, cancels: true, replied: { c: { at: 20, known: 1 }, gone: { at: 20, known: 1 } } });
  assert.deepEqual(Object.keys(all), ['a', 'c'], 'somebody who wants to keep the order is in no list');
  assert.deepEqual([all.a.cancel_text, all.c.told_at], ['cancel it', 20]);
});

test('a scan reads all three places, and one that fails is read again next time', async () => {
  const now = T0 + 6 * DAY;
  const kv = memory();
  const db = database({
    bot_messages: [{ customer_phone: '919000000001', message: 'not picked up yet', created_at: new Date(T0 + 4 * DAY).toISOString() }],
    support_tickets: [{ id: 't1', ticket_no: 'TKT-TEST01', order_id: 'IC-20261220-CCCCC', category: 'not_received', message: 'late', created_at: new Date(T0 + 5 * DAY).toISOString() }],
    support_ticket_events: [],
  });
  const orders = [order('AAAAA'), order('CCCCC', { customer_phone: '9000000002' })];
  const broken = { connect: async () => { throw new Error('mailbox asleep'); } };
  const r = await P.scan({ db, kv, orders, now, mail: broken });
  assert.deepEqual(Object.keys(r.marks.orders).sort(), ['IC-20261220-AAAAA', 'IC-20261220-CCCCC']);
  assert.match(r.errors.mail, /mailbox asleep/);
  assert.equal(kv.m.marks.read_to.chats, now);
  assert.equal(kv.m.marks.read_to.mail, undefined);
  let since;
  const b64 = (t) => Buffer.from(t).toString('base64url');
  const letter = { threadId: 'th', internalDate: String(T0 + 5 * DAY), payload: { mimeType: 'text/plain', body: { data: b64('Tracking shows pickup not done\n\nOn Mon, Ink & Chai <support@inkandchai.in> wrote:\n> cancel any time') }, headers: [{ name: 'From', value: 'Ravi <ravi.test@gmail.com>' }, { name: 'To', value: 'support@inkandchai.in' }, { name: 'Subject', value: 'Re: Your order IC-20261220-CCCCC' }] } };
  const mail = { connect: async () => ({ token: 't', support: 'support@inkandchai.in' }), hasOrder: async () => false, team: [],
    gmail: async (path) => { if (path.startsWith('/messages?')) { since = Number(/after%3A(\d+)/.exec(path)[1]) * 1000; return { messages: [{ id: '1' }] }; } return letter; } };
  const r2 = await P.scan({ db, kv, orders, now: now + 1800e3, mail });
  assert.equal(since, now + 1800e3 - 14 * DAY, 'the mailbox is read from the start');
  const c = r2.marks.orders['IC-20261220-CCCCC'];
  assert.deepEqual([c.kind, c.text, c.cancel, c.times], ['pickup', 'Tracking shows pickup not done', undefined, 2]);
  const before = JSON.stringify(kv.m);
  await P.scan({ db, kv, orders, now: now + 3600e3, mail }, { dryRun: true });
  assert.equal(JSON.stringify(kv.m), before, 'a preview saves nothing');
  kv.m.marks.orders['IC-20261220-AAAAA'].cancel = true;      // misread by older rules
  await P.scan({ db, kv, orders, now: now + 3600e3, mail }, { days: 30 });
  assert.equal(kv.m.marks.orders['IC-20261220-AAAAA'].cancel, true, 'reading the same messages again changes nothing');
  await P.scan({ db, kv, orders, now: now + 3600e3, mail }, { days: 30, fresh: true });
  assert.equal(kv.m.marks.orders['IC-20261220-AAAAA'].cancel, undefined, 'a fresh reading does');
});

const told = (day, text, phone = '+91 90000 00001') => ({ phone, at: new Date(T0 + day * DAY).toISOString(), text });

test('messages handed in from the shop\'s own WhatsApp number: each once, and only what matters', () => {
  const orders = [order('AAAAA'), order('BBBBB', { customer_phone: '9000000002' })];
  const now = T0 + 8 * DAY;
  const { list, added } = P.addHeard([], [told(5, 'Pickup not done till now'), told(5, 'pickup not done  TILL now'), told(6, 'Do you have this in Hindi?'), told(6, 'It is IC-20261220-AAAAA'),
    told(6, 'Where is my order', '9000000009'), told(6, 'IC-20261220-BBBBB not picked up', '9000000009'), told(-70, 'not picked up'), told(20, 'not picked up'), { phone: 'x', at: 'y', text: 'not picked up' }, null], orders, now);
  assert.deepEqual(list.map((m) => m.text), ['Pickup not done till now', 'It is IC-20261220-AAAAA', 'IC-20261220-BBBBB not picked up']);
  assert.equal(added, 3);
  assert.equal(P.addHeard(list, [told(5, 'Pickup not done till now')], orders, now).added, 0, 'handed in twice');
  assert.equal(P.addHeard(list, [told(6, 'Pickup not done till now')], orders, now).added, 1, 'written again the next day');
  assert.equal(P.addHeard(list, [], orders, now + 61 * DAY).list.length, 0, 'forgotten after 60 days');
  assert.equal(P.addHeard(undefined, 'nonsense', orders, now).added, 0);
});

test('the bot chat and the shop\'s own number make one mark; the later word on cancelling counts', async () => {
  const orders = [order('AAAAA')];
  const now = T0 + 9 * DAY;
  const chat = [{ customer_phone: '919000000001', message: 'where is my order', created_at: new Date(T0 + 4 * DAY).toISOString() }, { customer_phone: '919000000001', message: 'cancel my order', created_at: new Date(T0 + 6 * DAY).toISOString() }];
  const db = { from: (table) => { const b = new Proxy({}, { get: (_, k) => (k === 'then' ? (ok) => ok({ data: table === 'bot_messages' ? chat : [] }) : () => b) }); return b; } };
  const mail = { connect: async () => ({ token: 't', support: 's' }), gmail: async () => ({}), hasOrder: async () => false };
  const kv = memory();
  const look = async (list) => { const r = await P.scan({ db, kv, orders, now, mail, heard: { read_at: now, list: P.addHeard([], list, orders, now).list } }, { days: 30, fresh: true }); return P.joinMarks({ marks: r.marks })['IC-20261220-AAAAA']; };
  const m = await look([told(5, 'Pickup not done till now')]);
  assert.deepEqual([m.kind, m.text, m.times, m.via, m.cancel], ['pickup', 'Pickup not done till now', 2, ['WhatsApp', P.TEAM], true]);
  assert.deepEqual([m.first_at, m.last_at], [T0 + 4 * DAY, T0 + 5 * DAY]);
  assert.equal((await look([told(7, 'please deliver it soon')])).cancel, false, 'they want it after all');
  assert.equal((await look([])).text, 'where is my order');
  assert.deepEqual(Object.keys(await P.readMarks(kv)), ['IC-20261220-AAAAA'], 'the other lists read the same');
  assert.equal(P.bothMarks(undefined, m), m);
});

const mailed = (day, subject, text, email = 'Asha@example.test') => ({ email, at: new Date(T0 + day * DAY).toISOString(), subject, text });

test('emails handed in: the customer\'s words only, and no company\'s', () => {
  const orders = [order('AAAAA'), order('BBBBB', { customer_email: '', tracking_id: '143000000000001' })];
  const now = T0 + 8 * DAY;
  const add = (...messages) => P.addHeard([], messages, orders, now, { team: ['owner@gmail.com'] }).list;
  assert.deepEqual(add(mailed(5, 'Re: Your Ink Chai order IC-20261220-AAAAA has shipped', 'abhi tk pickup not done ..ye ky h On Mon, 21 Dec 2026, 9:02 pm Ink Chai, wrote: > Ink Chai > > inkandchai')),
    [{ email: 'asha@example.test', refs: ['20261220-AAAAA'], at: T0 + 5 * DAY, text: 'abhi tk pickup not done ..ye ky h' }]);
  assert.equal(add(mailed(5, 'Order not picked up', 'Please look into it'))[0].text, 'Order not picked up. Please look into it');
  const none = [mailed(5, 'Re: Your Ink Chai order has shipped', '> > Tracking number: *143* > Track your parcel'), mailed(5, 'Not picked up', 'IC-20261220-AAAAA', 'owner@gmail.com'),
    mailed(5, 'Pickup not done: IC-20261220-BBBBB', 'see the panel', 'noreply@courier.example'), mailed(5, 'Order not picked up', 'hello', 'someone@gmail.com')];
  assert.deepEqual(add(...none), []);
  assert.equal(add(mailed(5, 'Not picked up', '143000000000001 is still waiting', 'someone@gmail.com')).length, 1, 'the tracking number names the order');
  assert.equal(add(mailed(5, 'Late', 'On 25 Dec I asked you and it is not picked up yet'))[0].text, 'Late. On 25 Dec I asked you and it is not picked up yet');
});

test('handed-in emails count only while the website cannot read the mailbox', async () => {
  const orders = [order('AAAAA')];
  const now = T0 + 9 * DAY;
  const heard = { mail_at: now, list: P.addHeard([], [mailed(5, 'Re: order', 'not picked up yet')], orders, now).list };
  const db = { from: () => { const b = new Proxy({}, { get: (_, k) => (k === 'then' ? (ok) => ok({ data: [] }) : () => b) }); return b; } };
  const look = (connect, at = now) => P.scan({ db, kv: memory(), orders, now: at, heard, mail: { connect, gmail: async () => ({}), hasOrder: async () => false } });
  const out = await look(async () => { throw new Error('signed out'); });
  assert.deepEqual([P.joinMarks({ marks: out.marks })['IC-20261220-AAAAA'].via, out.read.mail_by_hand, out.read.team, out.mail_read_at], [['Email'], 1, 0, now]);
  const signedIn = async () => ({ token: 't', support: 's' });
  assert.deepEqual(P.joinMarks({ marks: (await look(signedIn)).marks }), {}, 'it reads the mailbox itself again');
  assert.equal(P.joinMarks({ marks: (await look(signedIn, now + 11 * DAY)).marks })['IC-20261220-AAAAA'].kind, 'pickup', 'older than its own first look: kept');
});

test('marks that cannot be read never break a list', async () => {
  assert.deepEqual(await P.readMarks({ get: async () => { throw new Error('KV down'); } }), {});
});

test('complaints go first, unless the customer asked to cancel', () => {
  const marks = { b: { kind: 'late' }, c: { kind: 'pickup', cancel: true }, d: { kind: 'late', cancel: false } };
  assert.deepEqual(P.complaintsFirst(['a', 'b', 'c', 'd'], marks, (x) => x), ['b', 'd', 'a', 'c']);
});

test('an order past 20 days keeps its mark but does not go first', () => {
  const at = Date.parse('2027-01-01T12:00:00Z');
  const rows = [['a', '2026-12-12T11:00:00Z'], ['b', '2026-12-11T11:00:00Z'], ['c', '2026-12-30T11:00:00Z']].map(([order_id, created_at]) => ({ order_id, created_at }));
  const out = P.withComplaints(rows, { a: { text: 'late' }, b: { text: 'late' } }, at);
  assert.deepEqual(out.map((r) => r.complaint), [{ text: 'late' }, { text: 'late', old: true }, undefined], '20 days is still in, 21 is out');
  assert.deepEqual(out.map((r) => P.goesFirst(r.complaint)), [true, false, false]);
});

test('the pick app and the 9 PM run serve them first', async () => {
  const wp = require('./warehouse-pick');
  const { inventory } = wp.applyToInventory({}, [{ title: 'The Test Book of Patience', qty: 1 }]);
  const row = (id, at, complaint) => ({ order_id: id, created_at: at, bucket: 'awaiting_pickup', tracking_id: `A${id}`, courier: 'Delhivery', items: [{ title: 'The Test Book of Patience', qty: 1 }], ...(complaint ? { complaint } : {}) });
  const got = (c) => wp.allocate([row('old', '2026-12-01'), row('new', '2026-12-20', c)], inventory).ready.map((o) => o.order_id);
  assert.deepEqual(got({ text: 'not picked up' }), ['new']);
  assert.deepEqual(got({ text: 'cancel it', cancel: true }), ['old']);
  assert.deepEqual(got({ text: 'not picked up', old: true }), ['old']);
  assert.deepEqual(got(null), ['old']);
  const auto = require('../xpressbees-auto-ship').lib;
  const c = await auto.candidates({ db: {}, listCandidates: async () => ({ ready: [{ order_id: 'x' }, { order_id: 'y' }, { order_id: 'z' }], held: [] }), readMarks: async () => ({ z: { kind: 'pickup' } }) });
  assert.deepEqual(c.ids, ['z', 'x', 'y']);
});

test('the admin list carries the mark, and shows a complaint from the first day', async () => {
  const L = require('./not-picked-up-list');
  const asked = [];
  const row = (order_id, age_hours) => ({ order_id, age_hours, bucket: 'not_booked' });
  L.listNotPicked = async (db, o) => { asked.push(o.minHours); return { rows: [row('old', 90), row('young', 30), row('complained', 30)], counts: { total: 3 } }; };
  const real = P.readMarks;
  P.readMarks = async () => ({ complained: { kind: 'pickup', text: 'not picked up' } });
  Object.assign(process.env, { ADMIN_SECRET: process.env.ADMIN_SECRET || 'test-only-secret', SUPABASE_URL: 'http://localhost:1', SUPABASE_SERVICE_KEY: 'none' });
  const { handler } = require('../admin-not-picked-up');
  const get = async (q) => JSON.parse((await handler({ httpMethod: 'GET', path: '/x', headers: { 'x-admin-key': process.env.ADMIN_SECRET }, queryStringParameters: q })).body);
  const two = await get({});
  assert.deepEqual(two.orders.map((o) => o.order_id), ['old', 'complained']);
  assert.equal(two.orders[1].complaint.text, 'not picked up');
  assert.deepEqual([two.counts.total, two.min_hours], [2, 48]);
  assert.equal((await get({ min_hours: '1' })).orders.length, 3);
  assert.deepEqual(asked, [24, 1]);
  P.readMarks = real;
});

test('the admin button needs a sign-in and a real order number', async () => {
  const { handler } = require('../admin-not-picked-up');
  const call = (headers, body) => handler({ httpMethod: 'POST', path: '/.netlify/functions/admin-not-picked-up', headers, body: JSON.stringify(body) });
  process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-only-secret';
  assert.equal((await call({}, { action: 'complaint', order_id: 'IC-20261220-AAAAA', on: true })).statusCode, 401);
  assert.equal((await call({ 'x-admin-key': process.env.ADMIN_SECRET }, { action: 'complaint', order_id: 'nonsense' })).statusCode, 400);
});

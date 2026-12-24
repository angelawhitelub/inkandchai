'use strict';

// The two rules of 25 Dec 2026: close a ticket the customer has not answered for
// 48 hours, and record a book request then close it. Run through the real job.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const S = require('./ticket-silence');
const B = require('./ticket-book-request');
const A = require('./support-ticket-actions');
const { mailboxReader } = require('./gmail');
const { _run } = require('../support-ticket-ai-scheduled');

const H = 3600 * 1000;
const NOON = Date.parse('2027-01-10T06:30:00Z');   // 12:00 in India
const at = (hoursAgo, now = NOON) => new Date(now - hoursAgo * H).toISOString();

function fakeDb(seed) {
  const tables = { orders: [], support_tickets: [], support_ticket_events: [], return_requests: [], site_book_requests: [], product_overrides: [], ...seed };
  return { tables, from(name) {
    const f = []; let op = 'select'; let payload; let max = Infinity; let single = false;
    const run = () => {
      const rows = tables[name];
      if (op === 'insert') { for (const p of [].concat(payload)) rows.push({ id: crypto.randomUUID(), ...p }); return { data: null, error: null }; }
      const hit = rows.filter((r) => f.every((t) => t(r))).slice(0, max);
      if (op === 'update') hit.forEach((r) => Object.assign(r, payload));
      const data = hit.map((r) => ({ ...r }));
      return { data: single ? data[0] || null : data, error: null };
    };
    const api = {
      select: () => api, order: () => api, limit: (n) => { max = n; return api; },
      insert: (p) => { op = 'insert'; payload = p; return api; }, update: (p) => { op = 'update'; payload = p; return api; },
      eq: (k, v) => { f.push((r) => r[k] === v); return api; }, in: (k, vs) => { f.push((r) => vs.includes(r[k])); return api; },
      is: (k, v) => { f.push((r) => (r[k] ?? null) === v); return api; }, ilike: (k, v) => { f.push((r) => String(r[k] || '').toLowerCase() === String(v).toLowerCase()); return api; },
      lte: (k, v) => { f.push((r) => r[k] != null && r[k] <= v); return api; },
      maybeSingle: () => { single = true; return api; }, single: () => { single = true; return api; },
      then: (a, b) => Promise.resolve(run()).then(a, b),
    };
    return api;
  } };
}

let n = 0;
/** A ticket raised, then answered by us `replied` hours ago (null = no answer). */
function ticket({ replied = 60, reply = 'Your order was delivered. Do you still need any help?', later = [], ...o } = {}) {
  n += 1;
  const id = `t${n}`;
  const t = { id, ticket_no: `TKT-AAAA${String(n).padStart(2, '2')}`, order_id: 'IC-20261230-ABCDE', status: 'in_progress', category: 'not_received', customer_name: 'Asha Rao', customer_email: 'asha@readers-mail.in', customer_phone: '9000000001', message: 'Where is my book', evidence: [], created_at: at(100), last_customer_at: at(100), due_at: at(50), reopened_count: 0, delay_notices: 0, ...o };
  const ev = [{ ticket_id: id, actor: 'customer', kind: 'message', body: t.message, created_at: at(100) }];
  if (replied != null) ev.push({ ticket_id: id, actor: 'staff', kind: 'message', internal: false, body: reply, created_at: at(replied) });
  return { t, ev: [...ev, ...later.map((e) => ({ ticket_id: id, internal: false, ...e }))] };
}

function setup(list, extra = {}, seed = {}) {
  const mails = []; const wa = []; const asked = [];
  const kv = new Map(Object.entries({ 'ticket-ai/settings': null }));
  const db = fakeDb({ support_tickets: list.map((x) => x.t), support_ticket_events: list.flatMap((x) => x.ev),
    orders: [{ id: 'o1', razorpay_order_id: 'IC-20261230-ABCDE', status: 'delivered', customer_email: 'asha@readers-mail.in', cart_items: [] }], ...seed });
  const store = { get: async (k) => (/settings/.test(k) ? { auto: false, close: true } : kv.get(k) || null), setJSON: async (k, v) => { kv.set(k, v); } };
  const deps = { db, aiStore: store, now: () => NOON, whatsappOn: true, sendEmail: async (m) => { mails.push(m); }, sendWhatsApp: async (m) => { wa.push(m); },
    ownerEmail: 'owner@example.org', preorderChecker: async () => () => null, mailFrom: async () => null, soldOutSlugs: async () => new Set(), lookupBook: async () => null,
    aiDraft: async () => ({ intent: 'other', summary: '', reply: 'x' }), askBooks: async ({ text }) => { asked.push(text); return { only: false, books: [] }; }, ...extra };
  return { deps, db, mails, wa, kv, asked, status: (i = 0) => db.tables.support_tickets[i].status, run: (o = {}) => _run(deps, { dryRun: false, ...o }) };
}

test('48 hours after our reply with no answer: closed, customer told, and it can be reopened', async () => {
  const s = setup([ticket()]);
  const out = await s.run();
  assert.equal(out.silent_closed.length, 1, JSON.stringify(out));
  assert.equal(s.status(), 'closed');
  assert.equal(s.mails.length, 1); assert.equal(s.wa.length, 1);
  assert.match(s.mails[0].html, /have not heard back.*within 7 days/s);
  assert.doesNotMatch(s.mails[0].html, /Here is what we did|resolved/i, 'we do not claim it was solved');
});

test('not yet 48 hours, not answered by us, or answered by the customer: left alone', async () => {
  const s = setup([ticket({ replied: 47 }), ticket({ replied: null, created_at: at(200) }), ticket({ last_customer_at: at(10) }),
    ticket({ later: [{ actor: 'customer', kind: 'message', body: 'Attached 1 file.', created_at: at(20) }] }),
    ticket({ later: [{ actor: 'staff', kind: 'message', internal: true, body: 'calling them', created_at: at(5) }] })]);
  const out = await s.run();
  assert.equal(out.silent_closed.length + out.silent_quiet.length, 0, JSON.stringify(out));
  assert.equal(s.mails.length, 0);
});

test('a ticket set to "waiting for the customer" closes too', async () => {
  const s = setup([ticket({ status: 'waiting_customer' })]);
  await s.run();
  assert.equal(s.status(), 'closed');
});

test('silent since before the rule began: closed without a message', async () => {
  const now = S.RULE_START + 2 * H;
  const j = S.judge({ ticket: { status: 'open', created_at: at(500, now) }, events: [{ actor: 'staff', kind: 'message', body: 'Your order was delivered.', created_at: at(51, now) }], now });
  assert.equal(j.ok, true); assert.equal(j.quiet, true);
  const k = S.judge({ ticket: { status: 'open', created_at: at(500, now) }, events: [{ actor: 'staff', kind: 'message', body: 'Your order was delivered.', created_at: at(49, now) }], now });
  assert.equal(k.quiet, false);
});

test('kept open while the next step is ours', async () => {
  const o = (id, x) => ({ id, razorpay_order_id: id, cart_items: [], ...x });
  const s = setup([ticket({ order_id: 'IC-RTO' }), ticket({ order_id: 'IC-PEND' }), ticket({ order_id: 'IC-RET' }), ticket({ reply: 'We will check with the courier and update you.' }), ticket({ order_id: 'IC-DONE' }), ticket({ order_id: 'IC-WAIT' })], {}, {
    orders: [o('IC-RTO', { status: 'cancelled', razorpay_payment_id: 'p1' }), o('IC-PEND', { status: 'refund_pending', razorpay_payment_id: 'p2', refund_state: 'PENDING' }), o('IC-RET', { status: 'delivered' }), o('IC-20261230-ABCDE', { status: 'delivered' }), o('IC-DONE', { status: 'delivered' }), o('IC-WAIT', { status: 'shipped', tracking_id: '1', last_courier_status: 'Pickup Pending' })],
    return_requests: [{ order_display_id: 'IC-RET', status: 'approved', refund_status: 'awaiting_return_delivery' }, { order_display_id: 'IC-DONE', status: 'pickup_scheduled', refund_status: 'refunded' }],
  });
  const out = await s.run();
  assert.equal(out.silent_held.length, 5, JSON.stringify(out));
  assert.equal(out.silent_closed.length, 1, 'a finished return does not hold it');
});

test('which replies leave the next step with us (real ones)', () => {
  for (const t of ['we will try our best!', 'im looking into your matter please allow me some time', 'As soon as it reaches us a refund will be initiated towards your acount',
    'I will share the tracking details as soon as it is shipped', 'Our support team will get back to you.', 'We are checking this with the courier.']) assert.equal(S.promises(t), true, t);
  for (const t of ['please share your order id so that i can cancel your order.', 'If you want i can schedule a return for you', 'your order is out for delivery.', 'your replacement has been shipped',
    'Please submit the return request with the attached photos, and we\'ll arrange for a free replacement.', 'If you reply with your UPI ID we will send the refund.', 'Can you tell me if your issue was resolved']) assert.equal(S.promises(t), false, t);
});

test('an email to support@ counts as a reply; an unreadable mailbox closes nothing', async () => {
  const s = setup([ticket()], { mailFrom: async (email) => ({ snippet: `still waiting (${email})` }) });
  const out = await s.run();
  assert.equal(out.email_replies.length, 1);
  assert.equal(s.status(), 'in_progress');
  assert.ok(s.db.tables.support_ticket_events.some((e) => e.actor === 'customer' && /Replied by email: still waiting/.test(e.body)));
  assert.equal(s.mails.length, 0, 'the team already has that email');
  const held = setup([ticket({ reply: 'We will check and update you.' })], { mailFrom: async () => ({ snippet: 'any news?' }) });
  assert.equal((await held.run()).email_replies.length, 1, 'also on a ticket kept open');
  const bad = setup([ticket()], { mailFrom: async () => { throw new Error('Gmail down'); } });
  assert.match((await bad.run()).silent_failed[0].error, /Gmail down/);
  assert.equal(bad.status(), 'in_progress');
});

test('customers are not messaged at night, and a preview changes nothing', async () => {
  assert.equal(S.dayTime(Date.parse('2027-01-10T03:29:00Z')), false); assert.equal(S.dayTime(Date.parse('2027-01-10T03:31:00Z')), true);
  assert.equal(S.dayTime(Date.parse('2027-01-10T15:31:00Z')), false);
  const night = NOON + 12 * H;
  const s = setup([ticket()], { now: () => night });
  assert.equal((await s.run()).silent_closed.length, 0);
  const p = setup([ticket()]);
  assert.equal((await p.run({ dryRun: true })).would_close_silent.length, 1);
  assert.equal(p.status(), 'in_progress'); assert.equal(p.mails.length, 0);
});

test('mailbox reader: asks for mail from that customer since our reply, signs in once', async () => {
  const seen = []; let opened = 0;
  const read = mailboxReader({ open: async () => { opened += 1; return { token: 'k' }; }, get: async (path) => { seen.push(path); return /^\/messages\?/.test(path) ? { messages: [{ id: 'm1' }] } : { snippet: 'It&#39;s wrong' }; } });
  assert.deepEqual(await read('Asha@Readers-Mail.in', 1700000000000), { snippet: "It's wrong" });
  await read('b@example.org', 1);
  assert.equal(opened, 1);
  assert.match(decodeURIComponent(seen[0]), /from:"asha@readers-mail\.in"\+after:1700000000/);
  assert.equal(await read('x" OR from:me', 1), null);
});

test('"taking longer" is not sent once we have answered, unless we promised to come back', async () => {
  const s = setup([ticket({ replied: 10 }), ticket({ replied: 10, reply: 'We are checking and will update you.' }), ticket({ replied: null })]);
  const out = await A.runSlaSweep(s.deps);
  assert.deepEqual(out.delay_notices, s.db.tables.support_tickets.slice(1).map((t) => t.ticket_no));
});

const asks = (books, only = true) => ({ askBooks: async ({ text }) => B.checked({ only_book_request: only, books }, text) });
const wanted = (o = {}) => ticket({ replied: null, category: 'book_request', order_id: 'ENQ-TKT-1', status: 'open', message: 'Hi, do you have 1) Learning from Silence by Pico Iyer 2) Following Fish? Please tell me the cost.', ...o });
const BOOKS = [{ title: 'Learning from Silence', author: 'Pico Iyer' }, { title: 'Following Fish', author: '' }];

test('a request for books we do not sell: each saved to Book Requests, then closed with a message', async () => {
  const s = setup([wanted()], asks(BOOKS));
  const out = await s.run();
  assert.equal(out.book_recorded.length, 1, JSON.stringify(out));
  const rows = s.db.tables.site_book_requests;
  assert.deepEqual(rows.map((r) => [r.title, r.author, r.source, r.phone, r.customer_name]), [['Learning from Silence', 'Pico Iyer', 'ticket', '9000000001', 'Asha Rao'], ['Following Fish', null, 'ticket', '9000000001', 'Asha Rao']]);
  assert.match(rows[0].note, /TKT-/);
  assert.equal(s.status(), 'closed');
  assert.match(s.mails[0].html, /Learning from Silence.*added them to our book request list/s);
  const again = await s.run();
  assert.equal(again.book_recorded.length, 0); assert.equal(rows.length, 2);
});

test('a book we do sell keeps the ticket open for a person, once noted; sold out counts as not available', async () => {
  const page = { title: 'Learning from Silence', author: 'Pico Iyer', slug: 'learning-from-silence' };
  const lookupBook = async (t) => (/silence/i.test(t) ? page : { title: 'Fish Tales for Boys and Girls', slug: 'fish' });
  const s = setup([wanted()], { ...asks(BOOKS), lookupBook });
  assert.equal((await s.run()).book_listed.length, 1);
  await s.run();
  assert.equal(s.status(), 'open'); assert.equal(s.mails.length, 0);
  assert.deepEqual(s.db.tables.site_book_requests.map((r) => [r.title, r.request_count]), [['Following Fish', undefined]]);
  assert.equal(s.db.tables.support_ticket_events.filter((e) => e.internal && /product\/learning-from-silence/.test(e.body)).length, 1);
  const out = setup([wanted()], { ...asks(BOOKS), lookupBook, soldOutSlugs: async () => new Set(['learning-from-silence']) });
  assert.equal((await out.run()).book_recorded.length, 1);
});

test('anything that is not plainly a book request stays with a person', async () => {
  const cases = [[wanted(), asks(BOOKS, false)], [wanted({ category: 'refund_payment' }), asks(BOOKS)], [wanted({ reopened_count: 1 }), asks(BOOKS)], [wanted({ evidence: [{ key: 'x' }] }), asks(BOOKS)],
    [wanted(), asks([{ title: 'A Book Never Mentioned' }])], [wanted(), asks([])], [ticket({ replied: 3, category: 'book_request' }), asks(BOOKS)]];
  for (const [t, extra] of cases) {
    const s = setup([t], extra);
    await s.run();
    assert.notEqual(s.status(), 'closed'); assert.equal(s.db.tables.site_book_requests.length, 0);
  }
});

test('an author offering a book is not asking for one', () => {
  const pitch = 'Could you pass this to whoever selects your romances? I’m the author of Learning from Silence, an independently published paperback.';
  assert.equal(B.checked({ only_book_request: true, books: [{ title: 'Learning from Silence' }] }, pitch).only, false);
  assert.equal(B.checked({ only_book_request: true, books: [{ title: 'Learning from Silence' }] }, 'Do you have Learning from Silence? Inform me whenever it is available.').only, true);
});

test('the request is saved with the email when the phone number cannot be used, and nothing closes if saving fails', async () => {
  const s = setup([wanted({ customer_phone: '123' })], asks(BOOKS));
  await s.run();
  assert.equal(s.db.tables.site_book_requests[0].email, 'asha@readers-mail.in'); assert.equal(s.db.tables.site_book_requests[0].phone, null);
  const noMail = setup([wanted({ customer_email: 'not an email' })], asks(BOOKS));
  await noMail.run();
  assert.equal(noMail.db.tables.site_book_requests[0].phone, '9000000001');
  const bad = setup([wanted({ customer_phone: '', customer_email: '' })], asks(BOOKS));
  assert.match((await bad.run()).book_failed[0].error, /not saved/);
  assert.equal(bad.status(), 'open');
});

test('both rules run only while the auto-close switch is on', async () => {
  const s = setup([ticket(), wanted()], asks(BOOKS));
  s.deps.aiStore.get = async (k) => (/settings/.test(k) ? { auto: false, close: false } : null);
  await s.run();
  assert.deepEqual([s.status(0), s.status(1)], ['in_progress', 'open']);
});

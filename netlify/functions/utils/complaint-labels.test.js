'use strict';

// Owner, 1 Jan 2027: "send me labels of those customers automatically daily at 4:00pm".
// Every order, name and number here is made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const J = require('../complaint-labels-scheduled');
const S = require('../pickup-complaints-scheduled');
const T = J._test;

const DAY = 86400e3;
const FOUR = Date.parse('2027-01-10T10:30:00Z');        // 16:00 IST
const QUARTER = FOUR + 15 * 60e3;
const id = (code) => `IC-20270101-${code}`;

const raw = (code, more = {}) => ({ id: `row-${code}`, razorpay_order_id: id(code), created_at: '2027-01-01T06:00:00Z', customer_phone: '9000000001', customer_email: '', courier_name: 'Delhivery', tracking_id: `AWB${code}1234567`, ...more });
const row = (o, more = {}) => ({ order_id: o.razorpay_order_id, id: o.id, created_at: o.created_at, age_hours: 9 * 24, bucket: o.tracking_id ? 'awaiting_pickup' : 'not_booked', courier: o.courier_name, tracking_id: o.tracking_id,
  books: '1 × The Test Book of Patience', payment: 'prepaid', amount_rs: 399, customer_name: 'Asha Test', customer_phone: o.customer_phone, ...more });

const memory = (init = {}) => { const m = JSON.parse(JSON.stringify(init)); return { m, get: async (k) => (m[k] ? JSON.parse(JSON.stringify(m[k])) : null), setJSON: async (k, v) => { m[k] = JSON.parse(JSON.stringify(v)); } }; };
const empty = { from: () => { const b = new Proxy({}, { get: (_, k) => (k === 'then' ? (ok) => ok({ data: [] }) : () => b) }); return b; } };
const marked = (o) => ({ marks: { scanned_at: 1, read_to: { chats: 1, tickets: 1, mail: 1 }, orders: o } });
const mark = (more = {}) => ({ kind: 'late', text: 'where is my order', text_at: FOUR - DAY, first_at: FOUR - DAY, last_at: FOUR - DAY, times: 1, via: ['WhatsApp'], seen: {}, ...more });

/** A whole run with nothing real behind it. */
function setup({ orders, marks, labels, live = {}, bulk, email = { ok: true }, media = { ok: true, id: 'M1' }, wa = { ok: true }, to }) {
  const kv = memory({ ...marked(marks), ...(labels ? { labels } : {}) });
  const log = { emails: [], whatsapp: [], asked: [], made: [] };
  const deps = {
    kv, db: empty, mail: { connect: async () => ({ token: 't', support: 's' }), gmail: async () => ({}), hasOrder: async () => false },
    to: to || { emails: ['owner@example.test'], phones: ['919000000009'] },
    listNotPicked: async () => ({ orders, rows: orders.map((o) => row(o)) }),
    checkPickups: async (list) => { log.asked.push(...list.map((o) => o.razorpay_order_id)); return new Map(list.map((o) => [o.id, { state: live[o.razorpay_order_id] || 'waiting' }])); },
    bulkLabels: bulk || (async (list) => { log.made.push(...list); return { pdf: new Uint8Array([37, 80, 68, 70]), summary: { labels: list.length, units: list.length + 1, missing: [] } }; }),
    sendEmail: async (m) => { log.emails.push(m); return email; },
    wa: { uploadMedia: async () => media, sendWhatsApp: async (m) => { log.whatsapp.push(m); return wa; }, sendDocument: async () => ({ ok: false, error: 'no' }) },
  };
  return { kv, log, deps, go: (mode = 'cron', now = FOUR) => T.run({ mode, now }, deps) };
}

test('the labels of customers who complained go to the owner, pickup complaints first', async () => {
  const s = setup({ orders: [raw('AAAAA'), raw('BBBBB'), raw('CCCCC')], marks: { [id('AAAAA')]: mark(), [id('BBBBB')]: mark({ kind: 'pickup', text: 'not picked <b>up</b> yet', times: 3, ticket: 'TKT-TEST01' }) } });
  const r = await s.go();
  assert.deepEqual([r.sent, r.labels, r.books], [true, 2, 3]);
  assert.deepEqual(s.log.made.map((x) => x.order), [id('BBBBB'), id('AAAAA')]);
  assert.equal(s.log.emails.length, 1);
  const mail = s.log.emails[0];
  assert.equal(mail.to, 'owner@example.test');
  assert.match(mail.subject, /2 labels to pack first · 10 Jan/);
  assert.equal(mail.attachments[0].filename, 'complaint-labels-2027-01-10.pdf');
  assert.match(mail.html, /not picked &lt;b&gt;up&lt;\/b&gt; yet/, 'a customer cannot write HTML into the email');
  assert.match(mail.html, /\(3 messages\).*TKT-TEST01/s);
  assert.ok(!mail.html.includes(id('CCCCC')), 'nobody complained about this one');
  assert.deepEqual(s.log.whatsapp[0].params, ['10 Jan, customers who complained', 2, 3]);
  assert.equal(s.log.whatsapp[0].to, '919000000009');
});

test('each label goes once; a new tracking number gets a new label', async () => {
  const s = setup({ orders: [raw('AAAAA')], marks: { [id('AAAAA')]: mark() } });
  await s.go();
  assert.equal(s.kv.m.labels.last_day, '2027-01-10');
  assert.equal((await s.go('cron', QUARTER)).reason, 'already sent today');
  assert.equal(s.log.emails.length, 1);
  const next = await s.go('cron', FOUR + DAY);
  assert.deepEqual([next.sent, next.labels, next.counts.sent], [true, 0, 1]);
  assert.match(s.log.emails[1].subject, /no new labels, 1 order waiting/);
  assert.match(s.log.emails[1].html, /Label already sent, still not picked up: 1.*label sent 10 Jan/s);
  assert.equal(s.log.whatsapp.length, 1, 'no WhatsApp without a label');
  const again = setup({ orders: [raw('AAAAA', { tracking_id: 'NEW7654321' })], marks: { [id('AAAAA')]: mark() }, labels: s.kv.m.labels });
  assert.equal((await again.go('cron', FOUR + 2 * DAY)).labels, 1);
});

test('no label for a cancel request, an unbooked order, or a parcel already collected', async () => {
  const s = setup({
    orders: [raw('AAAAA'), raw('BBBBB'), raw('CCCCC', { tracking_id: '', courier_name: '' }), raw('DDDDD'), raw('EEEEE')],
    marks: { [id('AAAAA')]: mark(), [id('BBBBB')]: mark({ cancel: true, text: 'cancel it' }), [id('CCCCC')]: mark(), [id('DDDDD')]: mark(), [id('EEEEE')]: mark() },
    live: { [id('DDDDD')]: 'moved', [id('EEEEE')]: 'cancelled' },
  });
  const r = await s.go();
  assert.deepEqual(s.log.made.map((x) => x.order), [id('AAAAA')]);
  assert.deepEqual([r.picked_up_since, r.courier_cancelled], [[id('DDDDD')], [id('EEEEE')]]);
  assert.ok(!s.log.asked.includes(id('BBBBB')));
  const html = s.log.emails[0].html;
  assert.match(html, /No courier yet: 1</);
  assert.match(html, /The courier cancelled the booking: 1</);
  assert.match(html, /Asked to cancel or for a refund, needs you: 1/);
  assert.match(html, /1 more order had a complaint but the courier has just picked it up/);
});

// Owner, 1 Jan 2027: "filter orders which are either cancelled / too old (past 20 days) / still not picked after last scan".
test('an order older than 20 days gets no label and is listed apart, even when its label went out before', async () => {
  const days = (n) => new Date(FOUR - n * DAY - 3600e3).toISOString();
  const orders = [raw('AAAAA', { created_at: days(20) }), raw('BBBBB', { created_at: days(21) }), raw('CCCCC', { created_at: days(40) }), raw('DDDDD', { created_at: days(40), tracking_id: '' }), raw('EEEEE', { created_at: days(40) })];
  const s = setup({ orders, marks: { [id('AAAAA')]: mark(), [id('BBBBB')]: mark(), [id('CCCCC')]: mark(), [id('DDDDD')]: mark(), [id('EEEEE')]: mark({ cancel: true }) }, labels: { orders: { [id('CCCCC')]: { at: FOUR - DAY, awb: 'AWBCCCCC1234567' } } } });
  const r = await s.go();
  assert.deepEqual(s.log.made.map((x) => x.order), [id('AAAAA')], 'day 20 still gets one');
  assert.deepEqual([r.counts.old, r.counts.decide, r.counts.sent, r.counts.unbooked], [3, 1, 0, 0]);
  assert.deepEqual(s.log.asked, [id('AAAAA')], 'no courier is asked about the old ones');
  assert.match(s.log.emails[0].html, /Older than 20 days: 3<.*No label was made/s);
});

test('a label only when the latest scan still says "not picked up"', async () => {
  const at = (h) => new Date(FOUR - h * 3600e3).toISOString();
  const saved = { AAAAA: { confirmed: true, last_scan: 'pending pickup', checked_at: at(3) }, BBBBB: { confirmed: true, last_scan: 'pending pickup', checked_at: at(30) }, CCCCC: { confirmed: false, last_scan: '', checked_at: null }, DDDDD: { confirmed: false }, EEEEE: { confirmed: false, courier_cancelled: true, last_scan: 'cancelled', checked_at: at(3) } };
  const orders = Object.keys(saved).map((c) => raw(c));
  const s = setup({ orders, marks: Object.fromEntries(orders.map((o) => [o.razorpay_order_id, mark()])), live: { [id('AAAAA')]: 'unknown', [id('BBBBB')]: 'unknown', [id('CCCCC')]: 'unknown' } });
  s.deps.listNotPicked = async () => ({ orders, rows: orders.map((o) => row(o, saved[o.razorpay_order_id.slice(-5)])) });
  const r = await s.go();
  assert.deepEqual(s.log.made.map((x) => x.order).sort(), [id('AAAAA'), id('DDDDD')], 'no answer now but a scan from today, and a courier that confirms it now');
  assert.deepEqual(r.no_scan.sort(), [id('BBBBB'), id('CCCCC')]);
  assert.ok(!s.log.asked.includes(id('EEEEE')), 'the courier had already cancelled this booking');
  const html = s.log.emails[0].html;
  assert.match(html, /No scan from the courier: 2</);
  assert.match(html, /The courier cancelled the booking: 1</);
  assert.match(html, /last scan “pending pickup”, 10 Jan/);
});

test('label service down at 4:00: quiet, then 4:15 tries again and tells the owner either way', async () => {
  const down = async () => { throw new Error('XpressBees timed out'); };
  const s = setup({ orders: [raw('AAAAA')], marks: { [id('AAAAA')]: mark() }, bulk: down });
  const first = await s.go();
  assert.deepEqual([first.sent, s.log.emails.length, s.kv.m.labels], [false, 0, undefined]);
  assert.match(first.reason, /16:15/);
  const second = await s.go('cron', QUARTER);
  assert.deepEqual([second.sent, second.labels], [true, 0]);
  assert.match(s.log.emails[0].html, /Label not found: 1.*XpressBees timed out/s);
  assert.deepEqual(s.kv.m.labels.orders, {}, 'no label went out, so tomorrow asks again');
});

test('the books of picture labels are handed over for their pick list, and counted', async () => {
  const items = [{ title: 'The Test Book of Patience', qty: 2 }];
  const orders = [raw('AAAAA'), raw('BBBBB')];
  let asked;
  const s = setup({ orders, marks: { [id('AAAAA')]: mark(), [id('BBBBB')]: mark() }, bulk: async (l) => { asked = l; return { pdf: new Uint8Array([1]), summary: { labels: 1, units: 3, image_only: [id('BBBBB')], image_units: 2, missing: [] } }; } });
  s.deps.listNotPicked = async () => ({ orders, rows: orders.map((o) => row(o, { items })) });
  const r = await s.go();
  assert.deepEqual(asked.map((x) => x.items), [items, items]);
  assert.deepEqual([r.labels, r.books], [2, 5]);
  assert.deepEqual(s.log.whatsapp[0].params.slice(1), [2, 5]);
});

test('a label one courier could not give is listed, and asked for again tomorrow', async () => {
  const some = async (l) => ({ pdf: new Uint8Array([1]), summary: { labels: 1, units: 1, missing: [{ order: l[1].order, awb: l[1].awb, reason: 'not found in XpressBees or NimbusPost' }] } });
  const s = setup({ orders: [raw('AAAAA'), raw('BBBBB', { created_at: '2027-01-02T06:00:00Z' })], marks: { [id('AAAAA')]: mark(), [id('BBBBB')]: mark() }, bulk: some });
  const r = await s.go();
  assert.equal(r.labels, 1);
  assert.deepEqual(Object.keys(s.kv.m.labels.orders), [id('AAAAA')]);
  assert.match(s.log.emails[0].html, /Label not found: 1/);
});

test('nothing arrived anywhere: not counted as sent, so the next run sends it', async () => {
  const s = setup({ orders: [raw('AAAAA')], marks: { [id('AAAAA')]: mark() }, email: { ok: false, error: 'down' }, media: { ok: false } });
  const r = await s.go();
  assert.equal(r.sent, false);
  assert.equal(s.kv.m.labels, undefined);
});

test('a PDF too big for email still goes by WhatsApp, and the email says so', async () => {
  const big = async (l) => ({ pdf: new Uint8Array(10 * 1024 * 1024), summary: { labels: l.length, units: 1, missing: [] } });
  const s = setup({ orders: [raw('AAAAA')], marks: { [id('AAAAA')]: mark() }, bulk: big });
  const r = await s.go();
  assert.ok(!s.log.emails[0].attachments);
  assert.match(s.log.emails[0].html, /too big for email/);
  assert.equal(r.pdf_arrived, true);
});

test('looking sends and saves nothing; a send by hand leaves the 4 PM run alone', async () => {
  const s = setup({ orders: [raw('AAAAA')], marks: { [id('AAAAA')]: mark() } });
  const before = JSON.stringify(s.kv.m);
  const look = await s.go('look');
  assert.deepEqual([look.orders.fresh.length, s.log.asked.length, s.log.emails.length], [1, 0, 0]);
  const dry = await s.go('dry');
  assert.deepEqual([dry.labels, s.log.emails.length, s.log.whatsapp.length], [1, 0, 0]);
  assert.equal(JSON.stringify(s.kv.m), before);
  await s.go('send', FOUR - 3600e3);
  assert.equal(s.kv.m.labels.last_day, undefined);
  const run = await s.go();
  assert.deepEqual([run.sent, run.labels, run.counts.sent], [true, 0, 1]);
});

test('the shop\'s own WhatsApp number: its complaints get labels, and the email says when it was not read', async () => {
  const s = setup({ orders: [raw('AAAAA')], marks: {} });
  const messages = [{ phone: '+91 90000 00001', at: '2027-01-09T12:00:00+05:30', text: 'Pickup not done till now' }];
  const hand = (dryRun, now) => S._test.run({ heard: messages, dryRun }, { ...s.deps, now });
  assert.equal((await hand(true, FOUR - DAY / 24)).marked, 1);
  assert.equal(s.kv.m.heard, undefined, 'only looking saves nothing');
  assert.deepEqual((await hand(false, FOUR - DAY / 24)).heard, { messages: 1, new_and_kept: 1 });
  const r = await s.go();
  assert.equal(r.labels, 1);
  assert.match(s.log.emails[0].html, /Pickup not done till now.*Team WhatsApp, 9 Jan/s);
  assert.ok(!/own WhatsApp number was/.test(s.log.emails[0].html), 'read today: nothing to say');
  await s.go('cron', FOUR + 2 * DAY);
  assert.match(s.log.emails[1].html, /own WhatsApp number was last read on 10 Jan/);
  const never = setup({ orders: [], marks: {} });
  await never.go();
  assert.match(never.log.emails[0].html, /own WhatsApp number was not read yet/);
});

test('signed out of support@: the email says so, and whether the emails were read another way', async () => {
  const s = setup({ orders: [raw('AAAAA', { customer_email: 'asha@example.test' })], marks: {} });
  s.deps.mail.connect = async () => { throw new Error('token revoked'); };
  await s.go('cron', FOUR - DAY);
  assert.match(s.log.emails[0].html, /signed out of support@.*may be missing here.*Connect Gmail/s);
  const r = await S._test.run({ heard: [{ email: 'asha@example.test', at: '2027-01-09T12:00:00+05:30', subject: 'Re: your order', text: 'Not picked up yet' }] }, { ...s.deps, now: FOUR - DAY / 24 });
  assert.deepEqual([r.marked, r.mail_read_at, r.team_read_at], [1, FOUR - DAY / 24, 0]);
  await s.go();
  assert.match(s.log.emails[1].html, /Not picked up yet.*Email, 9 Jan/s);
  assert.match(s.log.emails[1].html, /read on the shop's computer/);
});

// Owner, 2 Jan 2027: unpaid COD orders are cancelled when the customer asks on WhatsApp, and customers
// on the shop's own number are told "today or tomorrow".
test('the email says what the website cancelled, and lists everyone else who asked, with the reason', async () => {
  const only = (more) => ({ times: 0, via: [], seen: {}, cancel: true, cancel_at: FOUR - DAY, cancel_text: 'pls cancel <now>', cancel_via: 'Team WhatsApp', ...more });
  const s = setup({ orders: [raw('AAAAA'), raw('BBBBB'), raw('CCCCC')], marks: { [id('AAAAA')]: only(), [id('BBBBB')]: only(), [id('CCCCC')]: mark({ cancel: true }) } });
  const done = (outcome, at, more = {}) => ({ at, outcome, words: 'cancel my order', asked_at: at - DAY, via: 'WhatsApp', amount_rs: 499, books: 'Ikigai', ...more });
  s.kv.m['cod-cancel'] = {
    people: { 9000000001: { fp: 'x', at: 1, cancel: [{ order_id: id('CCCCC'), words: 'cancel', at: 1, via: 'WhatsApp', wait_until: FOUR + DAY }], left: { [id('BBBBB')]: 'two equal orders, not clear which' } } },
    done: { [id('DDDDD')]: done('cancelled', FOUR - 3600e3), [id('EEEEE')]: done('moved', FOUR - 3600e3), [id('FFFFF')]: done('cancelled', FOUR - 3 * DAY), [id('AAAAA')]: done('requested', FOUR - 3600e3, { note: 'needs_manual: no courier answered' }) },
  };
  const r = await s.go();
  assert.deepEqual([r.labels, r.counts.decide, r.cod_cancelled], [0, 3, [id('DDDDD')]]);
  const html = s.log.emails[0].html;
  assert.match(html, /needs you: 3<.*two equal orders, not clear which.*pls cancel &lt;now&gt;.*Team WhatsApp, 9 Jan/s);
  assert.match(html, /could not be cancelled by itself \(needs_manual: no courier answered\): please cancel it by hand/);
  assert.match(html, /cancelled by itself on 11 Jan if they stay silent/);
  assert.match(html, /Cancelled by the website, as the customer asked on WhatsApp: 1<.*IC-20270101-DDDDD.*COD ₹499.*cancel my order.*Ikigai/s);
  assert.ok(!html.includes(id('FFFFF')), 'older than the last list');
  assert.match(html, /courier already has the parcel: IC-20270101-EEEEE/);
});

test('told "today or tomorrow" on the shop\'s own number: shown, and in red when they write again or it is over', async () => {
  const labels = { last_at: FOUR - DAY, orders: Object.fromEntries(['AAAAA', 'BBBBB', 'CCCCC'].map((c) => [id(c), { at: FOUR - DAY, awb: `AWB${c}1234567` }])) };
  const orders = [raw('AAAAA'), raw('BBBBB', { customer_phone: '9000000002' }), raw('CCCCC', { customer_phone: '9000000003' })];
  const s = setup({ orders, marks: Object.fromEntries(orders.map((o) => [o.razorpay_order_id, mark()])), labels });
  s.kv.m.replied = { [id('AAAAA')]: { at: FOUR - 3600e3, known: 1 }, [id('BBBBB')]: { at: FOUR - 3600e3, known: 1 }, [id('CCCCC')]: { at: FOUR - 3 * DAY, known: 1 } };
  s.kv.m.heard = { read_at: FOUR, list: [{ phone: '9000000001', at: FOUR - DAY, text: 'not picked up yet' }, { phone: '9000000002', at: FOUR - DAY, text: 'not picked up yet' }, { phone: '9000000002', at: FOUR - 60e3, text: 'still not picked up' }] };
  const r = await s.go();
  assert.deepEqual([r.told_on_whatsapp, r.wrote_again], [2, [id('BBBBB')]]);
  const html = s.log.emails[0].html;
  const part = (code) => html.slice(html.indexOf(id(code)), html.indexOf(id(code)) + 400);
  assert.match(part('AAAAA'), /label sent 9 Jan · told “today or tomorrow” on 10 Jan</);
  assert.match(part('BBBBB'), /<strong style="color:#b02020;">told “today or tomorrow” on 10 Jan, wrote again since<\/strong>/);
  assert.match(part('CCCCC'), /<strong style="color:#b02020;">told “today or tomorrow” on 7 Jan<\/strong>/);
  assert.match(html, /Told on the shop's own WhatsApp number since the last list that the order is picked up today or tomorrow: 2 orders/);
});

test('nobody complained: the owner still hears that the run happened', async () => {
  const s = setup({ orders: [raw('AAAAA')], marks: {} });
  const r = await s.go();
  assert.equal(r.sent, true);
  assert.match(s.log.emails[0].subject, /none waiting/);
  assert.equal(s.log.whatsapp.length, 0);
});

test('only the owner is ever written to', () => {
  const env = { STORE_OWNER_EMAIL: 'me@example.test', STORE_OWNER_PHONE: '9000000009', NPU_REPORT_PHONES: '9000000007' };
  assert.deepEqual(T.recipients(env), { emails: ['me@example.test'], phones: ['919000000009'] });
  assert.deepEqual(T.recipients({ ...env, COMPLAINT_LABEL_EMAILS: 'a@example.test, bad', COMPLAINT_LABEL_PHONES: '9000000008' }), { emails: ['a@example.test'], phones: ['919000000008'] });
  const src = fs.readFileSync(path.join(__dirname, '..', 'complaint-labels-scheduled.js'), 'utf8');
  assert.ok(!/customer_email|sendText\(/.test(src));
});

test('XpressBees is asked one at a time, and not again after it refuses', async () => {
  let open = 0; let most = 0; const at = [];
  const xb = { track: async (a) => { open += 1; most = Math.max(most, open); at.push(Date.now()); await new Promise((r) => { setTimeout(r, 2); }); open -= 1; return { a }; } };
  const g = T.gentle(xb, 25);
  await Promise.all(['1', '2', '3'].map((a) => g.track(a)));
  assert.equal(most, 1);
  assert.ok(at[1] - at[0] >= 23 && at[2] - at[1] >= 23, 'a pause between two lookups');
  for (const why of ['XpressBees tracking failed for 1: XpressBees returned a web page (HTTP 403) instead of an API response', 'XpressBees tracking failed for 1: Too many requests']) {
    let calls = 0;
    const no = T.gentle({ track: async () => { calls += 1; throw new Error(why); } }, 0);
    const r = await Promise.allSettled(['1', '2', '3'].map((a) => no.track(a)));
    assert.deepEqual([calls, r.every((x) => x.status === 'rejected')], [1, true], why);
  }
  let calls = 0;
  const odd = T.gentle({ track: async () => { calls += 1; throw new Error('XpressBees tracking failed for 143449612000403: No record found'); } }, 0);
  await Promise.allSettled(['1', '2'].map((a) => odd.track(a)));
  assert.equal(calls, 2, 'one unknown number is no refusal');
});

test('both jobs refuse visitors, and both are on the clock', async () => {
  process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-only-secret';
  for (const f of [J, S]) assert.equal((await f.handler({ httpMethod: 'GET', headers: {}, path: '/x' })).statusCode, 401);
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', '..', f), 'utf8');
  for (const [name, cron] of [['pickup-complaints-scheduled', '10,40 * * * *'], ['complaint-labels-scheduled', '30,45 10 * * *']]) {
    assert.ok(read('jobs.toml').includes(`[functions."${name}"]\n  schedule = "${cron}"`), name);
    assert.ok(read('wrangler.toml').includes(`"${cron}"`), name);
    assert.ok(read('worker/scheduled-jobs.mjs').includes(`'${name}'`), name);
  }
});

test('the half-hourly reader reports what it marked and can be tried without saving', async () => {
  const kv = memory(marked({ [id('AAAAA')]: mark({ kind: 'pickup', last_at: FOUR - 1 }), [id('GONE1')]: mark({ last_at: FOUR - DAY }), [id('BBBBB')]: { cancel: true, cancel_at: FOUR, times: 0, via: [], seen: {} } }));
  const deps = { kv, now: FOUR, db: empty, mail: { connect: async () => { throw new Error('asleep'); } }, listNotPicked: async () => ({ orders: [raw('AAAAA'), raw('BBBBB')] }) };
  const before = JSON.stringify(kv.m);
  const r = await S._test.run({ dryRun: true }, deps);
  assert.deepEqual([r.marked, r.about_pickup, r.orders[0].order_id, r.errors.mail], [1, 1, id('AAAAA'), 'asleep']);
  assert.equal(JSON.stringify(kv.m), before);
  await S._test.run({ dryRun: false }, deps);
  assert.equal(kv.m.marks.scanned_at, FOUR);
});

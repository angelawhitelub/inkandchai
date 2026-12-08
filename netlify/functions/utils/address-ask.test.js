'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { thinAddress } = require('./address-thin');
const A = require('./address-ask');

test('thin: only city / district / state / pincode, or filler', () => {
  for (const a of [
    'New Delhi 110062, Delhi, South Delhi, Delhi, 110062',
    'House, Surat, Gujarat, 395008',
    'Sh, Thane, Maharashtra, 400606',
    'A, West Delhi, Delhi, 110059',
    '., Ghaziabad, Uttar Pradesh, 201102',
    'Kolkata, Kolkata, West Bengal, 700046',
    'Unnao, Purwa, Purwa unnao, Uttar Pradesh, 209825',
    '',
  ]) assert.equal(thinAddress(a).thin, true, a);
});

test('not thin: a house number, a locality, another script, a locality in the state box', () => {
  for (const a of [
    'B-12, Sector 5, Noida, Uttar Pradesh, 201301',
    'Sangam Vihar, South Delhi, Delhi, 110062',
    'Dhimarkheda, Udham Singh Nagar, Uttarakhand, 263152',
    '𝐃𝐢𝐠𝐨𝐫𝐢, Nagpur, Maharashtra, 440024',
    'west Bengal, howrah, ekshara bara masjid, 711114',
    'लखोटे का चौक, Bikaner, Rajasthan, 334001',
    'Flat 3, Nagpur, Maharashtra, 440024',
  ]) assert.equal(thinAddress(a).thin, false, a);
});

// ── run() ────────────────────────────────────────────────────────────────────
const NOW = Date.parse('2026-12-09T06:30:00Z');   // 12:00 IST
function kv() {
  const m = new Map();
  return {
    m,
    async get(k, o) { const v = m.get(k); return v == null ? null : (o && o.type === 'json' ? JSON.parse(v) : v); },
    async setJSON(k, v) { m.set(k, JSON.stringify(v)); },
    async set(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
  };
}
function fakeDb(orders, inbound = []) {
  return {
    from(table) {
      const q = {
        _t: table, select() { return q; }, in() { return q; }, gte() { return q; }, order() { return q; }, eq(k, v) { q._eq = [k, v]; return q; },
        limit() { return table === 'orders' ? Promise.resolve({ data: orders, error: null }) : Promise.resolve({ data: inbound, error: null }); },
        maybeSingle() { return Promise.resolve({ data: orders.find((o) => o[q._eq[0]] === q._eq[1]) || null, error: null }); },
      };
      return q;
    },
  };
}
const thinOrder = (o = {}) => ({
  id: 1, razorpay_order_id: 'IC-CW-20261208-JLYA8', status: 'cod_pending', created_at: new Date(NOW - 3600e3).toISOString(),
  customer_name: 'Faiz Ansari', customer_phone: '919876543210', customer_email: 'f@example.com',
  customer_address: 'New Delhi 110062, Delhi, South Delhi, Delhi, 110062', tracking_id: null, ...o,
});
function deps(orders, extra = {}) {
  const sent = { template: [], text: [], email: [], cancel: [], queue: [] };
  return {
    sent,
    d: {
      db: fakeDb(orders), store: kv(), now: () => NOW,
      sendTemplate: async (m) => { sent.template.push(m); return { ok: true }; },
      sendText: async (to, t) => { sent.text.push(t); return { ok: true }; },
      sendEmail: async (m) => { sent.email.push(m); return { ok: true }; },
      cancelCod: async (o, note) => { sent.cancel.push([o.razorpay_order_id, note]); return true; },
      xbBooked: async () => false,
      queue: async (p, r) => { sent.queue.push(r); },
      ...extra,
    },
  };
}

test('off: nothing happens', async () => {
  const { d, sent } = deps([thinOrder()]);
  const out = await A.run(d, { enabled: false });
  assert.equal(out.note, 'ADDRESS_ASK is off');
  assert.equal(sent.email.length, 0);
});

test('asks once by template + email, with the deadline; then waits', async () => {
  const { d, sent } = deps([thinOrder(), thinOrder({ id: 2, razorpay_order_id: 'IC-2', customer_address: 'B-12, Sector 5, Noida, Uttar Pradesh, 201301' })]);
  const out = await A.run(d, { enabled: true, template: 'address_incomplete', hours: 24 });
  assert.deepEqual(out.asked.map((a) => a.order), ['IC-CW-20261208-JLYA8']);
  assert.deepEqual(sent.template[0].params, ['Faiz', 'IC-CW-20261208-JLYA8', 'New Delhi 110062, Delhi, South Delhi, Delhi, 110062', 'https://inkandchai.in/track/?id=IC-CW-20261208-JLYA8']);
  assert.match(sent.email[0].html, /will be cancelled/);
  const again = await A.run(d, { enabled: true, template: 'address_incomplete', hours: 24 });
  assert.equal(again.asked.length, 0);
  assert.equal(again.waiting.length, 1);
  assert.equal(sent.template.length, 1);
});

test('no template and no recent message: email only', async () => {
  const { d, sent } = deps([thinOrder()]);
  const out = await A.run(d, { enabled: true, template: '' });
  assert.equal(out.asked[0].via.whatsapp, null);
  assert.equal(out.asked[0].via.email, true);
  assert.equal(sent.text.length, 0);
});

test('unreachable (no WhatsApp, no email): never held as asked, never cancelled', async () => {
  const { d } = deps([thinOrder({ customer_email: '' })]);
  const out = await A.run(d, { enabled: true, template: '' });
  assert.equal(out.failed.length, 1);
  assert.equal((await A.getEntry('IC-CW-20261208-JLYA8', d)).state, 'unreachable');
  d.now = () => NOW + 30 * 3600e3;
  const later = await A.run(d, { enabled: true, template: '' });
  assert.equal(later.cancelled.length, 0);
});

test('past the deadline: plain COD cancelled (incomplete_address); paid goes to the team', async () => {
  const cod = thinOrder();
  const paid = thinOrder({ id: 2, razorpay_order_id: 'IC-PAID', status: 'paid', razorpay_payment_id: 'pay_1', customer_phone: '919800000000' });
  const { d, sent } = deps([cod, paid]);
  await A.run(d, { enabled: true, template: 't', hours: 24 });
  d.now = () => NOW + 25 * 3600e3;    // next day 13:00 IST
  const out = await A.run(d, { enabled: true, template: 't', hours: 24 });
  assert.deepEqual(out.cancelled.map((c) => c.order), ['IC-CW-20261208-JLYA8']);
  assert.deepEqual(out.team.map((t) => t.order), ['IC-PAID']);
  assert.equal(sent.cancel.length, 1);
  assert.match(sent.queue[0], /IC-PAID/);
});

test('fixed before the deadline (track page / admin edit): closed, not cancelled', async () => {
  const o = thinOrder();
  const { d, sent } = deps([o]);
  await A.run(d, { enabled: true, template: 't' });
  o.customer_address = 'H.No 45, Gali 3, Sangam Vihar, South Delhi, Delhi, 110062';
  d.now = () => NOW + 25 * 3600e3;
  const out = await A.run(d, { enabled: true, template: 't' });
  assert.equal(out.fixed.length, 1);
  assert.equal(sent.cancel.length, 0);
});

test('deadline at night waits for 09:00 IST', async () => {
  const { d, sent } = deps([thinOrder()]);
  await A.run(d, { enabled: true, template: 't', hours: 12 });
  d.now = () => NOW + 13 * 3600e3;    // 01:00 IST
  const out = await A.run(d, { enabled: true, template: 't', hours: 12 });
  assert.equal(out.cancelled.length, 0);
  assert.equal(sent.cancel.length, 0);
});

test('WhatsApp reply: a full address is saved with the city/state/pincode we had', async () => {
  const o = thinOrder();
  const { d } = deps([o]);
  await A.run(d, { enabled: true, template: 't' });
  const entry = await A.findOpen('9876543210', d);
  assert.ok(entry);
  let saved = '';
  d.updateAddress = async (ord, a) => { saved = a; return true; };
  const r = await A.handleReply(d, 'H.No 45, Gali No 3\nSangam Vihar near Hanuman Mandir', entry);
  assert.equal(r.handled, true);
  assert.equal(saved, 'H.No 45, Gali No 3, Sangam Vihar near Hanuman Mandir, South Delhi, Delhi, 110062');
  assert.equal(await A.findOpen('9876543210', d), null);
});

test('WhatsApp reply: still thin -> asked again; questions and cancels go to the assistant', async () => {
  const { d } = deps([thinOrder()]);
  await A.run(d, { enabled: true, template: 't' });
  const entry = await A.findOpen('9876543210', d);
  d.updateAddress = async () => { throw new Error('must not save'); };
  assert.match((await A.handleReply(d, 'South Delhi, Delhi 110062', entry)).reply, /still looks incomplete/);
  assert.equal((await A.handleReply(d, 'please cancel my order', entry)).handled, false);
  assert.equal((await A.handleReply(d, 'who is this?', entry)).handled, false);
  assert.equal((await A.handleReply(d, 'ok', entry)).handled, false);
});

test('booking hold only while the switch is on, for recent non-replacement orders', () => {
  const prev = process.env.ADDRESS_ASK;
  try {
    const o = thinOrder({ created_at: new Date().toISOString() });
    process.env.ADDRESS_ASK = '';
    assert.equal(A.holdReason(o), null);
    process.env.ADDRESS_ASK = 'on';
    assert.match(A.holdReason(o), /no house\/street/);
    assert.equal(A.holdReason({ ...o, razorpay_order_id: 'IC-R-20261208-AB' }), null);
    assert.equal(A.holdReason({ ...o, customer_address: 'B-12, Sector 5, Noida, Uttar Pradesh, 201301' }), null);
    assert.equal(A.holdReason({ ...o, created_at: new Date(Date.now() - 20 * 86400e3).toISOString() }), null);
  } finally { process.env.ADDRESS_ASK = prev || ''; }
});

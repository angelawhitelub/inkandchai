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

// ── address-risk ────────────────────────────────────────────────────────────
const R = require('./address-risk');
// A real model learns from ~20k delivered addresses; repeating a few gives it counts of that order.
const MODEL = JSON.parse(JSON.stringify(R.buildModel(Array(60).fill([
  'H.No 12, Gali 3, Sangam Vihar, South Delhi, Delhi, 110062', 'Flat 4, Kharadi Road, Kharadi, Pune, Maharashtra, 411014',
  'Near Hanuman Mandir, Sangam Vihar, South Delhi, Delhi, 110062', '22 Station Road, Kharadi, Pune, Maharashtra, 411014',
  'Village Dhimarkheda near school, Udham Singh Nagar, Uttarakhand, 263152', 'Ward 5 Dhimarkheda, Udham Singh Nagar, Uttarakhand, 263152',
  'Opposite Bus Stand, Main Bazaar, Bardhaman, West Bengal, 713301', 'Shop 7 Gandhi Market, Raipur, Chhattisgarh, 492001',
]).flat())));

test('risk: missing, short, fake, fine', () => {
  assert.equal(R.addressRisk('New Delhi 110062, Delhi, South Delhi, Delhi, 110062', MODEL).risk, 'missing');
  assert.equal(R.addressRisk('Kharadi, Pune, Maharashtra, 411014', MODEL).risk, 'short');
  assert.equal(R.addressRisk('Jdhfhdjdidjjdhdud, Bardhaman, West Bengal, 713301', MODEL).risk, 'fake');
  assert.equal(R.addressRisk('Qwertyasdf Zxcvb, Bardhaman, West Bengal, 713301', MODEL).risk, 'fake');
  assert.equal(R.addressRisk('Flat 4, Kharadi, Pune, Maharashtra, 411014', MODEL).risk, null);
  // A rare real name next to a house number is never "fake".
  assert.equal(R.addressRisk('House 46, Pohkseh North, Shillong, Meghalaya, 793006', MODEL).risk, null);
  // Without a model, only missing / short are judged.
  assert.equal(R.addressRisk('Jdhfhdjdidjjdhdud Xyzzq, Bardhaman, West Bengal, 713301', null).risk, null);
});

// ── run() ────────────────────────────────────────────────────────────────────
const NOW = Date.parse('2026-12-08T21:00:00Z');   // 02:30 IST: no daytime wait any more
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
function fakeDb(orders, delivered = []) {
  return {
    from(table) {
      const q = {
        select() { return q; }, in() { return q; }, gte() { return q; }, order() { return q; },
        eq(k, v) { q._eq = [k, v]; return q; },
        limit() {
          if (table !== 'orders') return Promise.resolve({ data: [], error: null });
          if (q._eq && q._eq[0] === 'status' && q._eq[1] === 'delivered') return Promise.resolve({ data: delivered, error: null });
          return Promise.resolve({ data: orders, error: null });
        },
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
      db: fakeDb(orders, extra.delivered || []), store: kv(), now: () => NOW, model: MODEL,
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

test('asks once (any hour) by template + email, with the deadline; then waits', async () => {
  const { d, sent } = deps([thinOrder(), thinOrder({ id: 2, razorpay_order_id: 'IC-2', customer_address: 'B-12, Sector 5, Noida, Uttar Pradesh, 201301' })]);
  const out = await A.run(d, { enabled: true, template: 'address_incomplete', hours: 24 });
  assert.deepEqual(out.asked.map((a) => a.order), ['IC-CW-20261208-JLYA8']);
  assert.equal(out.asked[0].risk, 'missing');
  assert.deepEqual(sent.template[0].params, ['Faiz', 'IC-CW-20261208-JLYA8', 'New Delhi 110062, Delhi, South Delhi, Delhi, 110062', 'https://inkandchai.in/track/?id=IC-CW-20261208-JLYA8']);
  assert.match(sent.email[0].html, /will be cancelled/);
  assert.ok((await A.heldOrders(d)).has('IC-CW-20261208-JLYA8'));
  const again = await A.run(d, { enabled: true, template: 'address_incomplete', hours: 24 });
  assert.equal(again.asked.length, 0);
  assert.equal(again.waiting.length, 1);
  assert.equal(sent.template.length, 1);
});

test('COD only: paid, part paid and Pay Later orders are never asked', async () => {
  const { d, sent } = deps([
    thinOrder({ status: 'paid', razorpay_payment_id: 'pay_1' }),
    thinOrder({ id: 3, razorpay_order_id: 'IC-3', status: 'partial_cod_pending', razorpay_payment_id: 'pay_2' }),
    thinOrder({ id: 4, razorpay_order_id: 'IC-4', status: 'cod_pending', razorpay_payment_id: 'pay_3' }),
  ]);
  const out = await A.run(d, { enabled: true, template: 't' });
  assert.equal(out.asked.length, 0);
  assert.equal(sent.email.length, 0);
});

test('short and fake addresses are asked too; delivered-here-before is not', async () => {
  const short = thinOrder({ razorpay_order_id: 'IC-S', customer_address: 'Kharadi, Pune, Maharashtra, 411014' });
  const fake = thinOrder({ id: 2, razorpay_order_id: 'IC-F', customer_phone: '919800000001', customer_address: 'Jdhfhdjdidjjdhdud, Bardhaman, West Bengal, 713301' });
  const known = thinOrder({ id: 3, razorpay_order_id: 'IC-K', customer_phone: '919800000002', customer_address: 'Dhimarkheda, Udham Singh Nagar, Uttarakhand, 263152' });
  const { d } = deps([short, fake, known], { delivered: [{ customer_address: 'Dhimarkheda, Udham Singh Nagar, Uttarakhand, 263152' }] });
  const out = await A.run(d, { enabled: true, template: 't' });
  assert.deepEqual(out.asked.map((a) => `${a.order}:${a.risk}`).sort(), ['IC-F:fake', 'IC-S:short']);
  assert.match(out.skipped[0].reason, /delivered to this phone at this address before/);
});

test('no template and no recent message: email only', async () => {
  const { d, sent } = deps([thinOrder()]);
  const out = await A.run(d, { enabled: true, template: '' });
  assert.equal(out.asked[0].via.whatsapp, null);
  assert.equal(out.asked[0].via.email, true);
  assert.equal(sent.text.length, 0);
});

test('unreachable (no WhatsApp, no email): never held, never cancelled', async () => {
  const { d } = deps([thinOrder({ customer_email: '' })]);
  const out = await A.run(d, { enabled: true, template: '' });
  assert.equal(out.failed.length, 1);
  assert.equal((await A.getEntry('IC-CW-20261208-JLYA8', d)).state, 'unreachable');
  assert.equal((await A.heldOrders(d)).size, 0);
  d.now = () => NOW + 30 * 3600e3;
  assert.equal((await A.run(d, { enabled: true, template: '' })).cancelled.length, 0);
});

test('24 h after asking -- even at night -- the order is cancelled (incomplete_address)', async () => {
  const { d, sent } = deps([thinOrder()]);
  await A.run(d, { enabled: true, template: 't', hours: 24 });
  d.now = () => NOW + 23.9 * 3600e3;
  assert.equal((await A.run(d, { enabled: true, template: 't', hours: 24 })).cancelled.length, 0);
  d.now = () => NOW + 24.1 * 3600e3;   // 02:36 IST next night
  const out = await A.run(d, { enabled: true, template: 't', hours: 24 });
  assert.deepEqual(out.cancelled.map((c) => c.order), ['IC-CW-20261208-JLYA8']);
  assert.equal(sent.cancel.length, 1);
  assert.equal((await A.heldOrders(d)).size, 0);
});

test('answered with something still incomplete, or booked on the XB panel: to the team, not cancelled', async () => {
  const o = thinOrder();
  const { d, sent } = deps([o]);
  await A.run(d, { enabled: true, template: 't' });
  o.customer_address = 'South Delhi, Delhi, 110062';
  o.address_updated_by_customer_at = new Date(NOW + 3600e3).toISOString();
  d.now = () => NOW + 25 * 3600e3;
  const out = await A.run(d, { enabled: true, template: 't' });
  assert.equal(out.cancelled.length, 0);
  assert.match(out.team[0].why, /answered/);
  assert.equal(sent.queue.length, 1);
});

test('fixed before the deadline (track page / admin edit): closed and released', async () => {
  const o = thinOrder();
  const { d, sent } = deps([o]);
  await A.run(d, { enabled: true, template: 't' });
  o.customer_address = 'H.No 45, Gali 3, Sangam Vihar, South Delhi, Delhi, 110062';
  d.now = () => NOW + 25 * 3600e3;
  const out = await A.run(d, { enabled: true, template: 't' });
  assert.equal(out.fixed.length, 1);
  assert.equal(sent.cancel.length, 0);
  assert.equal((await A.heldOrders(d)).size, 0);
});

test('WhatsApp reply: a full address is saved with the city/state/pincode we had', async () => {
  const { d } = deps([thinOrder()]);
  await A.run(d, { enabled: true, template: 't' });
  const entry = await A.findOpen('9876543210', d);
  assert.ok(entry);
  let saved = '';
  d.updateAddress = async (ord, a) => { saved = a; return true; };
  const r = await A.handleReply(d, 'H.No 45, Gali No 3\nSangam Vihar near Hanuman Mandir', entry);
  assert.equal(r.handled, true);
  assert.equal(saved, 'H.No 45, Gali No 3, Sangam Vihar near Hanuman Mandir, South Delhi, Delhi, 110062');
  assert.equal(await A.findOpen('9876543210', d), null);
  assert.equal((await A.heldOrders(d)).size, 0);
});

test('WhatsApp reply: still incomplete -> asked again; questions and cancels go to the assistant', async () => {
  const { d } = deps([thinOrder()]);
  await A.run(d, { enabled: true, template: 't' });
  const entry = await A.findOpen('9876543210', d);
  d.updateAddress = async () => { throw new Error('must not save'); };
  assert.match((await A.handleReply(d, 'South Delhi, Delhi 110062', entry)).reply, /still looks incomplete/);
  assert.equal((await A.handleReply(d, 'please cancel my order', entry)).handled, false);
  assert.equal((await A.handleReply(d, 'who is this?', entry)).handled, false);
  assert.equal((await A.handleReply(d, 'ok', entry)).handled, false);
});

test('booking hold: switch on, plain COD, asked (or thin and just placed); never paid', () => {
  const prev = process.env.ADDRESS_ASK;
  try {
    const o = thinOrder({ created_at: new Date().toISOString() });
    const held = new Set(['IC-HELD']);
    process.env.ADDRESS_ASK = '';
    assert.equal(A.holdReason(o, held), null);
    process.env.ADDRESS_ASK = 'on';
    assert.match(A.holdReason(o, held), /full delivery address/);
    assert.match(A.holdReason({ ...o, razorpay_order_id: 'IC-HELD', customer_address: 'Kharadi, Pune, Maharashtra, 411014', created_at: '2026-12-01T00:00:00Z' }, held), /full delivery address/);
    assert.equal(A.holdReason({ ...o, status: 'paid', razorpay_payment_id: 'pay_1' }, held), null);
    assert.equal(A.holdReason({ ...o, razorpay_order_id: 'IC-R-20261208-AB' }, held), null);
    assert.equal(A.holdReason({ ...o, customer_address: 'B-12, Sector 5, Noida, Uttar Pradesh, 201301' }, held), null);
    assert.equal(A.holdReason({ ...o, created_at: new Date(Date.now() - 5 * 86400e3).toISOString() }, held), null);
  } finally { process.env.ADDRESS_ASK = prev || ''; }
});

test('buttons: in-window text carries both quick replies', async () => {
  const sentButtons = [];
  const { d } = deps([thinOrder()], {
    sendButtons: async (to, text, titles) => { sentButtons.push(titles); return { ok: true }; },
  });
  d.db.from = ((orig) => (t) => { const q = orig(t); if (t === 'bot_messages') q.limit = () => Promise.resolve({ data: [{ created_at: new Date(NOW - 3600e3).toISOString() }], error: null }); return q; })(d.db.from.bind(d.db));
  const out = await A.run(d, { enabled: true, template: '' });
  assert.equal(out.asked[0].via.whatsapp, 'text');
  assert.deepEqual(sentButtons[0], ['Provide correct address', 'Cancel order']);
});

test('buttons: "Provide correct address" asks them to type it; "Cancel order" cancels the COD order', async () => {
  const { d, sent } = deps([thinOrder()]);
  await A.run(d, { enabled: true, template: 't' });
  const entry = await A.findOpen('9876543210', d);
  assert.ok(A.isOwnButton('Provide correct address') && A.isOwnButton('cancel order'));
  const r1 = await A.handleReply(d, 'Provide correct address', entry);
  assert.match(r1.reply, /type your full delivery address/);
  assert.ok(await A.findOpen('9876543210', d));
  const r2 = await A.handleReply(d, 'Cancel order', entry);
  assert.match(r2.reply, /has been cancelled/);
  assert.equal(sent.cancel.length, 1);
  assert.equal(await A.findOpen('9876543210', d), null);
  assert.equal((await A.heldOrders(d)).size, 0);
});

test('buttons: Cancel order on a parcel already booked on the XB panel goes to the team', async () => {
  const { d, sent } = deps([thinOrder()], { xbBooked: async () => true });
  await A.run(d, { enabled: true, template: 't' });
  const r = await A.handleReply(d, 'Cancel order', await A.findOpen('9876543210', d));
  assert.match(r.reply, /team will cancel/);
  assert.equal(sent.cancel.length, 0);
  assert.equal(sent.queue.length, 1);
});

test('asked by email only before the template existed: WhatsApp template sent once it does', async () => {
  const { d, sent } = deps([thinOrder()]);
  await A.run(d, { enabled: true, template: '' });
  assert.equal(sent.template.length, 0);
  const out = await A.run(d, { enabled: true, template: 'address_incomplete' });
  assert.equal(out.late_whatsapp[0].ok, true);
  await A.run(d, { enabled: true, template: 'address_incomplete' });
  assert.equal(sent.template.length, 1);
});

test('short: only a house number, under the courier\'s 5 characters', () => {
  for (const a of ['92, Pulwama, Jammu & Kashmir, 192123', '4-7, Hyderabad, Telangana, 500089', '4-, Mahabub Nagar, Telangana, 509001']) assert.equal(R.addressRisk(a, MODEL).risk, 'short', a);
  for (const a of ['B-12, Sector 5, Noida, Uttar Pradesh, 201301', '92 Main Road, Pulwama, Jammu & Kashmir, 192123', '480,Near gov high school saili kullian pathankot,Punjab, 145001']) assert.equal(R.addressRisk(a, MODEL).risk, null, a);
});

test('askNow: named orders, older ones and a paid one too; preview by default; once only', async () => {
  const old = new Date(NOW - 7 * 86400e3).toISOString();
  const orders = [
    thinOrder({ razorpay_order_id: 'IC-COD', created_at: old, customer_address: '92, Pulwama, Jammu & Kashmir, 192123' }),
    thinOrder({ id: 2, razorpay_order_id: 'IC-PAID', status: 'paid', razorpay_payment_id: 'pay_1', created_at: old, customer_phone: '919876500000', customer_address: '4-7, Hyderabad, Telangana, 500089' }),
    thinOrder({ id: 3, razorpay_order_id: 'IC-OK', customer_address: 'B-12, Sector 5, Noida, Uttar Pradesh, 201301' }),
    thinOrder({ id: 4, razorpay_order_id: 'IC-AWB', tracking_id: '1434' }),
  ];
  const { d, sent } = deps(orders);
  const ids = ['ic-cod', 'IC-PAID', 'IC-OK', 'IC-AWB', 'IC-NONE'];
  const dry = await A.askNow(d, ids, { template: 'address_incomplete' });
  assert.deepEqual(dry.would_ask.map((x) => x.order), ['IC-COD', 'IC-PAID']);
  assert.equal(sent.template.length + sent.email.length, 0);
  const out = await A.askNow(d, ids, { template: 'address_incomplete', dryRun: false });
  assert.deepEqual(out.asked.map((x) => x.order), ['IC-COD', 'IC-PAID']);
  assert.equal(out.skipped.length, 3);
  assert.equal(sent.template.length, 1);                              // the template says "will be cancelled": never to a paid order
  assert.equal(sent.email.length, 2);
  assert.match(sent.email[0].html, /will be cancelled/);
  assert.doesNotMatch(sent.email[1].html, /cancel/i);
  assert.deepEqual([...(await A.heldOrders(d))], ['IC-COD']);
  assert.equal((await A.askNow(d, ids, { template: 't', dryRun: false })).asked.length, 0);

  // The paid customer's reply is saved; their Cancel tap goes to the team.
  const entry = await A.findOpen('9876500000', d);
  assert.equal(entry.order, 'IC-PAID');
  assert.doesNotMatch(A.contextFor(entry), /cancelled if/);
  assert.match((await A.handleReply(d, 'Cancel order', entry)).reply, /Our team/);
  assert.equal(sent.cancel.length, 0);
  let saved = '';
  d.updateAddress = async (_o, a) => { saved = a; return true; };
  assert.equal((await A.handleReply(d, 'Flat 4-7, Sai Residency, Kondapur', entry)).handled, true);
  assert.equal(saved, 'Flat 4-7, Sai Residency, Kondapur, Hyderabad, Telangana, 500089');
});

// 25 Dec 2026: 11 orders 3 to 6 weeks old were asked by name; the run read only
// the last 14 days, so none would ever have been fixed or cancelled.
test('an old order asked by name is still followed up: cancelled when silent, kept when fixed', async () => {
  const old = new Date(NOW - 40 * 86400e3).toISOString();
  const silent = thinOrder({ razorpay_order_id: 'IC-SILENT', created_at: old });
  const answered = thinOrder({ id: 2, razorpay_order_id: 'IC-ANSWERED', customer_phone: '919876500002', created_at: old });
  const { d, sent } = deps([silent, answered]);
  await A.askNow(d, ['IC-SILENT', 'IC-ANSWERED'], { template: 'address_incomplete', dryRun: false });
  const all = d.db.from;
  d.db.from = (table) => {                       // honour the date filter and the id list
    const q = all(table), limit = q.limit; let recent = false, ids = null;
    q.gte = () => { recent = true; return q; };
    q.in = (k, v) => { if (k === 'razorpay_order_id') ids = v; return q; };
    q.limit = async () => { const r = await limit(); return table === 'orders' && !q._eq ? { ...r, data: recent ? [] : r.data.filter((o) => !ids || ids.includes(o.razorpay_order_id)) } : r; };
    return q;
  };
  answered.customer_address = 'Flat 4, Kharadi Road, Kharadi, Pune, Maharashtra, 411014';
  d.now = () => NOW + 2 * 3600e3;
  let out = await A.run(d, { enabled: true, template: 't' });
  assert.deepEqual([out.fixed.map((x) => x.order), out.waiting.map((x) => x.order), out.cancelled.length], [['IC-ANSWERED'], ['IC-SILENT'], 0]);
  delete d.openCache;
  d.now = () => NOW + 25 * 3600e3;
  out = await A.run(d, { enabled: true, template: 't' });
  assert.deepEqual(out.cancelled.map((x) => x.order), ['IC-SILENT']);
  assert.equal(sent.cancel.length, 1);
  assert.equal((await A.heldOrders(d)).size, 0);
});

test('several asked in one run are all held, even when the store serves a stale copy', async () => {
  const { d } = deps([thinOrder(), thinOrder({ id: 2, razorpay_order_id: 'IC-2', customer_phone: '919876500002' }), thinOrder({ id: 3, razorpay_order_id: 'IC-3', customer_phone: '919876500003' })]);
  const get = d.store.get.bind(d.store);
  let stale = true;
  d.store.get = async (k, o) => (k === 'open' && stale ? null : get(k, o));
  await A.run(d, { enabled: true, template: 't' });
  stale = false;
  assert.equal((await A.heldOrders(d)).size, 3);
});

test('reply: a question or chat is never saved as the address', async () => {
  for (const t of ['Is this trustworthy', 'Are you genuine seller', 'I already gave the address to you', 'My order of 2 books not received', 'okay thank you so much', 'Please deliver it soon bhai', 'I want to order another book']) assert.equal(A.readsLikeAddress(t), false, t);
  for (const t of ['House 12/34, Pincode 274502, Post Lar, Village ramnagar nai masjid', 'H.No 45, Gali No 3\nSangam Vihar near Hanuman Mandir', 'My address is H.No 4-12, Sai Colony, near temple', 'Narsingi traffic police station back side', 'Ramnagar, Post Lar, Salempur', '4-7/2 Srinivasa Residency Kondapur', 'flat 12 green towers baner']) assert.equal(A.readsLikeAddress(t), true, t);
  const { d } = deps([thinOrder()]);
  await A.run(d, { enabled: true, template: 't' });
  const entry = await A.findOpen('9876543210', d);
  let saved = null;
  d.updateAddress = async (_o, a) => { saved = a; return true; };
  assert.equal((await A.handleReply(d, 'Is this trustworthy', entry)).handled, false);
  assert.equal(saved, null);
  assert.equal((await A.findOpen('9876543210', d)).state, 'asked');
});

test('closed as fixed but incomplete again: waits again without another message', async () => {
  const o = thinOrder();
  const { d, sent } = deps([o]);
  await A.run(d, { enabled: true, template: 't' });
  const full = o.customer_address; o.customer_address = 'B-12, Sector 5, Noida, Uttar Pradesh, 201301';
  assert.equal((await A.run(d, { enabled: true, template: 't' })).fixed.length, 1);
  o.customer_address = full;
  const out = await A.run(d, { enabled: true, template: 't' });
  assert.equal(out.reopened.length, 1);
  assert.equal(sent.template.length, 1);
  assert.ok((await A.heldOrders(d)).has(o.razorpay_order_id));
  assert.equal((await A.run(d, { enabled: true, template: 't' })).waiting.length, 1);
});

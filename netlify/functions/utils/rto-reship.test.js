'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-service-key';
const reship = require('./rto-reship');
const rtoAsk = require('./rto-ask');

/** The rto-ask KV store. `backlog`: order numbers on hold (none by default). */
function fakeAsk(backlog = []) {
  const m = new Map([['_backlog', { at: 'x', ids: backlog }]]);
  return { m, get: async (k) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null), setJSON: async (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); } };
}

function order(over = {}) {
  return {
    id: 'uuid-1',
    razorpay_order_id: 'IC-20261020-AAAAA',
    razorpay_payment_id: 'OMO123',
    amount_paise: 49900,
    status: 'rto',
    created_at: new Date(Date.now() - 8 * 86400000).toISOString(),
    customer_name: 'Riya Sharma',
    customer_phone: '+91 98765 43210',
    customer_email: 'r@example.com',
    customer_address: '12 Lake Road, Kolkata, West Bengal - 700029',
    cart_items: [{ title: 'Some Book', qty: 1, price: 499 }],
    source: 'website',
    refund_id: null,
    refund_state: null,
    rto_offer_sent_at: null,
    rto_offer_state: null,
    ...over,
  };
}

/** supabase-js, as much as rto-reship uses. */
function fakeSupabase(rows) {
  const db = { orders: rows.map(r => ({ ...r })) };
  const inserted = [];
  function from(table) {
    const q = { op: 'select', filters: [], payload: null, single: false };
    const match = (r) => q.filters.every(([c, k, v]) =>
      k === 'eq' ? r[c] === v : k === 'is' ? (r[c] ?? null) === v : k === 'in' ? v.includes(r[c])
        : k === 'not' ? (r[c] ?? null) !== v : k === 'gte' ? String(r[c]) >= v : true);
    const run = () => {
      if (q.op === 'insert') {
        const row = { id: `uuid-${db[table].length + 1}`, ...q.payload };
        db[table].push(row); inserted.push(row);
        return { data: q.single ? row : [row], error: null };
      }
      const hit = db[table].filter(match);
      if (q.op === 'update') hit.forEach(r => Object.assign(r, q.payload));
      return { data: hit.map(r => ({ ...r })), error: null };
    };
    const api = {
      select() { return api; },
      eq(c, v) { q.filters.push([c, 'eq', v]); return api; },
      is(c, v) { q.filters.push([c, 'is', v]); return api; },
      in(c, v) { q.filters.push([c, 'in', v]); return api; },
      not(c, _op, v) { q.filters.push([c, 'not', v]); return api; },
      range() { return api; },
      gte(c, v) { q.filters.push([c, 'gte', v]); return api; },
      order() { return api; },
      limit() { return api; },
      single() { q.single = true; return api; },
      update(p) { q.op = 'update'; q.payload = p; return api; },
      insert(p) { q.op = 'insert'; q.payload = p; return api; },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
    };
    return api;
  }
  return { from, db, inserted };
}

const sendSpy = (ok = true) => {
  const calls = [];
  const fn = async (m) => { calls.push(m); return { ok }; };
  fn.calls = calls;
  return fn;
};

const T = 'rto_reship_offer';
const mail = (ok = true) => sendSpy(ok);

test('only prepaid RTO orders are asked, on WhatsApp and email, once', async () => {
  const supabase = fakeSupabase([
    order(),
    order({ id: 'cod', razorpay_order_id: 'IC-COD', razorpay_payment_id: null }),
    order({ id: 'pcod', razorpay_order_id: 'IC-PCOD', cart_items: [{ title: 'X', _payment: { mode: 'partial_cod' } }] }),
    order({ id: 'repl', razorpay_order_id: 'IC-R-20261020-BBBBB', source: 'replacement' }),
    order({ id: 'refunding', razorpay_order_id: 'IC-REF', refund_state: 'AUTO_CLAIMED' }),
    order({ id: 'late', razorpay_order_id: 'IC-LATE', late_cancel_at: 'x' }),
    order({ id: 'cancel', razorpay_order_id: 'IC-CANCEL', delivery_failed_choice: 'cancel' }),
    order({ id: 'never', razorpay_order_id: 'IC-NEVER', shipment_moved_at: null, rto_back_at: null }),
  ]);
  const send = sendSpy(); const sendEmail = mail(); const askStore = fakeAsk();
  const s = await reship.sendOffers({ supabase, send, sendEmail, askStore }, { template: T });
  assert.deepEqual(s.sent, [{ order_id: 'IC-20261020-AAAAA', channels: ['email', 'whatsapp'] }]);
  assert.equal(send.calls.length, 1);
  assert.equal(send.calls[0].template, T);
  // {{1}} first name, {{2}} order, {{3}} books, {{4}} the refund in words (₹499 − ₹154)
  assert.deepEqual(send.calls[0].params, ['Riya', 'IC-20261020-AAAAA', 'Some Book', '₹345 (₹499 paid, less ₹154 courier charges)']);
  assert.equal(sendEmail.calls[0].to, 'r@example.com');
  assert.match(sendEmail.calls[0].html, /\/rto-answer\/\?o=IC-20261020-AAAAA&amp;k=[\w-]+&amp;a=again/);
  assert.match(sendEmail.calls[0].html, /₹345/);
  const row = supabase.db.orders.find(r => r.id === 'uuid-1');
  assert.equal(row.rto_offer_state, 'sent');
  assert.ok(row.rto_offer_sent_at);

  const again = await reship.sendOffers({ supabase, send, sendEmail, askStore }, { template: T });
  assert.equal(again.sent.length, 0);
  assert.equal(send.calls.length + sendEmail.calls.length, 2);
});

test('two books or more: asked, but no figure is quoted (₹154 is for 500 g)', () => {
  const two = order({ cart_items: [{ title: 'A' }, { title: 'B' }] });
  assert.equal(reship.offerParams(two)[3], 'what you paid, less the courier charges');
  assert.doesNotMatch(reship.offerText(two) + reship.offerEmail(two).html, /₹/);
  assert.match(reship.offerText(two), /our team will arrange the refund/);
  assert.match(reship.offerParams(order({ amount_paise: 13900 }))[3], /^₹0 \(the ₹139 you paid is less than the ₹154/);
});

test('no WhatsApp template yet: the email goes; WhatsApp follows later and restarts the 48 hours', async () => {
  const supabase = fakeSupabase([order()]);
  const send = sendSpy(); const sendEmail = mail(); const sendButtons = sendSpy(); const askStore = fakeAsk();
  const t0 = Date.now();
  const deps = { supabase, send, sendEmail, askStore, lastInboundAt: async () => 0, now: () => t0,
    sendButtons: async (...a) => { sendButtons.calls.push(a); return { ok: true }; } };
  const s = await reship.sendOffers(deps, { template: '' });
  assert.deepEqual(s.sent[0].channels, ['email']);
  assert.equal(send.calls.length + sendButtons.calls.length, 0);
  // Silence after the email alone never refunds.
  const row = supabase.db.orders[0];
  const rec = await rtoAsk.getRecord(row.razorpay_order_id, { askStore });
  assert.match(reship.refundHold({ ...row, rto_back_at: new Date(t0).toISOString() }, t0 + 90 * 3600000, rec).reason, /WhatsApp not sent yet/);

  const t1 = t0 + 30 * 3600000;
  const later = await reship.sendOffers({ ...deps, now: () => t1 }, { template: T });
  assert.deepEqual(later.sent[0].channels, ['whatsapp']);
  assert.equal(sendEmail.calls.length, 1, 'the email is not repeated');
  assert.equal(supabase.db.orders[0].rto_offer_sent_at, new Date(t1).toISOString());
});

test('without a template, someone who wrote to us today gets the question with two buttons', async () => {
  const supabase = fakeSupabase([order()]);
  const calls = [];
  const s = await reship.sendOffers({ supabase, sendEmail: mail(), askStore: fakeAsk(), lastInboundAt: async () => Date.now() - 3600000,
    sendButtons: async (to, text, titles) => { calls.push({ to, text, titles }); return { ok: true }; } }, { template: '' });
  assert.deepEqual(s.sent[0].channels, ['email', 'whatsapp']);
  assert.deepEqual(calls[0].titles, ['Send it again', 'Cancel and refund']);
  for (const t of calls[0].titles) assert.ok(t.length <= 20, 'WhatsApp button limit');
  assert.equal(reship.decisionOf(calls[0].titles[0]), 'yes');
  assert.equal(reship.decisionOf(calls[0].titles[1]), 'no');
});

test('nothing reached them: the claim is released and they count as not asked', async () => {
  const supabase = fakeSupabase([order()]);
  const askStore = fakeAsk();
  const s = await reship.sendOffers({ supabase, send: sendSpy(false), sendEmail: mail(false), askStore }, { template: T });
  assert.equal(s.failed.length, 1);
  assert.equal(supabase.db.orders[0].rto_offer_sent_at, null);
  assert.equal(supabase.db.orders[0].rto_offer_state, null);
  assert.ok(rtoAsk.notFullyAsked(await rtoAsk.getRecord('IC-20261020-AAAAA', { askStore })));
});

test('opted out of WhatsApp: asked by email only, and that counts as fully asked', async () => {
  const supabase = fakeSupabase([order()]);
  const send = sendSpy(); const askStore = fakeAsk();
  await reship.sendOffers({ supabase, send, sendEmail: mail(), askStore, isOptedOut: async () => true }, { template: T });
  assert.equal(send.calls.length, 0);
  assert.equal(rtoAsk.notFullyAsked(await rtoAsk.getRecord('IC-20261020-AAAAA', { askStore })), '');
});

test('older returns are listed on the first run and left alone until released', async () => {
  const supabase = fakeSupabase([order()]);
  const askStore = fakeAsk(); askStore.m.clear();
  const send = sendSpy(); const deps = { supabase, send, sendEmail: mail(), askStore };
  const s = await reship.sendOffers(deps, { template: T });
  assert.deepEqual(s.on_hold, [{ order_id: 'IC-20261020-AAAAA' }]);
  assert.equal(send.calls.length, 0);
  // One that turns round afterwards is asked.
  supabase.db.orders.push(order({ id: 'new', razorpay_order_id: 'IC-NEW' }));
  assert.deepEqual((await reship.sendOffers(deps, { template: T })).sent.map((x) => x.order_id), ['IC-NEW']);
  assert.equal((await rtoAsk.releaseBacklog({ askStore })).released, 1);
  assert.deepEqual((await reship.sendOffers(deps, { template: T })).sent.map((x) => x.order_id), ['IC-20261020-AAAAA']);
});

test('released before the first run: the older returns are asked straight away', async () => {
  const supabase = fakeSupabase([order()]);
  const askStore = fakeAsk(); askStore.m.clear();
  assert.equal((await rtoAsk.releaseBacklog({ askStore })).released, 'all');
  const s = await reship.sendOffers({ supabase, send: sendSpy(), sendEmail: mail(), askStore }, { template: T });
  assert.equal(s.on_hold.length, 0);
  assert.equal(s.sent.length, 1);
});

test('a preview sends, claims and records nothing', async () => {
  const supabase = fakeSupabase([order()]);
  const askStore = fakeAsk(); const send = sendSpy(); const sendEmail = mail();
  const s = await reship.sendOffers({ supabase, send, sendEmail, askStore }, { template: T, dryRun: true });
  assert.deepEqual(s.would_send[0].channels, ['email', 'whatsapp (template)']);
  assert.equal(send.calls.length + sendEmail.calls.length, 0);
  assert.equal(askStore.m.size, 1);
  assert.equal(supabase.db.orders[0].rto_offer_state, null);
});

test('reading replies', () => {
  assert.equal(reship.decisionOf('Yes, send it again'), 'yes');
  assert.equal(reship.decisionOf('No, refund me'), 'no');
  assert.equal(reship.decisionOf('haan bhej do'), 'yes');
  assert.equal(reship.decisionOf('please refund'), 'no');
  assert.equal(reship.decisionOf('nahi chahiye'), 'no');
  assert.equal(reship.decisionOf('when will it come back?'), null);
  assert.equal(reship.decisionOf('cancel my order'), 'no');
  assert.equal(reship.decisionOf("I don't want it"), 'no');
  assert.equal(reship.decisionOf("don't cancel, send it again"), 'yes');
  assert.equal(reship.decisionOf('i want my book'), 'yes');
  // Not clear enough to move money or a parcel: a person or the AI answers.
  for (const t of ['why was it cancelled?', 'will i get a refund?', 'refund or send again?', "don't refund", 'who refused it']) assert.equal(reship.decisionOf(t), null, t);
  const a = reship.addressFrom('No. 4, 2nd Cross, Indiranagar, Bengaluru, Karnataka 560038, phone 9123456789');
  assert.equal(a.pincode, '560038');
  assert.equal(a.phone, '9123456789');
  assert.doesNotMatch(a.address, /9123456789/);
  assert.equal(reship.addressFrom('yes'), null);
});

const sent = (over = {}) => order({ rto_offer_sent_at: new Date().toISOString(), rto_offer_state: 'sent', ...over });

test('YES → confirm address → YES creates one free replacement, and the offer closes', async () => {
  const supabase = fakeSupabase([sent({ courier_name: 'Surface Xpressbees 0.5 K.G', tracking_id: '143449610000001' })]);
  const alerts = [];
  const deps = { supabase, askStore: fakeAsk(), ownerAlert: async (t) => alerts.push(t) };

  const r1 = await reship.handleOfferReply(deps, '919876543210', 'Yes, send it again');
  assert.equal(r1.handled, true);
  assert.match(r1.reply, /12 Lake Road/);
  assert.equal(supabase.db.orders[0].rto_offer_state, 'confirm_address');

  const r2 = await reship.handleOfferReply(deps, '919876543210', 'yes');
  assert.equal(r2.handled, true);
  assert.match(r2.replacement_id, /^IC-R-\d{8}-[A-Z0-9]{5}$/);
  assert.equal(supabase.inserted.length, 1);
  const repl = supabase.inserted[0];
  assert.equal(repl.source, 'replacement');
  assert.equal(repl.status, 'replacement_pending');
  assert.equal(repl.amount_paise, 0);
  assert.equal(repl.shipment_payment_type, 'prepaid');
  assert.equal(repl.cart_items[0]._replacement.original_order_id, 'IC-20261020-AAAAA');
  assert.equal(repl.customer_address, '12 Lake Road, Kolkata, West Bengal - 700029');
  assert.deepEqual(repl.cart_items[0]._replacement.avoid_couriers, ['xpressbees'], 'never the courier that returned it');
  const orig = supabase.db.orders.find(r => r.id === 'uuid-1');
  assert.equal(orig.rto_offer_state, 'reship');
  assert.equal(orig.rto_reship_order_id, r2.replacement_id);
  assert.equal(alerts.length, 1);

  // A second YES finds no open offer and creates nothing.
  const r3 = await reship.handleOfferReply(deps, '919876543210', 'yes');
  assert.equal(r3.handled, false);
  assert.equal(supabase.inserted.length, 1);
});

test('a new address in chat is used for the re-shipment', async () => {
  const supabase = fakeSupabase([sent({ rto_offer_state: 'confirm_address' })]);
  const deps = { supabase, askStore: fakeAsk() };
  const r = await reship.handleOfferReply(deps, '9876543210', 'Flat 3B, Sunrise Apts, MG Road, Pune, Maharashtra 411001 mobile 9988776655');
  assert.equal(r.handled, true);
  assert.match(r.reply, /411001/);
  assert.match(r.reply, /9988776655/);
  await reship.handleOfferReply(deps, '9876543210', 'YES');
  assert.match(supabase.inserted[0].customer_address, /Pune/);
  assert.equal(supabase.inserted[0].customer_phone, '9988776655');
});

test('NO records the refund choice; other questions go to the AI', async () => {
  const supabase = fakeSupabase([sent()]);
  const q = await reship.handleOfferReply({ supabase }, '9876543210', 'why did it come back?');
  assert.equal(q.handled, false);
  const r = await reship.handleOfferReply({ supabase, askStore: fakeAsk() }, '9876543210', 'No, refund me');
  assert.equal(r.handled, true);
  assert.match(r.reply, /₹345/);
  assert.equal(supabase.db.orders[0].rto_offer_state, 'refund');
  assert.equal(supabase.inserted.length, 0);
});

test('a refund already started closes the offer', async () => {
  const supabase = fakeSupabase([sent({ refund_state: 'AUTO_CLAIMED' })]);
  const r = await reship.handleOfferReply({ supabase }, '9876543210', 'yes');
  assert.equal(r.handled, false);
  assert.equal(supabase.inserted.length, 0);
});

test('YES, then silence about the address for a day: sent to the address shown', async () => {
  const at = Date.now();
  const supabase = fakeSupabase([sent({ rto_offer_state: 'confirm_address', rto_offer_updated_at: new Date(at).toISOString(), courier_name: 'DTDC Surface' })]);
  const deps = { supabase, askStore: fakeAsk(), send: sendSpy(), sendEmail: mail() };
  await reship.sendOffers({ ...deps, now: () => at + 23 * 3600000 }, { template: T });
  assert.equal(supabase.inserted.length, 0);
  const s = await reship.sendOffers({ ...deps, now: () => at + 25 * 3600000 }, { template: T });
  assert.equal(s.reshipped.length, 1);
  assert.deepEqual(supabase.inserted[0].cart_items[0]._replacement.avoid_couriers, ['dtdc']);
  assert.equal(supabase.db.orders[0].rto_offer_state, 'reship');
});

test('"no" to the address asks for the right one instead of cancelling', async () => {
  const supabase = fakeSupabase([sent({ rto_offer_state: 'confirm_address' })]);
  const deps = { supabase, askStore: fakeAsk() };
  const r = await reship.handleOfferReply(deps, '9876543210', 'no');
  assert.match(r.reply, /correct full address/);
  assert.equal(supabase.db.orders[0].rto_offer_state, 'confirm_address');
  await reship.handleOfferReply(deps, '9876543210', 'refund');
  assert.equal(supabase.db.orders[0].rto_offer_state, 'refund');
});

test('a parcel re-delivered meanwhile cannot be re-shipped by a late answer', async () => {
  const supabase = fakeSupabase([sent({ status: 'delivered' })]);
  const out = await reship.chooseAgain({ supabase, askStore: fakeAsk() }, sent());
  assert.equal(out.ok, false);
  assert.equal(supabase.inserted.length, 0);
});

test('refund hold: never unasked; 48 h of silence after the question and the return, whichever is later', () => {
  const now = Date.parse('2026-10-25T10:00:00Z');
  const asked = { email_at: 'x', wa_at: 'x' };
  const h = (o, rec = asked) => reship.refundHold(o, now, rec);
  assert.match(h(order(), null).reason, /not been asked/);
  assert.equal(h(order({ delivery_failed_choice: 'cancel' }), null).hold, false);              // said cancel already
  assert.equal(h(sent({ rto_offer_state: 'refund' }), null).why, 'chose');
  assert.equal(h(sent({ rto_offer_state: 'reship', rto_reship_order_id: 'IC-R-1' })).hold, true); // got the books
  assert.equal(h(sent({ rto_offer_state: 'reshipping' })).hold, true);
  assert.equal(h(sent({ rto_offer_state: 'confirm_address', rto_back_at: '2026-10-01T00:00:00Z' })).hold, true); // said yes
  const old = '2026-10-20T10:00:00Z';
  assert.equal(h(sent({ rto_offer_sent_at: old })).markBack, true);
  assert.equal(h(sent({ rto_offer_sent_at: old, rto_back_at: '2026-10-24T10:00:00Z' })).hold, true);
  const due = sent({ rto_offer_sent_at: old, rto_back_at: '2026-10-23T09:59:00Z' });
  assert.equal(h(due).why, 'silent');
  assert.equal(h(due, null).hold, true, 'no record of asking');
  assert.equal(h(due, { email_at: 'x' }).hold, true, 'email only');
  // Back for weeks, asked yesterday: the 48 hours run from the question.
  assert.equal(h(sent({ rto_offer_sent_at: '2026-10-24T10:00:00Z', rto_back_at: '2026-10-01T00:00:00Z' })).hold, true);
});

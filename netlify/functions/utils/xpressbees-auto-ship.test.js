const test = require('node:test');
const assert = require('node:assert/strict');
const w = require('./xpressbees-wallet');
const auto = require('../xpressbees-auto-ship').lib;

// ── recharge amount ─────────────────────────────────────────────────────────

test('enough in the wallet: no recharge', () => {
  assert.deepEqual(w.rechargeAmount({ freight: 1000, balance: 1500 }), { amount: 0, need: 0, reason: 'enough' });
  assert.equal(w.rechargeAmount({ freight: 1300, balance: 1500 }).amount, 0);   // exactly freight + ₹200
});

test('a shortfall is topped up with the ₹200 buffer, at least the ₹1,000 remittance minimum', () => {
  assert.deepEqual(w.rechargeAmount({ freight: 5000, balance: 1000, due: 20000 }), { amount: 4200, need: 4200, reason: 'shortfall' });
  assert.deepEqual(w.rechargeAmount({ freight: 1000, balance: 1000, due: 20000 }), { amount: 1000, need: 200, reason: 'shortfall' });
  assert.equal(w.rechargeAmount({ freight: 1000.4, balance: 0 }).amount, 1201);   // rounded up, no due known
});

test('never more than the COD remittance due, and nothing when the due is under ₹1,000', () => {
  assert.deepEqual(w.rechargeAmount({ freight: 9000, balance: 0, due: 3500.7 }), { amount: 3500, need: 9200, reason: 'capped_by_remittance' });
  assert.deepEqual(w.rechargeAmount({ freight: 9000, balance: 0, due: 800 }), { amount: 0, need: 9200, reason: 'remittance_too_low' });
});

test('wallet calls read the panel answers', async () => {
  const call = async (path, opts = {}) => ({
    '/wallet/headerbalance': { httpStatus: 200, data: { data: { balance: '512.50' } } },
    '/billing/total-remittance-due': { httpStatus: 200, data: { data: { amount: '18000' } } },
    '/recharge/remittance/preview': { httpStatus: 200, data: { status: true, code: 200, data: { requested_amount: 1000, remittance_amount: 1180, selected_awb_count: 3, awbs: [] } } },
    '/recharge/remittance': { httpStatus: 200, data: { status: true, data: 'Wallet recharged' } },
  }[path]);
  assert.equal(await w.balance(call), 512.5);
  assert.equal(await w.remittanceDue(call), 18000);
  const pv = await w.rechargePreview(call, 1000);
  assert.equal(pv.ok, true); assert.equal(pv.credit, 1000); assert.equal(pv.awbs, 3); assert.equal(pv.message, '');
  assert.deepEqual(await w.recharge(call, 1000), { ok: true, message: 'Wallet recharged' });
  await assert.rejects(w.balance(async () => ({ httpStatus: 500, data: null, raw: 'down' })), /Could not read the XpressBees wallet/);
});

// ── fund ────────────────────────────────────────────────────────────────────

function fakeWallet({ balance = 100, due = 10000, previewOk = true, rechargeOk = true, after = null } = {}) {
  const calls = [];
  let reads = 0;
  return {
    calls,
    w: {
      ...w,
      balance: async () => { calls.push('balance'); reads += 1; return reads > 1 && after != null ? after : balance; },
      remittanceDue: async () => { calls.push('due'); return due; },
      rechargePreview: async (_c, amt) => { calls.push(`preview ${amt}`); return { ok: previewOk, credit: amt, message: previewOk ? '' : 'no' }; },
      recharge: async (_c, amt) => { calls.push(`recharge ${amt}`); return { ok: rechargeOk, message: rechargeOk ? 'done' : 'timed out after 45s' }; },
    },
  };
}

test('fund: a dry run previews the recharge and never recharges', async () => {
  const f = fakeWallet();
  const out = await auto.fund({ freight: 2000, dryRun: true }, { wallet: f.w, call: () => {} });
  assert.deepEqual(f.calls, ['balance', 'due', 'preview 2100']);
  assert.equal(out.amount, 2100); assert.equal(out.recharged, undefined);
});

test('fund: a real run recharges once; a timeout that still landed counts as recharged', async () => {
  const f = fakeWallet({ rechargeOk: false, after: 2200 });
  const out = await auto.fund({ freight: 2000, dryRun: false }, { wallet: f.w, call: () => {} });
  assert.deepEqual(f.calls, ['balance', 'due', 'preview 2100', 'recharge 2100', 'balance']);
  assert.equal(out.recharged, true); assert.equal(out.error, undefined);
  const g = fakeWallet({ rechargeOk: false, after: 100 });
  const bad = await auto.fund({ freight: 2000, dryRun: false }, { wallet: g.w, call: () => {} });
  assert.equal(bad.recharged, false); assert.match(bad.error, /Recharge from COD remittance failed/);
});

test('fund: a refused preview stops before any recharge', async () => {
  const f = fakeWallet({ previewOk: false });
  const out = await auto.fund({ freight: 2000, dryRun: false }, { wallet: f.w, call: () => {} });
  assert.ok(!f.calls.some((c) => c.startsWith('recharge')));
  assert.match(out.error, /refused the recharge preview/);
});

// ── the whole run, step by step ─────────────────────────────────────────────

function harness({ dryRun = false, ids, quote, book, fundOut } = {}) {
  const log = [];
  const store = { p: [], r: [] };
  const io = {
    processOrders: async (list, opts) => {
      log.push(`${opts.dry_run ? 'price' : 'book'} ${list.join(',')}`);
      if (!opts.dry_run) assert.equal(opts.panel_ship, true);
      return opts.dry_run ? quote(list) : book(list);
    },
    save: async () => {},
    savePreview: async (n, r) => { store.p[n] = r; },
    loadPreviews: async () => store.p.filter(Boolean),
    saveBook: async (n, r) => { store.r[n] = r; },
  };
  const deps = {
    clear: async ({ dryRun: d }) => { log.push(`clear dry=${d}`); return { ok: true, dry_run: d, cleared: 2, to_cancel: 2 }; },
    candidates: async () => { log.push('list'); return { ids, held: [{ order_id: 'H1', kind: 'preorder', reason: 'pre-order' }] }; },
    fund: async ({ freight, dryRun: d }) => { log.push(`fund ${freight} dry=${d}`); return fundOut || { amount: 1000, recharged: !d, balance: 0, freight, buffer: 200, dry_run: d }; },
    pushNp: async (list, { dryRun: d }) => { log.push(`np ${list.join(',')} dry=${d}`); return d ? { would_push: list.length } : { pushed: list.length }; },
    recover: async (list) => { log.push(`verify ${list.join(',')}`); return { results: [] }; },
  };
  return {
    log, store,
    async run() {
      let job = { mode: 'auto', phase: 'clear', dry_run: dryRun, order_ids: [], cursor: 0, chunks: 0, attempts: 0, auto: {} };
      for (let i = 0; i < 200; i++) {
        const out = await auto.step(job, io, deps);
        job = out.job;
        if (out.done) return job;
      }
      throw new Error('run never ended');
    },
  };
}

const ids40 = Array.from({ length: 40 }, (_, i) => `O${i + 1}`);
const quote = (list) => ({
  booked: list.filter((id) => !['O3', 'O7', 'O35'].includes(id)).map((id) => ({ order_id: id, courier_charges: 50 })),
  failed: [
    ...list.filter((id) => id === 'O3').map((id) => ({ order_id: id, kind: 'pincode', title: 'XpressBees does not deliver to this pincode' })),
    ...list.filter((id) => id === 'O35').map((id) => ({ order_id: id, kind: 'no_service' })),
    ...list.filter((id) => id === 'O7').map((id) => ({ order_id: id, kind: 'phone', title: 'Bad phone' })),
  ],
  skipped: [],
});
const bookAll = (list) => ({ booked: list.map((id) => ({ order_id: id, awb: 'A' + id, courier_charges: 50 })), failed: [], skipped: [] });

test('real run: clear → list → price (Surface 0.5 kg) → fund → book → NimbusPost, in that order', async () => {
  const h = harness({ ids: ids40, quote, book: bookAll });
  const job = await h.run();
  const kinds = h.log.map((l) => l.split(' ')[0]);
  assert.deepEqual(kinds, ['clear', 'list', 'price', 'price', 'fund', 'book', 'book', 'book', 'book', 'np']);
  assert.equal(h.log[4], 'fund 1850 dry=false');                 // 37 serviceable × ₹50
  assert.equal(job.order_ids.length, 37);
  assert.ok(!job.order_ids.includes('O3') && !job.order_ids.includes('O7') && !job.order_ids.includes('O35'));
  assert.equal(h.log.at(-1), 'np O3,O35 dry=false');               // unserviceable only; the bad phone is the owner's
  assert.equal(job.auto.serviceable, 37); assert.equal(job.auto.unserviceable, 2); assert.equal(job.auto.other_failed, 1);
  assert.equal(job.auto.np.pushed, 2);
});

test('dry run: clears nothing, books nothing, pushes nothing', async () => {
  const h = harness({ dryRun: true, ids: ids40, quote, book: () => { throw new Error('must not book'); } });
  const job = await h.run();
  assert.deepEqual(h.log.map((l) => l.split(' ')[0]), ['clear', 'list', 'price', 'price', 'fund', 'np']);
  assert.ok(h.log.includes('clear dry=true')); assert.ok(h.log.includes('fund 1850 dry=true'));
  assert.equal(h.log.at(-1), 'np O3,O35 dry=true');
  assert.equal(job.auto.np.would_push, 2);
  const lines = auto.summaryLines({ ...job, booked: [] });
  assert.match(lines[3], /dry run, nothing booked/);
  assert.match(lines[4], /would push 2/);
});

test('an empty wallet stops the booking, the NimbusPost push still runs', async () => {
  let n = 0;
  const book = (list) => (++n === 2
    ? { booked: [], failed: list.map((id) => ({ order_id: id, kind: 'wallet' })), skipped: [] }
    : bookAll(list));
  const h = harness({ ids: ids40, quote, book });
  const job = await h.run();
  assert.equal(job.stop_reason, 'wallet');
  assert.equal(h.log.filter((l) => l.startsWith('book')).length, 2);
  assert.equal(h.log.at(-1), 'np O3,O35 dry=false');
});

test('nothing to ship: the run ends after the list, no wallet call', async () => {
  const h = harness({ ids: [], quote, book: bookAll });
  const job = await h.run();
  assert.deepEqual(h.log, ['clear dry=false', 'list']);
  assert.equal(job.phase, 'done');
});

test('an interrupted recharge is never retried', async () => {
  const h = harness({ ids: ['O1'], quote, book: bookAll });
  const job = { mode: 'auto', phase: 'fund', dry_run: false, fund_started: true, book_ids: ['O1'], np_ids: [], auto: { freight: 50 } };
  const deps = { fund: async () => { throw new Error('must not recharge again'); } };
  const out = await auto.step(job, {}, deps);
  assert.equal(out.job.auto.fund.interrupted, true);
  assert.equal(out.job.phase, 'book');                              // still books what the wallet covers
  assert.ok(h);
});

test('tally keeps unserviceable apart from address/phone problems', () => {
  const t = auto.tally([
    { booked: [{ order_id: 'A', courier_charges: 41.5 }, { order_id: 'B', courier_charges: 41.5 }], failed: [{ order_id: 'C', kind: 'pincode' }], skipped: [{ order_id: 'D' }] },
    { booked: [], failed: [{ order_id: 'E', kind: 'address', title: 'Bad address' }, { order_id: 'F', kind: 'no_service' }], skipped: [] },
  ]);
  assert.deepEqual(t.book_ids, ['A', 'B']);
  assert.deepEqual(t.np_ids, ['C', 'F']);
  assert.equal(t.counts.freight, 83); assert.equal(t.counts.other_failed, 1); assert.equal(t.counts.already, 1);
  assert.equal(t.counts.no_pincode, 1); assert.equal(t.counts.no_surface, 1);
});

// ── shipping a row the Sales Channel already put in the panel ───────────────

const ps = require('./xpressbees-panel-ship');

function panel({ rows, ship }) {
  const calls = [];
  const call = async (path, opts = {}) => {
    calls.push(`${opts.method || 'GET'} ${path}${opts.body ? ' ' + JSON.stringify(opts.body) : ''}`);
    if (path.startsWith('/order/list')) return { httpStatus: 200, data: { data: { records: rows } } };
    if (path.startsWith('/warehouse/list')) return { httpStatus: 200, data: { data: { records: [{ id: 262955, is_default: '0' }, { id: 283067, is_default: '1' }] } } };
    if (path === '/ship/api/ship') return typeof ship === 'function' ? ship(opts.body) : ship;
    throw new Error('unexpected ' + path);
  };
  return { call, calls };
}

test('panel ship: exact Pending row, default warehouse, Surface 0.5 kg, AWB back', async () => {
  ps._reset();
  const p = panel({
    rows: [{ id: 1, order_id: 'IC-20261116-YAFIGX', fulfillment_status: 'new', awb_numbers: '' },
      { id: 81010172, order_id: 'IC-20261116-YAFIG', fulfillment_status: 'new', awb_numbers: '' }],
    ship: { httpStatus: 200, data: { status: true, data: { status: 'booked', awb_number: 143449612000001, courier_name: 'Surface Xpressbees 0.5 K.G' } } },
  });
  const r = await ps.shipPendingRow(p.call, 'IC-20261116-YAFIG', '1');
  assert.deepEqual(r, { awb_number: '143449612000001', courier_name: 'Surface Xpressbees 0.5 K.G', panel_id: 81010172, auto_pickup: true });
  assert.match(p.calls[0], /order_ids=IC-20261116-YAFIG&fulfillment=new/);
  const ship = p.calls.find((c) => c.startsWith('POST /ship/api/ship'));
  const body = JSON.parse(ship.slice('POST /ship/api/ship '.length));
  assert.deepEqual(body.order_id, [81010172]);
  assert.equal(body.pickup_warehouse_id, 283067); assert.equal(body.courier_id, 1); assert.equal(body.queue, '0');
  assert.equal(body.request_auto_pickup, 'yes', 'pickup is requested, so the AWB does not wait in Ready to Ship');
});

test('panel ship: refused with auto pickup and nothing created -> one retry the old way', async () => {
  ps._reset();
  const rows = [{ id: 5, order_id: 'IC-A', fulfillment_status: 'new', awb_numbers: '' }];
  const p = panel({ rows, ship: (b) => (b.request_auto_pickup === 'yes'
    ? { httpStatus: 200, data: { status: false, message: 'auto pickup not allowed' } }
    : { httpStatus: 200, data: { status: true, data: { status: 'booked', awb_number: 143449612000002 } } }) });
  const base = p.call;
  const call = async (path, o) => (path.startsWith('/shipment/list') ? { httpStatus: 200, data: { data: { records: [] } } } : base(path, o));
  const r = await ps.shipPendingRow(call, 'IC-A', 1, { wait: async () => {} });
  assert.equal(r.awb_number, '143449612000002'); assert.equal(r.auto_pickup, false);
  assert.equal(p.calls.filter((c) => c.startsWith('POST /ship/api/ship')).length, 2);
  // no retry when the row is no longer a clean Pending row
  ps._reset();
  let n = 0;
  const q = panel({ rows, ship: () => ({ httpStatus: 200, data: { status: false, message: 'auto pickup not allowed' } }) });
  const call2 = async (path, o) => {
    if (path.startsWith('/shipment/list')) return { httpStatus: 200, data: { data: { records: [] } } };
    if (path.startsWith('/order/list') && (n += 1) > 1) return { httpStatus: 200, data: { data: { records: [{ ...rows[0], awb_numbers: '1434' }] } } };
    return q.call(path, o);
  };
  await assert.rejects(ps.shipPendingRow(call2, 'IC-A', 1, { wait: async () => {} }), /auto pickup not allowed/);
  assert.equal(q.calls.filter((c) => c.startsWith('POST /ship/api/ship')).length, 1);
});

test('panel ship: never ships a row that is gone, already has an AWB, or is not Pending', async () => {
  for (const rows of [[], [{ id: 5, order_id: 'IC-A', fulfillment_status: 'new', awb_numbers: '1434' }], [{ id: 5, order_id: 'IC-A', fulfillment_status: 'cancelled', awb_numbers: '' }]]) {
    ps._reset();
    const p = panel({ rows, ship: { httpStatus: 200, data: { status: true, data: { awb_number: 1 } } } });
    await assert.rejects(ps.shipPendingRow(p.call, 'IC-A', 1));
    assert.ok(!p.calls.some((c) => c.startsWith('POST')));
  }
});

test('panel ship: a refusal or a timeout with no shipment behind it is an error', async () => {
  ps._reset();
  const rows = [{ id: 5, order_id: 'IC-A', fulfillment_status: 'new', awb_numbers: '' }];
  const noWait = { wait: async () => {} };
  const withList = (p, recs) => { const base = p.call; return async (path, o) => (path.startsWith('/shipment/list') ? { httpStatus: 200, data: { data: { records: recs } } } : base(path, o)); };
  const refused = panel({ rows, ship: { httpStatus: 200, data: { status: false, message: 'Insufficient wallet balance' } } });
  await assert.rejects(ps.shipPendingRow(withList(refused, []), 'IC-A', 1, noWait), /Insufficient wallet balance/);
  const slow = panel({ rows, ship: { httpStatus: 599, data: null, raw: 'timed out' } });
  await assert.rejects(ps.shipPendingRow(withList(slow, []), 'IC-A', 1, noWait), /may still appear/);
  // "Shipment not found" while XpressBees did create it: the AWB is recovered.
  ps._reset();
  const odd = panel({ rows, ship: { httpStatus: 200, data: { status: false, message: 'Shipment not found' } } });
  const r = await ps.shipPendingRow(withList(odd, [{ order_number: 'IC-AB', awb_number: '1' }, { order_number: 'IC-A', awb_number: '143449611997394', courier_name: 'Surface Xpressbees 0.5 K.G', ship_status: 'booked' }]), 'IC-A', 1, noWait);
  assert.equal(r.awb_number, '143449611997394'); assert.equal(r.recovered, true);
  // a cancelled shipment is not taken as booked
  ps._reset();
  await assert.rejects(ps.shipPendingRow(withList(odd, [{ order_number: 'IC-A', awb_number: '9', ship_status: 'cancelled' }]), 'IC-A', 1, noWait), /Shipment not found/);
});

test('NimbusPost push: counts come from the push reply summary', async () => {
  const npHandler = async (ev) => {
    assert.equal(JSON.parse(ev.body).xb_unserviceable, true);
    return { statusCode: 200, body: JSON.stringify({ summary: { pushed: 3, skipped: 1, failed: 1, errors: ['IC-X: bad'], booked_elsewhere: ['IC-Y: has AWB'], blocked: ['IC-Y: has AWB'], held_preorders: [] }, errors: ['IC-X: bad'] }) };
  };
  const r = await auto.pushNp(['IC-A', 'IC-B', 'IC-C', 'IC-D', 'IC-X', 'IC-Y'], { dryRun: false }, { npHandler });
  assert.deepEqual(r, { pushed: 3, skipped: 1, not_pushed: ['IC-Y: has AWB'], errors: ['IC-X: bad'] });
});

test('a booking refused for the pincode joins the NimbusPost push; reasons are grouped', async () => {
  const book = (list) => ({
    booked: list.filter((id) => !['O5', 'O6', 'O8', 'O9'].includes(id)).map((id) => ({ order_id: id, awb: 'A' + id })),
    failed: [
      ...list.filter((id) => id === 'O5').map((id) => ({ order_id: id, kind: 'pincode', title: 'XpressBees does not deliver to this pincode' })),
      ...list.filter((id) => id === 'O6').map((id) => ({ order_id: id, kind: 'other', error: 'XpressBees panel Ship failed: Shipment not found' })),
      ...list.filter((id) => id === 'O8').map((id) => ({ order_id: id, kind: 'capacity', error: 'XpressBees panel Ship failed: Capacity exceeded for today. Please try again later' })),
      ...list.filter((id) => id === 'O9').map((id) => ({ order_id: id, kind: 'returned_courier', error: 'XpressBees already returned it once' })),
    ],
    skipped: [],
  });
  const h = harness({ ids: ids40, quote, book });
  const job = await h.run();
  assert.equal(h.log.at(-2), 'np O3,O35,O5,O8,O9 dry=false');   // O8: full for the day (24 Dec); O9: XpressBees returned it before (29 Dec)
  assert.equal(h.log.at(-1), 'verify O6');
  assert.equal(job.auto.late_unserviceable, 3);
  assert.equal(auto.failReasons([{ kind: 'pincode' }, { kind: 'pincode' }, { kind: 'other', error: 'XpressBees panel Ship failed: Shipment not found' }, { kind: 'address', title: 'Bad address' }]),
    '2 XpressBees does not deliver there (→ NimbusPost); 1 Shipment not found; 1 Bad address');
});

test('panel Ship errors are re-checked a few minutes later; late AWBs are saved', async () => {
  const book = (list) => ({
    booked: list.filter((id) => id !== 'O8' && id !== 'O9').map((id) => ({ order_id: id, awb: 'A' + id })),
    failed: [
      ...list.filter((id) => id === 'O8').map((id) => ({ order_id: id, kind: 'other', error: 'XpressBees panel Ship failed: Shipment not found' })),
      ...list.filter((id) => id === 'O9').map((id) => ({ order_id: id, kind: 'address', error: 'XpressBees booking failed: Consignee Address is required' })),
    ],
    skipped: [],
  });
  const h = harness({ ids: ids40, quote, book });
  let job = { mode: 'auto', phase: 'clear', dry_run: false, order_ids: [], cursor: 0, chunks: 0, attempts: 0, auto: {} };
  const io = { processOrders: async (l, o) => (o.dry_run ? quote(l) : book(l)), save: async () => {}, savePreview: async (n, r) => { h.store.p[n] = r; }, loadPreviews: async () => h.store.p.filter(Boolean), saveBook: async () => {} };
  const asked = [];
  const deps = {
    clear: async () => ({ ok: true }), candidates: async () => ({ ids: ids40, held: [] }),
    fund: async () => ({ amount: 0, reason: 'enough', balance: 9999 }), pushNp: async (l) => ({ pushed: l.length }),
    recover: async (ids) => { asked.push(...ids); return { results: [{ order_id: 'O8', ok: true, awb: '1434', notified: true }] }; },
  };
  let delay = 0;
  for (let i = 0; i < 100; i++) {
    const out = await auto.step(job, io, deps);
    job = out.job;
    if (out.delay) delay = out.delay;
    if (out.done) break;
  }
  // Counted from book_done_at with the real clock, so a millisecond or two may have passed.
  assert.ok(delay <= auto.VERIFY_DELAY && delay > auto.VERIFY_DELAY - 2000, `delay ${delay}`);
  assert.deepEqual(asked, ['O8']);                       // the address problem is not re-checked
  assert.deepEqual(job.auto.recovered, [{ order_id: 'O8', awb: '1434', notified: true }]);
  assert.match(auto.summaryLines({ ...job, booked: [], failed: [] }).at(-1), /1<\/b> had shipped after all/);
});

// ── a real admin run before 9 PM IST skips that night's scheduled run ───────

test('manual real run before 9 PM IST skips tonight only; after 9 PM it skips nothing', () => {
  const at = (iso) => Date.parse(iso);
  const morning = auto.manualMark(at('2026-12-03T05:30:00Z'));            // 11:00 IST
  assert.equal(morning.day, '2026-12-03');
  assert.equal(auto.skipScheduled(morning, at('2026-12-03T15:30:00Z')), true);    // 9 PM same day
  assert.equal(auto.skipScheduled(morning, at('2026-12-04T15:30:00Z')), false);   // next day runs
  assert.equal(auto.manualMark(at('2026-12-03T15:31:00Z')), null);        // 9:01 PM IST: too late to matter
  const lateNight = auto.manualMark(at('2026-12-03T18:45:00Z'));          // 00:15 IST on the 4th
  assert.equal(lateNight.day, '2026-12-04');
  assert.equal(auto.skipScheduled(lateNight, at('2026-12-04T15:30:00Z')), true);
  assert.equal(auto.skipScheduled(null), false);
});

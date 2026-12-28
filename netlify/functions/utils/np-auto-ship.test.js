const test = require('node:test');
const assert = require('node:assert/strict');
const np = require('./np-auto-ship');
const auto = require('../xpressbees-auto-ship').lib;

const [DT, DTDC, EKART, SFX, DTS] = np.PREFERRED;
const avail = (...cs) => cs.map((c, i) => ({ courierId: c.id, courierName: c.name, result: { totalPaise: 5000 + i * 1000 } }));

test('couriers are tried Delhivery Surface DT, DTDC Surface, Ekart, Shadowfax, DT Stressed; others ignored', () => {
  const r = np.rankCouriers([{ courierId: 'x', courierName: 'Bluedart Brand' }, { courierId: 'y', courierName: 'Delhivery Surface DT 5 Kg' }, ...avail(DTS, SFX, EKART, DTDC, DT)]);
  assert.deepEqual(r.map((c) => c.key), ['dt', 'dtdc', 'ekart', 'sfx', 'dts']);
  assert.deepEqual(np.rankCouriers([{ courierCode: 'delhivery-370', courierName: 'Delhivery Surface DT_Stressed' }]).map((c) => c.key), ['dts']);
  // Shadowfax-Surface 1 K.G is a different courier and is not used.
  assert.deepEqual(np.rankCouriers([{ courierId: '6a0d96ef27ad772d357b22d6', courierCode: 'shadowfax-1-kg-245', courierName: 'Shadowfax-Surface 1 K.G' }]), []);
  assert.deepEqual(np.rankCouriers(avail(SFX)).map((c) => c.name), ['Shadowfax']);
  assert.deepEqual(np.rankCouriers([{ courierCode: 'ekart-15', courierName: 'Ekart' }]).map((c) => c.key), ['ekart']);
  assert.deepEqual(np.rankCouriers([{ courierName: 'Bluedart Brand' }]), []);
  assert.equal(np.grams(0.5), 500);
  assert.equal(np.grams(750), 750);
  assert.equal(np.grams(null), 500);
  assert.equal(np.freightOf([{ couriers: [{ paise: 10000 }] }, { couriers: [{ paise: 5000 }] }]), 177);   // ₹150 + 18% GST
});

function fakeCall(routes) {
  const calls = [];
  const call = async (path, opts = {}) => {
    calls.push({ path, method: opts.method || 'GET', body: opts.body, headers: opts.headers });
    const h = routes[`${opts.method || 'GET'} ${path.split('?')[0]}`];
    return typeof h === 'function' ? h(opts, calls) : (h || { httpStatus: 404, data: null, raw: 'no route' });
  };
  return { call, calls };
}
const ok = (data) => ({ httpStatus: 200, data: { success: true, data } });

test('fund: enough means no recharge; a shortfall recharges it + ₹200 from COD remittance', async () => {
  let bal = 300;
  const f = fakeCall({
    'GET /v2/wallet/balance': () => ok({ usable_balance: bal }),
    'GET /finance/api/v1/remittance/recharge/available': ok({ availableAmount: '76655.00' }),
    'POST /finance/api/v1/remittance/recharge': (o) => { bal += Number(o.body.amount); return ok({ creditedAmount: o.body.amount, remittanceNumber: 'R1' }); },
  });
  const enough = await np.fundNp(f.call, { freight: 50, dryRun: false });
  assert.equal(enough.amount, 0);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);
  const dry = await np.fundNp(f.call, { freight: 5000, dryRun: true });
  assert.equal(dry.amount, 4900);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);           // dry run never recharges
  const real = await np.fundNp(f.call, { freight: 5000, dryRun: false, uuid: 'k1' });
  assert.equal(real.recharged, true);
  assert.equal(real.amount, 4900);
  assert.equal(real.balance_after, 5200);
  const post = f.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, { amount: '4900' });
  assert.equal(post.headers['Idempotency-Key'], 'k1');
  const again = await np.fundNp(f.call, { freight: 99999, dryRun: false, interrupted: true });
  assert.equal(again.interrupted, true);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 1);           // never repeated
});

test('fund: capped by the remittance available; raised to NimbusPost\'s minimum when refused below it', async () => {
  const f = fakeCall({
    'GET /v2/wallet/balance': ok({ usable_balance: 0 }),
    'GET /finance/api/v1/remittance/recharge/available': ok({ availableAmount: '3000' }),
    'POST /finance/api/v1/remittance/recharge': (o) => (Number(o.body.amount) < 500
      ? { httpStatus: 422, data: { success: false, error: { code: 'RECHARGE_BELOW_MINIMUM', details: { minimumPaise: 50000 } } } }
      : ok({ creditedAmount: o.body.amount })),
  });
  const capped = await np.fundNp(f.call, { freight: 9000, dryRun: true });
  assert.equal(capped.amount, 3000);
  assert.equal(capped.reason, 'capped_by_remittance');
  const min = await np.fundNp(f.call, { freight: 100, dryRun: false });
  assert.equal(min.amount, 500);
  assert.equal(min.raised_to_minimum, true);
  assert.equal(min.recharged, true);
});

test('book: a refusal moves on to the next courier; the AWB is saved; an empty wallet stops the rest', async () => {
  const f = fakeCall({
    'POST /v2/shipments/book': (o) => {
      if (o.body.order_id === 'np3') return { httpStatus: 402, data: { success: false, error: { detail: 'Insufficient wallet balance' } } };
      if (o.body.courier_id === DT.id) return { httpStatus: 422, data: { success: false, error: { detail: 'Pincode not serviceable' } } };
      return ok({ awb: 'AWB-' + o.body.order_id, courier_name: 'DTDC Surface', price: { total: 61 } });
    },
  });
  const saved = [];
  const rows = [
    { np_id: 'np1', order_id: 'IC-1', couriers: np.rankCouriers(avail(DT, DTDC)) },
    { np_id: 'np3', order_id: 'IC-3', couriers: np.rankCouriers(avail(DT)) },
    { np_id: 'np4', order_id: 'IC-4', couriers: np.rankCouriers(avail(DTDC)) },
  ];
  const r = await np.bookChunk({ call: f.call, supabase: null }, rows, { sleep: async () => {}, saveAwb: async (s, x) => { saved.push(x); return { ok: true, notified: true }; } });
  assert.deepEqual(r.booked.map((b) => [b.order_id, b.key, b.fallback]), [['IC-1', 'dtdc', 1]]);
  assert.deepEqual(saved, [{ order_id: 'IC-1', awb: 'AWB-np1', courier: 'DTDC Surface', tracking_url: '' }]);
  assert.equal(r.stop, 'wallet');
  assert.deepEqual(r.failed.map((x) => [x.order_id, x.kind]), [['IC-3', 'wallet'], ['IC-4', 'not_sent']]);
  assert.equal(f.calls.filter((c) => c.body && c.body.order_id === 'np4').length, 0);
});

test('list: only our unshipped, not-held orders, one NimbusPost copy each, booking guard honoured', async () => {
  const row = (id, num, extra = {}) => ({ order_id: id, order_number: num, status_tab: 'new', payment_mode: 'COD', total_amount: 499, shipping_address: { pincode: 110001 }, package: { weight: 0.5 }, ...extra });
  const rows = [row('a', 'IC-1'), row('b', 'IC-1-c'), row('c', 'IC-2'), row('d', 'IC-3'), row('e', 'IC-4', { shipment: { awb: 'X' } }), row('f', 'IC-5', { status_tab: 'ready_to_ship' }), row('g', 'IC-6')];
  const supabase = { from: () => ({ select: () => ({ in: async (_c, ids) => ({ data: ids.map((x) => ({ razorpay_order_id: x, id: x })), error: null }) }) }) };
  const r = await np.listShippable({ call: null, supabase }, {
    listOrders: async () => rows,
    listCandidates: async () => ({ ready: ['IC-1', 'IC-3', 'IC-4', 'IC-5', 'IC-6'].map((order_id) => ({ order_id })) }),
    guard: async () => (o) => (o.razorpay_order_id === 'IC-6' ? { reason: 'booked on the XpressBees panel' } : null),
  });
  assert.deepEqual(r.list.map((x) => [x.np_id, x.order_id, x.pay, x.g, x.pin]), [['a', 'IC-1', 'cod', 500, '110001'], ['d', 'IC-3', 'cod', 500, '110001']]);
  assert.deepEqual(r.skipped.duplicate, ['IC-1-c']);
  assert.deepEqual(r.skipped.not_ready, ['IC-2']);
  assert.equal(r.skipped.blocked.length, 1);
  assert.equal(r.new_in_np, 5);
});

test('list: a courier-cancelled order\'s old New draft is fetched by number, outside the 7-day window', async () => {
  const row = (id, num) => ({ order_id: id, order_number: num, status_tab: 'new', payment_mode: 'COD', total_amount: 499, shipping_address: { pincode: 343029 }, package: { weight: 0.5 } });
  const supabase = { from: () => ({ select: () => ({ in: async (_c, ids) => ({ data: ids.map((x) => ({ razorpay_order_id: x, id: x })), error: null }) }) }) };
  const asked = [];
  const r = await np.listShippable({ call: null, supabase }, {
    listOrders: async (_call, params) => { asked.push(params); return params.order_number ? [row('old', 'IC-20261114-XTYZS')] : [row('n', 'IC-NEW')]; },
    listCandidates: async () => ({ ready: [{ order_id: 'IC-NEW' }, { order_id: 'IC-20261114-XTYZS', reship: true }, { order_id: 'IC-20261101-PREXX', late_preorder: true }] }),
  });
  assert.ok(asked[1].order_number.split(',').includes('IC-20261101-PREXX'), 'an old pre-order is asked for by number too');
  assert.deepEqual(r.list.map((x) => x.order_id).sort(), ['IC-20261114-XTYZS', 'IC-NEW']);
  for (const x of ['', '-c', '-c3', '-C']) assert.ok(asked[1].order_number.split(',').includes('IC-20261114-XTYZS' + x), x);   // the search is case-sensitive
});

function npStub(log, { fail, wallet = 'ok' } = {}) {
  return {
    ...np,
    ctx: () => ({ call: null, supabase: null }),
    listDeps: {},
    listShippable: async () => { log.push('np list'); if (fail) throw new Error('NimbusPost down'); return { new_in_np: 3, list: [{ np_id: 'n1', order_id: 'IC-1' }, { np_id: 'n2', order_id: 'IC-2' }, { np_id: 'n3', order_id: 'IC-3' }], skipped: { not_ready: [], duplicate: [], blocked: [] } }; },
    pickupPincode: async () => '110006',
    quoteChunk: async (_c, rows) => { log.push(`np quote ${rows.length}`); return rows.map((r) => (r.order_id === 'IC-3' ? { ...r, none: true } : { ...r, couriers: np.rankCouriers(avail(DT, EKART)) })); },
    fundNp: async (_c, { freight, dryRun, interrupted }) => { log.push(`np fund ${freight} dry=${dryRun} int=${interrupted}`); return { freight, buffer: 200, balance: 100, amount: freight + 100, recharged: !dryRun, balance_after: freight + 200 }; },
    bookChunk: async (_c, rows) => { log.push(`np book ${rows[0].order_id}`); return wallet === 'stop' && rows[0].order_id === 'IC-1' ? { booked: [], failed: [{ order_id: 'IC-1', kind: 'wallet' }], stop: 'wallet' } : { booked: rows.map((r) => ({ order_id: r.order_id, awb: 'A', key: 'dt', saved: true, notified: true, fallback: 0 })), failed: [], stop: '' }; },
  };
}

async function runAuto({ dryRun = false, np: stub, recheck = false }) {
  const log = [];
  let job = { mode: 'auto', phase: 'clear', dry_run: dryRun, order_ids: [], cursor: 0, chunks: 0, attempts: 0, auto: {}, started_at: 1 };
  const io = { processOrders: async (l) => ({ booked: [], failed: recheck ? [{ order_id: l[0], kind: 'other', error: 'XpressBees panel Ship failed: Shipment not found' }] : [], skipped: [] }), save: async () => {}, savePreview: async () => {}, loadPreviews: async () => [{ booked: [{ order_id: 'X1', price: 40 }], failed: [], skipped: [] }], saveBook: async () => {} };
  const deps = {
    clear: async () => ({ ok: true }), candidates: async () => ({ ids: ['X1'], held: [] }),
    fund: async () => ({ amount: 0, reason: 'enough', balance: 999 }), pushNp: async (l) => ({ pushed: l.length }),
    recover: async (ids) => { log.push(`verify ${ids}`); return { results: [] }; },
    np: stub(log), sleep: async () => {},
  };
  const delays = [];
  for (let i = 0; i < 100; i++) {
    const out = await auto.step(job, io, deps);
    job = out.job;
    delays.push([job.phase, out.delay || 0]);
    if (out.done) return { job, log, delays };
  }
  throw new Error('never ended');
}

test('auto-ship goes on to NimbusPost: list, price, recharge, book DT first', async () => {
  const { job, log } = await runAuto({ np: (l) => npStub(l) });
  assert.deepEqual(log, ['np list', 'np quote 3', 'np fund 118 dry=false int=false', 'np book IC-1', 'np book IC-2']);
  assert.equal(job.auto.npb.booked.length, 2);
  const lines = auto.summaryLines(job);
  assert.ok(lines.some((l) => /NimbusPost: 3 order\(s\) waiting in New, <b>3<\/b> ready/.test(l) && /not served by DT\/DTDC\/Ekart\/Shadowfax\/DT Stressed/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /NimbusPost booked <b>2<\/b> \(Delhivery Surface DT 2\)/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /<b>recharged<\/b> ₹218 from COD remittance/.test(l)), lines.join('\n'));
});

test('dry run prices and works out the recharge but books nothing on NimbusPost', async () => {
  const { job, log } = await runAuto({ dryRun: true, np: (l) => npStub(l) });
  assert.deepEqual(log, ['np list', 'np quote 3', 'np fund 118 dry=true int=false']);
  assert.ok(auto.summaryLines(job).some((l) => /would recharge/.test(l)));
});

test('an empty NimbusPost wallet stops its booking; a NimbusPost failure never loses the late-AWB re-check', async () => {
  const stop = await runAuto({ np: (l) => npStub(l, { wallet: 'stop' }) });
  assert.deepEqual(stop.log.filter((x) => x.startsWith('np book')), ['np book IC-1']);
  assert.match(auto.summaryLines(stop.job).join('\n'), /stopped, the NimbusPost wallet ran out \(1 not sent\)/);
  const down = await runAuto({ np: (l) => npStub(l, { fail: true }), recheck: true });
  assert.deepEqual(down.log, ['np list', 'verify X1']);
  assert.match(down.job.auto.np_error, /NimbusPost down/);
  assert.match(auto.summaryLines(down.job).join('\n'), /NimbusPost shipping: .*NimbusPost down/);
});

test('Amazon channel orders: listed from 8 Dec IST without our order/guard, priced and booked without Ekart, nothing saved here', async () => {
  const row = (id, num, extra = {}) => ({ order_id: id, order_number: num, status_tab: 'new', payment_mode: 'Prepaid', total_amount: 399, order_date: '2026-12-09T05:00:00Z', shipping_address: { pincode: 560001 }, package: { weight: 0.4 }, ...extra });
  const rows = [
    row('m1', '403-1234567-1234567', { channel_type: 'amazon' }),
    row('m2', '171-7654321-7654321'),                                             // Amazon number, channel unnamed
    row('m3', '402-1111111-2222222', { channel_type: 'amazon', order_date: '2026-12-07T10:00:00Z' }),   // before 8 Dec IST
    row('m4', '405-9999999-9999999', { channel_type: 'amazon', shipment: { awb: 'X' } }),
  ];
  const supabase = { from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) };
  const r = await np.listShippable({ call: null, supabase }, { listOrders: async () => rows, listCandidates: async () => ({ ready: [] }), guard: async () => () => ({ reason: 'never asked' }) });
  assert.deepEqual(r.list.map((x) => [x.np_id, x.amazon]), [['m1', true], ['m2', true]]);
  assert.equal(r.amazon, 2);
  assert.deepEqual(r.skipped.amazon_before, ['402-1111111-2222222']);
  assert.equal(np.isAmazonRow({ order_number: 'IC-20261209-ABCDE', channel_type: 'manual' }), false);

  // Ekart is never offered to an Amazon order, even when it is the only courier.
  assert.deepEqual(np.rankCouriers(avail(DT, DTDC, EKART, SFX), { amazon: true }).map((c) => c.key), ['dt', 'dtdc', 'sfx']);
  assert.deepEqual(np.rankCouriers(avail(EKART), { amazon: true }), []);
  assert.deepEqual(np.rankCouriers(avail(EKART)).map((c) => c.key), ['ekart']);    // our own orders keep Ekart

  // Booking skips Ekart even from an old quote and saves nothing on our side.
  const booked = [];
  const f = fakeCall({ 'POST /v2/shipments/book': (o) => { booked.push(o.body.courier_id); return o.body.courier_id === SFX.id ? ok({ awb: 'S1', courier_name: 'Shadowfax' }) : { httpStatus: 422, data: { message: 'not serviceable' } }; } });
  let saves = 0;
  const b = await np.bookChunk({ call: f.call, supabase: null }, [{ np_id: 'm1', order_id: '403-1234567-1234567', amazon: true, couriers: [{ key: 'ekart', id: EKART.id }, { key: 'sfx', id: SFX.id, name: 'Shadowfax' }] }], { sleep: async () => {}, saveAwb: async () => { saves += 1; return { ok: true }; } });
  assert.deepEqual(booked, [SFX.id]);
  assert.equal(saves, 0);
  assert.deepEqual(b.booked.map((x) => [x.awb, x.key, x.amazon]), [['S1', 'sfx', true]]);
});

test('saving an AWB marks the shipped message as sent, and unmarks it when nothing went out', async () => {
  const run = async (sent, row = {}) => {
    const writes = [];
    const order = { id: 'u1', razorpay_order_id: 'IC-1', status: 'paid', customer_phone: '9000000000', ...row };
    const q = (u) => { const r = { data: u && u.tracking_id ? [{ id: 'u1' }] : u ? null : [order], error: null };
      const c = { eq: () => c, in: () => c, is: () => c, limit: () => c, select: () => c, then: (f) => Promise.resolve(r).then(f) }; return c; };
    const supabase = { from: () => ({ select: () => q(null), update: (u) => { writes.push(u); return q(u); } }) };
    let sends = 0;
    const out = await np.saveAwb(supabase, { order_id: 'IC-1', awb: 'A1', courier: 'DTDC Surface', tracking_url: 'https://t/A1' }, { sendShippedNotification: async () => { sends += 1; return sent; } });
    return { out, sends, marks: writes.filter((w) => 'shipped_notified_at' in w).map((w) => !!w.shipped_notified_at) };
  };
  assert.deepEqual(await run({ whatsapp: { ok: true }, email: { ok: false } }), { out: { ok: true, notified: true }, sends: 1, marks: [true] });
  assert.deepEqual(await run({ whatsapp: { ok: false }, email: { ok: false } }), { out: { ok: true, notified: false }, sends: 1, marks: [true, false] });
  // Re-booked after a courier cancellation: the old mark does not stop the new tracking number.
  assert.equal((await run({ whatsapp: { ok: true } }, { shipped_notified_at: '2026-12-01T00:00:00Z' })).sends, 1);
});

// Our own rows, as shipNamed reads them.
const ourOrders = (rows) => ({ from: () => ({ select: () => ({ in: async (c, ids) => ({ data: rows.filter((r) => ids.includes(r[c])), error: null }) }) }) });
const resend = (id, ...avoid) => ({ razorpay_order_id: id, cart_items: [{ title: 'X', _replacement: { avoid_couriers: avoid } }] });

test('shipNamed: books only the named New rows (DT first, DTDC on refusal), reports booked/missing, never recharges', async () => {
  const row = (num, pin, extra = {}) => ({ order_id: 'np-' + num, order_number: num, status_tab: 'new', payment_mode: 'COD', total_amount: 579, shipping_address: { pincode: pin }, package: { weight: 0.5 }, ...extra });
  const listed = [];
  const f = fakeCall({
    'GET /v2/warehouses': ok({ items: [{ is_primary: true, address: { pincode: '110002' } }] }),
    'POST /v2/serviceability': (o) => ok({ available: o.body.deliveryPincode === '999999' ? [] : avail(DT, DTDC) }),
    'POST /v2/shipments/book': (o) => o.body.order_id === 'np-IC-20261208-BBBBB' && o.body.courier_id === DT.id
      ? { httpStatus: 400, data: { success: false, error: { message: 'pincode not serviceable' } } }
      : ok({ awb: 'AWB-' + o.body.order_id, courier_name: o.body.courier_id === DT.id ? 'Delhivery Surface DT' : 'DTDC Surface' }),
    'POST /finance/api/v1/remittance/recharge': () => { throw new Error('must never recharge'); },
  });
  const saved = [];
  const out = await np.shipNamed({ call: f.call, supabase: ourOrders([]) }, ['ic-20261208-aaaaa', 'IC-20261208-BBBBB', 'IC-20261208-CCCCC', 'IC-20261208-DDDDD', 'IC-20261208-EEEEE'], {
    sleep: async () => {},
    listOrders: async (call, params) => { listed.push(params.order_number); return [
      row('IC-20261208-AAAAA', '400008'), row('IC-20261208-BBBBB', '700046'), row('IC-20261208-CCCCC', '999999'),
      row('IC-20261208-EEEEE', '110001', { shipment: { awb: 'OLD1' } }), row('IC-20261208-ZZZZZ', '110001'),
    ]; },
    saveAwb: async (sb, a) => { saved.push(a); return { ok: true, notified: true }; },
  });
  assert.ok(listed[0].split(',').includes('IC-20261208-AAAAA-c') && listed[0].split(',').includes('IC-20261208-AAAAA-C'));                  // pushed suffixes looked up too
  assert.deepEqual(out.booked.map((b) => [b.order_id, b.awb, b.key]), [['IC-20261208-AAAAA', 'AWB-np-IC-20261208-AAAAA', 'dt'], ['IC-20261208-BBBBB', 'AWB-np-IC-20261208-BBBBB', 'dtdc']]);
  assert.deepEqual(saved.map((s) => s.order_id), ['IC-20261208-AAAAA', 'IC-20261208-BBBBB']);
  assert.deepEqual(out.failed.map((x) => [x.order_id, x.kind]), [['IC-20261208-CCCCC', 'no_service']]);
  assert.deepEqual(out.missing, ['IC-20261208-DDDDD']);                              // not in New: never booked blind
  assert.deepEqual(out.booked_already, [{ order_id: 'IC-20261208-EEEEE', awb: 'OLD1' }]);
  assert.equal(f.calls.filter((c) => c.path.includes('recharge')).length, 0);
});

// ── A parcel that came back goes with another courier (owner, 29 Dec 2026) ──
test('the courier that returned it is left out, under every one of its services', () => {
  const all = avail(DT, DTDC, EKART, SFX, DTS);
  const names = (avoid) => np.rankCouriers(all, { avoid }).map((c) => c.id);
  assert.deepEqual(names([]), [DT.id, DTDC.id, EKART.id, SFX.id, DTS.id]);
  assert.deepEqual(names(['delhivery']), [DTDC.id, EKART.id, SFX.id], 'Surface DT and DT Stressed are both Delhivery');
  assert.deepEqual(names(['dtdc', 'xpressbees']), [DT.id, EKART.id, SFX.id, DTS.id]);
});

test('shipNamed never books it with the courier that returned it, and says so when nobody else can', async () => {
  const row = (num, pin) => ({ order_id: 'np-' + num, order_number: num, status_tab: 'new', payment_mode: 'prepaid', total_amount: 499, shipping_address: { pincode: pin }, package: { weight: 0.5 } });
  const f = fakeCall({
    'GET /v2/warehouses': ok({ items: [{ is_primary: true, address: { pincode: '110002' } }] }),
    'POST /v2/serviceability': (o) => ok({ available: o.body.deliveryPincode === '700046' ? avail(DT, DTS) : avail(DT, DTDC) }),
    'POST /v2/shipments/book': (o) => ok({ awb: 'AWB-' + o.body.order_id, courier_name: o.body.courier_id === DTDC.id ? 'DTDC Surface' : 'Delhivery Surface DT' }),
  });
  const out = await np.shipNamed({ call: f.call, supabase: ourOrders([resend('IC-R-20261229-AAAAA', 'delhivery'), resend('IC-R-20261229-BBBBB', 'delhivery')]) },
    ['IC-R-20261229-AAAAA', 'IC-R-20261229-BBBBB'], {
      sleep: async () => {}, saveAwb: async () => ({ ok: true, notified: true }),
      listOrders: async () => [row('IC-R-20261229-AAAAA', '400008'), row('IC-R-20261229-BBBBB', '700046')],
    });
  assert.deepEqual(out.booked.map((b) => [b.order_id, b.key]), [['IC-R-20261229-AAAAA', 'dtdc']]);
  assert.deepEqual(f.calls.filter((c) => c.path.includes('book')).length, 1);
  assert.equal(out.failed[0].order_id, 'IC-R-20261229-BBBBB');
  assert.match(out.failed[0].error, /Delhivery already returned/);
});

test('shipNamed books nothing when our orders cannot be read', async () => {
  const f = fakeCall({ 'GET /v2/warehouses': ok({ items: [{ is_primary: true, address: { pincode: '110002' } }] }) });
  const down = { from: () => ({ select: () => ({ in: async () => ({ data: null, error: { message: 'timeout' } }) }) }) };
  await assert.rejects(np.shipNamed({ call: f.call, supabase: down }, ['IC-R-20261229-AAAAA'], {
    sleep: async () => {},
    listOrders: async () => [{ order_id: 'np-1', order_number: 'IC-R-20261229-AAAAA', status_tab: 'new', payment_mode: 'prepaid', total_amount: 499, shipping_address: { pincode: '400008' }, package: { weight: 0.5 } }],
  }), /orders lookup failed/);
});

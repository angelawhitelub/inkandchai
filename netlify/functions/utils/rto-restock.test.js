const test = require('node:test');
const assert = require('node:assert/strict');
const restock = require('./rto-restock');

function memStore(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; }, async setJSON(k, v) { m.set(k, JSON.stringify(v)); } };
}
function fakeDb(rows) {
  const updates = [];
  return {
    updates,
    from: () => {
      const q = {};
      const api = {
        select: () => api, or: () => api, gte: () => api, order: () => api, eq: (c, v) => { q.id = v; return api; }, is: () => api,
        range: async (from, to) => ({ data: rows.slice(from, to + 1), error: null }),
        update: (p) => { q.update = p; return api; },
        then: (res, rej) => { updates.push({ id: q.id, ...q.update }); return Promise.resolve({ error: null }).then(res, rej); },
      };
      return api;
    },
  };
}
const order = (id, extra = {}) => ({ id: 'u' + id, razorpay_order_id: id, status: 'rto', created_at: '2026-11-20T00:00:00Z', tracking_id: '1434496100' + id.slice(-2), courier_name: 'Xpressbees', rto_back_at: null, cart_items: [{ title: 'Ikigai', qty: 2 }, { title: 'Atomic Habits' }], ...extra });
const XB_BACK = { history: [{ status_code: 'RT-DL', message: 'RTO Delivered', event_time: '2026-11-30 10:00' }] };
const XB_WAY = { history: [{ status_code: 'RT-IT', message: 'RTO In Transit' }] };

test('first run only records parcels already back; later returns go on the shelf once', async () => {
  const store = memStore({ 'warehouse:inventory': { items: { ikigai: { title: 'Ikigai', qty: 1 } } } });
  const back = new Set(['IC-01']);
  const xbTrack = async (awb) => (back.has('IC-' + awb.slice(-2)) ? { ...XB_BACK, awb_number: awb } : { ...XB_WAY, awb_number: awb });
  const rows = [order('IC-01'), order('IC-02')];
  const db = fakeDb(rows);
  let now = Date.parse('2026-11-30T10:00:00Z');
  const r1 = await restock.run({ supabase: db, store, xbTrack, npTrackMany: async () => new Map(), now });
  assert.equal(r1.baseline, true);
  assert.deepEqual(r1.baseline_recorded, ['IC-01']);
  assert.equal(r1.added.length, 0);
  assert.equal((await store.get('warehouse:inventory')).items.ikigai.qty, 1);        // untouched

  back.add('IC-02');
  now += 4 * 3600e3;                                                                 // past the re-check window
  const r2 = await restock.run({ supabase: db, store, xbTrack, npTrackMany: async () => new Map(), now });
  assert.equal(r2.baseline, false);
  assert.deepEqual(r2.added.map((a) => a.order_id), ['IC-02']);
  const inv = (await store.get('warehouse:inventory')).items;
  assert.equal(inv.ikigai.qty, 3);
  assert.equal(inv[Object.keys(inv).find((k) => /atomic/.test(k))].qty, 1);
  assert.ok(db.updates.some((u) => u.id === 'uIC-02' && u.rto_back_at));

  now += 4 * 3600e3;
  const r3 = await restock.run({ supabase: db, store, xbTrack, npTrackMany: async () => new Map(), now });
  assert.equal(r3.added.length, 0);                                                  // never twice
  assert.equal((await store.get('warehouse:inventory')).items.ikigai.qty, 3);

  const listed = await restock.list(store);
  assert.deepEqual(listed.rows.map((x) => [x.order_id, !!x.stocked_at]).sort(), [['IC-01', false], ['IC-02', true]]);
  const s = await restock.stockOne(store, 'IC-01');
  assert.equal(s.books, 7);                                                          // 4 on the shelf + 2 Ikigai + 1 Atomic Habits
  assert.equal((await restock.stockOne(store, 'IC-01')).already, true);
});

test('"rto" alone is not back: a parcel still on its way waits; an rto_back_at stamp counts without asking', async () => {
  const store = memStore({ 'warehouse:rto-returns': { orders: {}, checked: {}, baseline_at: '2026-11-01T00:00:00Z' } });
  let asked = 0;
  const xbTrack = async (awb) => { asked += 1; return { ...XB_WAY, awb_number: awb }; };
  const rows = [order('IC-11'), order('IC-12', { status: 'refunded', rto_back_at: '2026-11-30T08:00:00Z' })];
  const now = Date.parse('2026-11-30T10:00:00Z');
  const r = await restock.run({ supabase: fakeDb(rows), store, xbTrack, npTrackMany: async () => new Map(), now });
  assert.deepEqual(r.added.map((a) => a.order_id), ['IC-12']);
  assert.equal(r.waiting, 1);
  assert.equal(asked, 1);
  const again = await restock.run({ supabase: fakeDb(rows), store, xbTrack, npTrackMany: async () => new Map(), now: now + 60e3 });
  assert.equal(asked, 1);                                                            // re-asked only after 3 h
  assert.equal(again.added.length, 0);
});

test('a dry run changes nothing', async () => {
  const store = memStore({ 'warehouse:rto-returns': { orders: {}, checked: {}, baseline_at: '2026-11-01T00:00:00Z' } });
  const db = fakeDb([order('IC-21', { rto_back_at: '2026-11-30T08:00:00Z' })]);
  const r = await restock.run({ supabase: db, store, xbTrack: async () => XB_BACK, npTrackMany: async () => new Map(), dryRun: true });
  assert.equal(r.added.length, 1);
  assert.equal(store.m.has('warehouse:inventory'), false);
  assert.deepEqual((await store.get('warehouse:rto-returns')).orders, {});
});

test('shelf covers: catalogue first, then a recent order line, cached; a miss is remembered', async () => {
  const { coverMap } = require('./warehouse-covers');
  const store = memStore();
  let catalogueAsks = 0, orderAsks = 0;
  const supabase = {
    from: (t) => {
      const api = {
        select: () => api, gte: () => api, order: () => api,
        in: async (_c, titles) => { catalogueAsks += 1; return { data: titles.filter((x) => x === 'Ikigai').map((title) => ({ title, image_url: '/images/ikigai.webp' })) }; },
        range: async () => { orderAsks += 1; return { data: [{ cart_items: [{ title: 'Atomic Habits', img: 'https://cdn.example/ah.jpg' }] }] }; },
      };
      return api;
    },
  };
  const m = await coverMap(['Ikigai', 'Atomic Habits', 'Unknown Book'], { supabase, store, now: Date.parse('2026-11-30T12:00:00Z'), findBookCover: async () => '' });
  assert.deepEqual(m, { Ikigai: 'https://inkandchai.in/images/ikigai.webp', 'Atomic Habits': 'https://cdn.example/ah.jpg' });
  const again = await coverMap(['Ikigai', 'Atomic Habits', 'Unknown Book'], { supabase, store, now: Date.parse('2026-11-30T13:00:00Z'), findBookCover: async () => '' });
  assert.deepEqual(again, m);
  assert.equal(catalogueAsks, 1);                     // all cached, the miss included
  assert.equal(orderAsks, 1);
});

const quiet = { npTrackMany: async () => new Map(), xbTrack: async () => { throw new Error('not asked'); } };
const copies = async (store) => Object.values(((await store.get('warehouse:inventory')) || { items: {} }).items).reduce((n, i) => n + i.qty, 0);

test('more than 1,500 returns in the window: each is added once, however often it runs', async () => {
  const start = Date.parse('2026-12-01T00:00:00Z');
  const rows = Array.from({ length: 2000 }, (_, i) => order('IC-A' + String(i).padStart(4, '0'), { rto_back_at: new Date(start + i * 60e3).toISOString(), cart_items: [{ title: 'Ikigai', qty: 1 }] }));
  const store = memStore({ 'warehouse:rto-returns': { orders: {}, checked: {}, baseline_at: '2026-11-29T00:00:00Z', updated_at: '2026-11-30T00:00:00Z' } });
  for (let h = 0; h < 4; h++) await restock.run({ ...quiet, supabase: fakeDb(rows), store, now: start + (48 + h) * 3600e3 });
  assert.equal(await copies(store), 2000);
  assert.equal(Object.keys((await store.get('warehouse:rto-returns')).orders).length, 2000);
});

test('first run on the old log: a return it lost is remembered, not added again; one that came during downtime is added', async () => {
  const now = Date.parse('2026-12-26T14:00:00Z');
  const log = { orders: {}, checked: {}, baseline_at: '2026-11-29T21:00:00Z', updated_at: '2026-12-26T13:00:00Z' };
  const rows = [
    order('IC-OLD01', { rto_back_at: '2026-12-02T15:00:00Z' }),                     // handled weeks ago
    order('IC-BASE1', { rto_back_at: '2026-11-29T21:00:40Z' }),                     // back before this started
    order('IC-NEW01', { rto_back_at: '2026-12-26T13:20:00Z' }),
  ];
  const store = memStore({ 'warehouse:rto-returns': log });
  const r = await restock.run({ ...quiet, supabase: fakeDb(rows), store, now });
  assert.deepEqual(r.added.map((a) => a.order_id), ['IC-NEW01']);
  assert.deepEqual(r.remembered, ['IC-OLD01', 'IC-BASE1']);
  assert.equal(await copies(store), 3);
  const { orders } = await store.get('warehouse:rto-returns');
  assert.ok(orders['IC-OLD01'].stocked_at);
  assert.equal(orders['IC-BASE1'].stocked_at, null);
  assert.equal(orders['IC-BASE1'].baseline, true);

  // From then on the log alone decides: a return the courier dates hours back is still new to us.
  const late = order('IC-LATE1', { rto_back_at: '2026-12-26T04:00:00Z' });
  const n = await restock.run({ ...quiet, supabase: fakeDb([...rows, late]), store, now: now + 3600e3 });
  assert.deepEqual(n.added.map((a) => a.order_id), ['IC-LATE1']);
  assert.deepEqual(n.remembered, []);

  const down = memStore({ 'warehouse:rto-returns': { ...log, updated_at: '2026-12-20T00:00:00Z' } });
  const d = await restock.run({ ...quiet, supabase: fakeDb([order('IC-GAP01', { rto_back_at: '2026-12-22T00:00:00Z' })]), store: down, now });
  assert.deepEqual(d.added.map((a) => a.order_id), ['IC-GAP01']);
});

test('entries leave the log only after their order has left the query window', () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  const at = (days) => new Date(now - days * 86400e3).toISOString();
  const out = restock.prune({ orders: { a: { back_seen_at: at(restock.DAYS) }, b: { back_seen_at: at(restock.DAYS + 6) } }, checked: {} }, now);
  assert.deepEqual(Object.keys(out.orders), ['a']);
});

test('a failed read stops the run instead of wiping the shelf', async () => {
  const store = memStore({ 'warehouse:inventory': { items: { x: { title: 'X', qty: 5 } } }, 'warehouse:rto-returns': { orders: {}, checked: {}, baseline_at: '2026-11-01T00:00:00Z' } });
  const get = store.get;
  for (const bad of ['warehouse:inventory', 'warehouse:rto-returns']) {
    store.get = async (k) => { if (k === bad) throw new Error('KV down'); return get(k); };
    await assert.rejects(restock.run({ ...quiet, supabase: fakeDb([order('IC-31', { rto_back_at: '2026-11-30T08:00:00Z' })]), store }), /KV down/);
  }
  store.get = get;
  assert.equal(await copies(store), 5);
});

test('damaged or missing: off the shelf once, not added again, and undo puts it back', async () => {
  const at = '2026-12-26T10:00:00Z';
  const books = [{ title: 'Ikigai', qty: 2 }];
  const store = memStore({
    'warehouse:inventory': { items: { ikigai: { title: 'Ikigai', qty: 5 } } },
    'warehouse:rto-returns': { orders: { 'IC-41': { order_id: 'IC-41', books, back_seen_at: at, stocked_at: at } }, checked: {}, baseline_at: '2026-11-01T00:00:00Z', updated_at: at },
  });
  await assert.rejects(restock.markBad(store, 'IC-41', 'lost'), /damaged or missing/);
  assert.equal((await restock.markBad(store, 'IC-41', 'missing')).taken_off, true);
  assert.equal(await copies(store), 3);
  assert.equal((await restock.markBad(store, 'IC-41', 'damaged')).taken_off, false);   // a second press changes only the reason
  assert.equal(await copies(store), 3);
  await assert.rejects(restock.stockOne(store, 'IC-41'), /marked as damaged/);
  await restock.run({ ...quiet, supabase: fakeDb([order('IC-41', { rto_back_at: at })]), store, now: Date.parse(at) + 3600e3 });
  assert.equal(await copies(store), 3);
  assert.equal((await restock.clearBad(store, 'IC-41')).put_back, true);
  assert.equal(await copies(store), 5);
  assert.equal((await restock.clearBad(store, 'IC-41')).put_back, false);
  assert.equal(await copies(store), 5);
});

test('marked bad before the hourly run saw the parcel: recorded when proven, never on the shelf', async () => {
  const row = order('IC-20261128-F4GMX');
  const store = memStore({ 'warehouse:rto-returns': { orders: {}, checked: {}, baseline_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-30T09:00:00Z' } });
  const findOrder = async (c) => (row.razorpay_order_id.endsWith(c) ? row : null);
  const found = await restock.list(store, { q: 'f4gmx', findOrder });
  assert.deepEqual(found.rows.map((e) => [e.order_id, e.pending]), [['IC-20261128-F4GMX', true]]);
  assert.deepEqual((await restock.list(store, { q: 'zzzzz', findOrder })).rows, []);
  await assert.rejects(restock.markBad(store, 'IC-20261128-NOPE1', 'damaged', { findOrder }), /Not a returned parcel/);
  await restock.markBad(store, 'IC-20261128-F4GMX', 'damaged', { findOrder });
  const xbTrack = async (awb) => ({ ...XB_BACK, awb_number: awb });
  const r = await restock.run({ supabase: fakeDb([row]), store, xbTrack, npTrackMany: async () => new Map(), now: Date.parse('2026-11-30T12:00:00Z') });
  assert.deepEqual(r.bad, ['IC-20261128-F4GMX']);
  assert.equal(await copies(store), 0);
  const e = (await store.get('warehouse:rto-returns')).orders['IC-20261128-F4GMX'];
  assert.equal(e.bad.reason, 'damaged');
  assert.equal(e.pending, undefined);
});

test('marked bad while the hourly run is still tracking: the mark and the count both survive', async () => {
  const row = order('IC-51', { cart_items: [{ title: 'Ikigai', qty: 1 }] });
  const store = memStore({ 'warehouse:rto-returns': { orders: {}, checked: {}, baseline_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-30T09:00:00Z' } });
  const xbTrack = async (awb) => { await restock.markBad(store, 'IC-51', 'missing', { findOrder: async () => row }); return { ...XB_BACK, awb_number: awb }; };
  await restock.run({ supabase: fakeDb([row]), store, xbTrack, npTrackMany: async () => new Map(), now: Date.parse('2026-11-30T12:00:00Z') });
  assert.equal((await store.get('warehouse:rto-returns')).orders['IC-51'].bad.reason, 'missing');
  assert.equal(await copies(store), 0);
});

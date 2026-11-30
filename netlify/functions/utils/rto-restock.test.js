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
        range: async () => ({ data: rows, error: null }),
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

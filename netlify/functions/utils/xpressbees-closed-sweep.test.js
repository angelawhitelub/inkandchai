const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('../xpressbees-closed-sweep-scheduled')._test;

function fakeDb(rows) {
  const seen = { filters: [] };
  const db = { seen, from: () => {
    const b = {};
    for (const m of ['select', 'ilike', 'not', 'gte', 'order']) b[m] = (...a) => { seen.filters.push([m, ...a]); return b; };
    b.in = (...a) => { seen.filters.push(['in', ...a]); return b; };
    b.limit = async () => ({ data: rows, error: null });
    return b;
  } };
  return db;
}
const kv = (init = {}) => { const m = { ...init }; return { m, get: async (k) => m[k] || null, setJSON: async (k, v) => { m[k] = v; } }; };
const row = (id, over = {}) => ({ id, razorpay_order_id: 'IC-' + id, status: 'refunded', courier_name: 'XpressBees', tracking_id: 'AWB' + id, last_courier_status: 'pending pickup', ...over });

test('xb closed sweep: only cancelled/refunded XpressBees orders are queried', async () => {
  const db = fakeDb([]);
  await run(db, { dryRun: true }, { store: kv() });
  const inF = db.seen.filters.find((f) => f[0] === 'in');
  assert.deepEqual(inF.slice(1), ['status', ['cancelled', 'refunded']]);
  assert.ok(db.seen.filters.some((f) => f[0] === 'ilike' && f[1] === 'courier_name'));
});

test('xb closed sweep: dry run asks nothing; real run cancels waiting, remembers moving, skips recorded cancels', async () => {
  const rows = [row('A'), row('B'), row('C', { last_courier_status: 'cancelled' }), row('D'), row('E')];
  const store = kv({ 'xb-closed-sweep:moving': { E: '2026-11-30T00:00:00Z' } });
  const dry = await run(fakeDb(rows), { dryRun: true }, { store, cancel: async () => { throw new Error('asked in dry run'); } });
  assert.deepEqual(dry.would_check.map((x) => x.order_id), ['IC-A', 'IC-B', 'IC-D']);

  const recorded = [];
  const answers = { A: { action: 'cancelled', state: 'pending pickup' }, B: { action: 'moving', state: 'in transit' }, D: { action: 'error', message: 'xb down' } };
  const out = await run(fakeDb(rows), { dryRun: false }, {
    store, now: Date.parse('2026-11-30T10:00:00Z'),
    cancel: async (o) => answers[o.id], record: async (db, id, r) => recorded.push([id, r.action]),
  });
  assert.deepEqual(out.cancelled.map((x) => x.order_id), ['IC-A']);
  assert.deepEqual(out.moving.map((x) => x.order_id), ['IC-B']);
  assert.deepEqual(out.failed.map((x) => x.order_id), ['IC-D']);
  assert.ok(store.m['xb-closed-sweep:moving'].B);
  assert.deepEqual(recorded.map((r) => r[0]), ['A', 'B', 'D']);
});

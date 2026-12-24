'use strict';

// The nightly run books pre-orders the day before release, however old they are.

const test = require('node:test');
const assert = require('node:assert/strict');
const { listCandidates } = require('../xpressbees-ship');

const DAY = 86400000;
const ist = (t) => new Date(t + 5.5 * 3600000).toISOString().slice(0, 10);

function db(rows) {
  return { from: (table) => {
    const f = [];
    const b = {
      select: () => b, in: () => b, or: () => b, not: () => b, gt: () => b, order: () => b, limit: () => b, eq: () => b, is: () => b,
      gte: (c, v) => { f.push((r) => r[c] >= v); return b; },
      lt: (c, v) => { f.push((r) => r[c] < v); return b; },
      range: async () => ({ data: null, error: { message: 'books unavailable in this test' } }),
      then: (ok, bad) => Promise.resolve({ data: table === 'orders' ? rows.filter((r) => f.every((x) => x(r))) : [], error: null }).then(ok, bad),
    };
    return b;
  } };
}
const row = (id, ageDays, release) => ({
  id, razorpay_order_id: id, status: 'paid', created_at: new Date(Date.now() - ageDays * DAY).toISOString(), tracking_id: null,
  amount_paise: 49900, cart_items: [{ slug: id.toLowerCase(), title: `Book ${id}`, qty: 1, price: 499, ...(release ? { _release: release } : {}) }],
});

test('a pre-order placed weeks ago is ready the day before release, held before that', async () => {
  const now = Date.now();
  const rows = [
    row('IC-NEW', 1), row('IC-OLD', 20), row('IC-PRE-TOMORROW', 20, ist(now + DAY)),
    row('IC-PRE-LATER', 20, ist(now + 5 * DAY)), row('IC-PRE-LONG-OUT', 40, ist(now - 20 * DAY)),
  ];
  const { ready, held } = await listCandidates(db(rows), 7, { reship: true, npLive: async () => new Map() });
  assert.deepEqual(ready.map((r) => r.order_id), ['IC-NEW', 'IC-PRE-TOMORROW']);
  assert.equal(ready[1].late_preorder, true);
  assert.deepEqual(held.map((r) => [r.order_id, r.kind]), [['IC-PRE-LATER', 'preorder']]);
});

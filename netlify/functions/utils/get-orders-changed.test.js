'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// Capture the filters get-orders builds, through a stubbed Supabase client.
const calls = [];
let noUpdatedAt = false;   // pretend the orders table has no updated_at yet
const file = require.resolve('@supabase/supabase-js');
require.cache[file] = {
  id: file, filename: file, loaded: true,
  exports: {
    createClient: () => ({
      from: () => {
        const q = {
          select: () => q,
          or: (f) => { calls.push(['or', f]); return q; },
          in: () => q, eq: (c, v) => { calls.push(['eq', c, v]); return q; },
          order: () => q,
          range: () => q,
          then: (ok, bad) => {
            const last = calls.filter((c) => c[0] === 'or').pop();
            const missing = noUpdatedAt && last && /[(,]updated_at\.gte/.test(last[1]);
            return Promise.resolve(missing
              ? { data: null, error: { message: 'column orders.updated_at does not exist' }, count: null }
              : { data: [], error: null, count: 0 }).then(ok, bad);
          },
        };
        return q;
      },
    }),
  },
};
process.env.SUPABASE_URL = 'http://localhost';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.ADMIN_SECRET = 'test-secret';
const { handler } = require('../get-orders');

const get = (qs) => handler({ httpMethod: 'GET', headers: { 'x-admin-key': 'test-secret' }, queryStringParameters: qs });

test('changed_since reads updated_at when the table has it, still without paperbound', async () => {
  calls.length = 0;
  const r = await get({ page: '1', limit: '500', changed_since: '2026-10-08T14:00:00Z' });
  assert.equal(r.statusCode, 200);
  assert.equal(calls.length, 1, 'one combined filter, not two separate or= params');
  const f = calls[0][1];
  assert.equal(f, 'and(source.is.null,or(updated_at.gte.2026-10-08T14:00:00.000Z)),and(source.neq.paperbound,or(updated_at.gte.2026-10-08T14:00:00.000Z))');
});

test('without updated_at, changed_since falls back to the courier, cancel and refund stamps', async () => {
  noUpdatedAt = true;
  calls.length = 0;
  const r = await get({ page: '1', limit: '500', changed_since: '2026-10-08T14:00:00Z' });
  assert.equal(r.statusCode, 200);
  assert.equal(calls.length, 2, 'asked with updated_at, then once with the stamps');
  const f = calls[1][1];
  for (const col of ['last_courier_status_at', 'last_nimbuspost_event_at', 'delivered_at', 'shipment_moved_at', 'cancelled_at', 'refund_updated_at', 'awb_assigned_at']) {
    assert.ok(f.includes(`${col}.gte.2026-10-08T14:00:00.000Z`), col);
  }
  assert.ok(!/[(,]updated_at\.gte/.test(f), 'no bare updated_at in the fallback');
  assert.match(f, /^and\(source\.is\.null,or\(.+\)\),and\(source\.neq\.paperbound,or\(.+\)\)$/);
  // Learnt: the next request goes straight to the stamps.
  calls.length = 0;
  await get({ page: '1', limit: '500', changed_since: '2026-10-08T14:00:00Z' });
  assert.equal(calls.length, 1);
  noUpdatedAt = false;
});

test('without changed_since the query is unchanged; a bad date is refused', async () => {
  calls.length = 0;
  await get({ page: '1', limit: '500' });
  assert.deepEqual(calls, [['or', 'source.is.null,source.neq.paperbound']]);
  const bad = await get({ changed_since: 'yesterday-ish' });
  assert.equal(bad.statusCode, 400);
});

test('order= reads one order by its exact number, still without paperbound', async () => {
  calls.length = 0;
  const r = await get({ order: ' ic-r-cw-20261122-vkgwk ' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(calls, [['or', 'source.is.null,source.neq.paperbound'], ['eq', 'razorpay_order_id', 'IC-R-CW-20261122-VKGWK']]);
});

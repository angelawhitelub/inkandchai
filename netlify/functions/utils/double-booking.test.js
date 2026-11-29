const test = require('node:test');
const assert = require('node:assert/strict');
const { handle } = require('../double-booking-sweep-scheduled')._test;

const row = (x = {}) => ({ order_id: 'IC-1', awb: 'EXTRA', courier: 'XpressBees', our_awb: 'OURS', our_courier: 'Xpressbees', our_status: 'shipped', ...x });
const deps = (states, cancels = []) => ({
  live: async (awb) => states[awb],
  cancel: async (r) => { cancels.push(r.awb); return { ok: true }; },
});

test('the extra AWB is cancelled only while ours is live and the extra still waits for pickup', async () => {
  const c = [];
  const ok = await handle(row(), { dryRun: false }, deps({ OURS: { state: 'in transit' }, EXTRA: { state: 'pending pickup', waiting: true } }, c));
  assert.equal(ok.action, 'cancelled'); assert.deepEqual(c, ['EXTRA']);
  const dry = await handle(row(), { dryRun: true }, deps({ OURS: { state: 'booked', waiting: true }, EXTRA: { state: 'pending pickup', waiting: true } }, c));
  assert.equal(dry.action, 'would_cancel'); assert.equal(c.length, 1);
});

test('never cancels when our AWB is the dead one, the extra moves, or the order is not live here', async () => {
  const c = [];
  const dead = await handle(row(), { dryRun: false }, deps({ OURS: { state: 'cancelled', cancelled: true }, EXTRA: { state: 'pending pickup', waiting: true } }, c));
  assert.equal(dead.action, 'owner');
  const moving = await handle(row(), { dryRun: false }, deps({ OURS: { state: 'in transit' }, EXTRA: { state: 'in transit', waiting: false } }, c));
  assert.equal(moving.action, 'moving');
  const closed = await handle(row({ our_status: 'cancelled' }), { dryRun: false }, deps({}, c));
  assert.equal(closed.action, 'skip');
  const unread = await handle(row(), { dryRun: false }, deps({ OURS: { error: 'timeout' } }, c));
  assert.equal(unread.action, 'skip');
  assert.deepEqual(c, []);
});

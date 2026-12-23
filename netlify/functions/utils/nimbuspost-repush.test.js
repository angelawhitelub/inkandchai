const test = require('node:test');
const assert = require('node:assert');
const { addRowsByNumber } = require('../nimbuspost-order-push');

test('an old draft is looked up by number: cancelled ones may be pushed again, live ones not', async () => {
  const asked = [];
  const listOrders = async (q) => { asked.push(q.order_number); return [
    { order_number: 'IC-A', status_tab: 'cancelled', order_status: 'cancelled' },
    { order_number: 'IC-B', status_tab: 'new', order_status: 'created' },
    { order_number: 'IC-B-c', status_tab: 'cancelled', order_status: 'cancelled' },
  ]; };
  const rows = new Map();
  await addRowsByNumber(rows, ['IC-A', 'IC-B', 'IC-Z'], '-c', { listOrders });
  assert.match(asked[0], /^IC-A,IC-A-c,IC-A-C,IC-B/);
  assert.deepEqual(rows.get('IC-A'), [{ cancelled: true }]);
  assert.deepEqual(rows.get('IC-B'), [{ cancelled: false }]);
  assert.deepEqual(rows.get('IC-B-C'), [{ cancelled: true }]);   // -c already used
  assert.equal(rows.has('IC-Z'), false);                          // unknown: still not guessed at
});

test('a code like C1234 or R1234 is the order itself, not a re-push suffix', () => {
  const { baseNumber } = require('./nimbuspost-order-cancel');
  const { baseOrderNumber } = require('./booking-guard');
  for (const f of [baseNumber, baseOrderNumber]) {
    assert.equal(f('IC-20260101-C1234'), 'IC-20260101-C1234');
    assert.equal(f('IC-20260101-C1234-c2'), 'IC-20260101-C1234');
    assert.equal(f('IC-20260101-AB3CD-C'), 'IC-20260101-AB3CD');
  }
  assert.equal(baseOrderNumber('IC-20260101-R1234'), 'IC-20260101-R1234');
  assert.equal(baseOrderNumber('IC-20260101-R1234-R1'), 'IC-20260101-R1234');
});

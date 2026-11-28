const test = require('node:test');
const assert = require('node:assert/strict');
const { _test: { pick, run } } = require('../../netlify/functions/nimbuspost-closed-sweep-scheduled');

const np = (id, number, status, awb = '') => ({ order_id: id, order_number: number, order_status: status, shipment: awb ? { awb } : null });

test('only orders cancelled or fully refunded here, and only before pickup', () => {
  const rows = [
    np(1, 'IC-CW-20261114-D2417', 'pickup_pending', '7D130604892'),   // refunded here -> cancel
    np(2, 'IC-CW-20261114-D2417-c', 'booked', '7D130610658'),         // its re-push -> cancel too
    np(3, 'IC-20261120-AAAAA', 'new'),                                // cancelled, no AWB yet -> cancel
    np(4, 'IC-20261120-BBBBB', 'pickup_pending', 'X1'),               // part refund keeps shipping
    np(5, 'IC-20261120-CCCCC', 'pickup_pending', 'X2'),               // live order
    np(6, 'IC-20261120-DDDDD', 'in_transit', 'X3'),                   // refunded but already moving
    np(7, 'IC-20261120-EEEEE', 'cancelled', 'X4'),                    // already cancelled in NP
  ];
  const ours = new Map([
    ['IC-CW-20261114-D2417', 'refunded'], ['IC-20261120-AAAAA', 'cancelled'],
    ['IC-20261120-BBBBB', 'partially_refunded'], ['IC-20261120-CCCCC', 'confirmed'],
    ['IC-20261120-DDDDD', 'refunded'], ['IC-20261120-EEEEE', 'cancelled'],
  ]);
  assert.deepEqual(pick(rows, ours).map((p) => p.row.order_id), [1, 2, 3]);
});

test('an order we do not know is never cancelled', () => {
  assert.deepEqual(pick([np(9, 'SOMEONE-ELSE-1', 'new')], new Map()), []);
});

test('run: cancels with scope order through cancelRows, dry run cancels nothing', async () => {
  const rows = [np(1, 'IC-X-1', 'pickup_pending', 'A1'), np(2, 'IC-X-2', 'pickup_pending', 'A2')];
  const db = { from: () => ({ select: () => ({ in: async () => ({ data: [{ razorpay_order_id: 'IC-X-1', status: 'refunded' }, { razorpay_order_id: 'IC-X-2', status: 'shipped' }] }) }) }) };
  const seen = [];
  const deps = {
    call: async () => ({}),
    listOrders: async () => rows,
    cancelRows: async (call, picked, { dryRun }) => { seen.push({ ids: picked.map((r) => r.order_id), dryRun }); return dryRun ? { would_cancel: picked.map((r) => ({ order_id: String(r.order_id), order_number: r.order_number })) } : { cancelled: picked.map((r) => ({ order_id: String(r.order_id), order_number: r.order_number })) }; },
  };
  const dry = await run(db, { dryRun: true }, deps);
  assert.equal(dry.would_cancel.length, 1);
  assert.equal(dry.would_cancel[0].our_status, 'refunded');
  const real = await run(db, { dryRun: false }, deps);
  assert.deepEqual(real.cancelled.map((x) => x.order_number), ['IC-X-1']);
  assert.deepEqual(seen, [{ ids: [1], dryRun: true }, { ids: [1], dryRun: false }]);
});

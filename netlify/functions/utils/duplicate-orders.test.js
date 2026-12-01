const test = require('node:test');
const assert = require('node:assert/strict');
const dup = require('./duplicate-orders');

const H = 3600e3;
const T0 = Date.parse('2026-11-04T10:00:00Z');
const ord = (id, hours, { phone = '8234039124', status = 'cod_pending', books = ['21 Days of Fear'], address = 'Ward 4, Kolar Road, Bhopal, Madhya Pradesh, 462042', extra = {} } = {}) => ({
  razorpay_order_id: id, customer_phone: phone, status, customer_address: address,
  created_at: new Date(T0 + hours * H).toISOString(),
  cart_items: books.map((t) => ({ title: t, qty: 1 })), ...extra,
});

test('five identical orders in a day: the first ships, the other four are held, each pointing back', () => {
  const rows = [0, 0.1, 0.2, 2, 5].map((h, i) => ord(`IC-A${i}`, h));
  const d = dup.findDuplicates(rows);
  assert.deepEqual([...d.keys()].sort(), ['IC-A1', 'IC-A2', 'IC-A3', 'IC-A4']);
  assert.equal(d.get('IC-A1').of, 'IC-A0');
  assert.equal(d.get('IC-A4').of, 'IC-A3');
});

test('an earlier order that is already shipped or delivered still makes the repeat a duplicate', () => {
  const d = dup.findDuplicates([ord('IC-S', 0, { status: 'shipped' }), ord('IC-T', 30)]);
  assert.equal(d.get('IC-T').of, 'IC-S');
});

test('not duplicates: other books, other phone, outside 72 h, or after a cancel / RTO / unpaid order', () => {
  assert.equal(dup.findDuplicates([ord('IC-1', 0), ord('IC-2', 1, { books: ['Another Book'] })]).size, 0);
  assert.equal(dup.findDuplicates([ord('IC-1', 0), ord('IC-2', 1, { phone: '9999999999' })]).size, 0);
  assert.equal(dup.findDuplicates([ord('IC-1', 0), ord('IC-2', 73)]).size, 0);
  for (const status of ['cancelled', 'refunded', 'rto', 'pending_phonepe', 'payment_failed']) {
    assert.equal(dup.findDuplicates([ord('IC-1', 0, { status }), ord('IC-2', 1)]).size, 0, status);
  }
});

test('replacements, clones and split children never count', () => {
  for (const id of ['IC-R-20261104-AAAAA', 'IC-20261104-AAAAA-N2', 'IC-20261104-AAAAA-S2']) {
    assert.equal(dup.findDuplicates([ord('IC-20261104-AAAAA', 0), ord(id, 1)]).size, 0, id);
  }
  assert.equal(dup.findDuplicates([ord('IC-1', 0), ord('IC-2', 1, { extra: { cart_items: [{ title: '21 Days of Fear', isReplacementOrder: true }] } })]).size, 0);
});

test('same books in a different order or with +91 on the phone still match; quantity is ignored', () => {
  const a = ord('IC-1', 0, { books: ['B', 'A'] });
  const b = ord('IC-2', 2, { books: ['a', 'b'], phone: '+91 82340 39124' });
  b.cart_items[0].qty = 3;
  assert.equal(dup.findDuplicates([a, b]).get('IC-2').of, 'IC-1');
});

test('duplicateHolds: only unshipped orders are held, and allowed ones are released', async () => {
  const rows = [ord('IC-1', 0, { status: 'shipped', extra: { tracking_id: 'AWB1' } }), ord('IC-2', 1), ord('IC-3', 2)];
  const fakeDb = {
    from: () => {
      const q = { select: () => q, in: () => q, is: () => q, gte: () => q, order: () => q, limit: async () => ({ data: rows, error: null }) };
      return q;
    },
  };
  const store = { get: async () => ({ ids: ['IC-3'] }) };
  const holds = await dup.duplicateHolds({ db: fakeDb, store });
  assert.deepEqual([...holds.keys()], ['IC-2']);
});

test('booking guard refuses a held duplicate on every courier, but not a rebook', async () => {
  const { bookingGuard } = require('./booking-guard');
  const holds = new Map([['IC-2', { of: 'IC-1', of_status: 'cod_pending', hours: 1 }]]);
  const guard = await bookingGuard({ courier: 'xpressbees', deps: { panelOrders: async () => ({ rows: [] }), duplicates: async () => holds } });
  const block = guard({ razorpay_order_id: 'IC-2' });
  assert.equal(block.kind, 'possible_duplicate');
  assert.match(block.reason, /possible duplicate of IC-1/);
  assert.equal(guard({ razorpay_order_id: 'IC-1' }), null);
  const failing = await bookingGuard({ courier: 'nimbuspost', deps: { panelOrders: async () => ({ rows: [] }), duplicates: async () => { throw new Error('db down'); } } });
  assert.equal(failing({ razorpay_order_id: 'IC-2' }), null, 'fails open');
});

test('same books to a different address: both held (address correction), unless the first already shipped', () => {
  const a = ord('IC-1', 0, { address: '90, Machi Galli, Mumbai, Maharashtra, 400017' });
  const b = ord('IC-2', 0.1, { address: 'A5, Laxmi Bagh, Mahatma Gandhi Road, Mumbai, Maharashtra, 400004' });
  const d = dup.findDuplicates([a, b]);
  assert.equal(d.get('IC-2').of, 'IC-1');
  assert.equal(d.get('IC-1').of, 'IC-2');
  assert.equal(d.get('IC-1').address_differs, true);
  const { holdReason } = dup;
  assert.match(holdReason(d.get('IC-2')), /DIFFERENT address/);
  assert.ok(dup.sameAddress('Gali no A8 Nala Road Hindpiri Ranchi, Jharkhand, 834001', 'Gali no. A8, Nala road, Hindpiri, Ranchi Jharkhand 834001'));
});

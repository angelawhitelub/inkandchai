const test = require('node:test');
const assert = require('node:assert/strict');
const risk = require('./cod-risk');
const { apply } = require('../admin-cod-block')._test;

test('more than 10 copies of one book, or more than 10 in all, means no COD', () => {
  assert.equal(risk.bulkCod([{ title: 'A', qty: 10 }]).blocked, false);
  assert.equal(risk.bulkCod([{ title: 'A', qty: 11 }]).blocked, true);
  assert.equal(risk.bulkCod([{ title: 'A', qty: 19 }]).title, 'A');
  assert.equal(risk.bulkCod([{ qty: 6 }, { qty: 4 }]).blocked, false);       // exactly 10 in all
  assert.equal(risk.bulkCod([{ qty: 6 }, { qty: 5 }]).blocked, true);        // 11 in all
  assert.equal(risk.bulkCod([{ quantity: '12' }]).blocked, true);
  assert.equal(risk.bulkCod([]).blocked, false);
});

test('blocklist matches the last 10 digits or the email', () => {
  const list = [{ phone: '8146255729', email: 'palshubham631@gmail.com' }];
  assert.ok(risk.blocklistMatch(list, { phone: '+91 81462 55729' }));
  assert.ok(risk.blocklistMatch(list, { phone: '08146255729' }));
  assert.ok(risk.blocklistMatch(list, { email: 'PalShubham631@gmail.com ' }));
  assert.equal(risk.blocklistMatch(list, { phone: '9999999999', email: 'x@y.in' }), null);
  assert.equal(risk.blocklistMatch(list, {}), null);
});

test('codGate: bulk first, then blocklist, then refused-COD history; open when clear', async () => {
  const store = { get: async () => ({ entries: [{ phone: '8146255729', email: '' }] }) };
  const noRto = async () => ({ blocked: false });
  const rto = async () => ({ blocked: true, rtoCount: 2 });
  assert.equal((await risk.codGate(null, { cart: [{ qty: 19 }], phone: '1111111111' }, { store, codBlockedForCustomer: noRto })).code, 'cod_bulk');
  assert.equal((await risk.codGate(null, { cart: [{ qty: 1 }], phone: '8146255729' }, { store, codBlockedForCustomer: noRto })).code, 'cod_blocked_manual');
  assert.equal((await risk.codGate(null, { cart: [{ qty: 1 }], phone: '1111111111' }, { store, codBlockedForCustomer: rto })).code, 'cod_blocked_rto');
  assert.deepEqual(await risk.codGate(null, { cart: [{ qty: 1 }], phone: '1111111111' }, { store, codBlockedForCustomer: noRto }), { blocked: false });
  const broken = { get: async () => { throw new Error('kv down'); } };
  assert.equal((await risk.codGate(null, { cart: [{ qty: 1 }], phone: '8146255729' }, { store: broken, codBlockedForCustomer: noRto })).blocked, false);  // fails open
});

test('admin blocklist: add merges by phone/email, remove drops, bad input refused', () => {
  let l = apply([], { action: 'add', phone: '+91 8146255729', email: 'PalShubham631@gmail.com', name: 'Shubham pal', reason: 'bulk COD', order_id: 'IC-20261127-LAYHA' }, 't1');
  assert.deepEqual(l, [{ phone: '8146255729', email: 'palshubham631@gmail.com', name: 'Shubham pal', reason: 'bulk COD', order_id: 'IC-20261127-LAYHA', at: 't1' }]);
  l = apply(l, { action: 'add', phone: '8146255729', reason: 'again' }, 't2');
  assert.equal(l.length, 1); assert.equal(l[0].email, 'palshubham631@gmail.com'); assert.equal(l[0].reason, 'again');
  assert.deepEqual(apply(l, { action: 'remove', email: 'palshubham631@gmail.com' }), []);
  assert.throws(() => apply(l, { action: 'add', phone: '123' }), /10-digit phone or an email/);
});

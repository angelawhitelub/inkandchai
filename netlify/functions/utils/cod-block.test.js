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
  assert.throws(() => apply(l, { action: 'add', phone: '123' }), /10-digit phone, an email or an IP/);
});

// ── IP blocking (owner, 29 Nov 2026) ─────────────────────────────────────────
const orderIp = require('./order-ip');

function memStore() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; },
    async setJSON(k, v, o) { m.set(k, JSON.stringify(v)); if (o) m.set(k + '#ttl', String(o.ttl)); },
  };
}

test('clientIp takes Cloudflare\'s address and refuses junk', () => {
  assert.equal(orderIp.clientIp({ 'cf-connecting-ip': '49.36.10.2', 'x-forwarded-for': '1.1.1.1' }), '49.36.10.2');
  assert.equal(orderIp.clientIp({ 'x-forwarded-for': '2401:4900:1C00::1, 10.0.0.1' }), '2401:4900:1c00::1');
  assert.equal(orderIp.clientIp({ 'cf-connecting-ip': '<script>' }), '');
  assert.equal(orderIp.clientIp(undefined), '');
});

test('recording an order IP keeps the order and the per-IP list, newest first, 180 days', async () => {
  const store = memStore();
  const ev = (ip) => ({ headers: { 'cf-connecting-ip': ip, 'user-agent': 'UA' } });
  await orderIp.recordOrderIp('ic-1', ev('49.36.10.2'), { phone: '+91 81462 55729' }, { store });
  await orderIp.recordOrderIp('IC-2', ev('49.36.10.2'), { phone: '9999999999' }, { store });
  await orderIp.recordOrderIp('IC-1', ev('49.36.10.2'), { phone: '8146255729' }, { store });   // retried: not listed twice
  assert.deepEqual((await orderIp.readOrderIp('IC-1', { store })).ip, '49.36.10.2');
  const list = await orderIp.ordersFromIp('49.36.10.2', { store });
  assert.deepEqual(list.map((o) => o.order_id), ['IC-1', 'IC-2']);
  assert.equal(list[0].phone, '8146255729');
  assert.equal(store.m.get('order-ip:IC-1#ttl'), String(180 * 86400));
  assert.equal(await orderIp.recordOrderIp('IC-3', { headers: {} }, {}, { store }), null);   // no IP: nothing written
  assert.equal(await orderIp.recordOrderIp('IC-4', ev('1.2.3.4'), {}, { store: { get: async () => null, setJSON: async () => { throw new Error('kv down'); } } }), null);
});

test('a blocked IP stops COD for 30 days, then lapses; phone/email blocks never lapse', async () => {
  const { codGate, blocklistMatch } = require('./cod-risk');
  const now = Date.parse('2026-12-01T00:00:00Z');
  const entries = [{ phone: '8146255729', email: '', ips: [{ ip: '49.36.10.2', at: '2026-11-29T10:00:00Z' }, { ip: '1.2.3.4', at: '2026-10-01T00:00:00Z' }], at: '2026-11-29T10:00:00Z' }];
  assert.ok(blocklistMatch(entries, { ip: '49.36.10.2' }, now));
  assert.equal(blocklistMatch(entries, { ip: '1.2.3.4' }, now), null);                 // over 30 days old
  assert.ok(blocklistMatch(entries, { phone: '8146255729' }, Date.parse('2027-06-01')));
  const store = { get: async () => ({ entries }) };
  const noRto = async () => ({ blocked: false });
  const gate = (x) => codGate(null, { cart: [{ quantity: 1 }], ...x }, { store, now, codBlockedForCustomer: noRto });
  assert.equal((await gate({ phone: '7000000000', ip: '49.36.10.2' })).code, 'cod_blocked_ip');
  assert.equal((await gate({ phone: '7000000000', ip: '49.36.10.9' })).blocked, false);
  assert.equal((await gate({ phone: '8146255729', ip: '49.36.10.9' })).code, 'cod_blocked_manual');
});

test('blocklist entries take an IP, merge it, and can be IP-only', () => {
  const { apply } = require('../admin-cod-block')._test;
  let l = apply([], { action: 'add', phone: '8146255729', ip: '49.36.10.2', reason: 'bulk' }, '2026-11-29T10:00:00Z');
  assert.deepEqual(l[0].ips, [{ ip: '49.36.10.2', at: '2026-11-29T10:00:00Z' }]);
  l = apply(l, { action: 'add', phone: '8146255729', ip: '49.36.10.7' }, '2026-11-30T10:00:00Z');
  assert.equal(l.length, 1);
  assert.deepEqual(l[0].ips.map((x) => x.ip), ['49.36.10.7', '49.36.10.2']);
  assert.equal(l[0].reason, 'bulk');
  l = apply(l, { action: 'add', ip: '103.5.5.5' }, '2026-11-30T11:00:00Z');
  assert.equal(l.length, 2);
  l = apply(l, { action: 'remove', ip: '103.5.5.5' });
  assert.equal(l.length, 1);
  assert.throws(() => apply([], { action: 'add', ip: 'not an ip' }), /phone, an email or an IP/);
});

const test = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const bindings = require('../../../worker/shims/runtime-bindings');
const wa = require('./wa-log');

async function withLog(fn) {
  const { WaLog } = await import('../../../worker/wa-log.js');
  const db = new DatabaseSync(':memory:');
  const sql = { exec: (q, ...a) => { const s = db.prepare(q); const rows = /^\s*SELECT/i.test(q) ? s.all(...a) : (s.run(...a), []); return { toArray: () => rows }; } };
  const log = new WaLog({ storage: { sql } });
  bindings.bindEnv({ WA_LOG: { idFromName: (n) => n, get: () => ({ fetch: (u, i) => log.fetch(new Request(u, i)) }) } });
  try { return await fn(db); } finally { bindings.bindEnv(null); }
}
const URL_ = 'https://graph.facebook.com/v20.0/123/messages';
const body = (name, texts, to = '919876543210') => ({ method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template', template: { name, components: [{ type: 'body', parameters: texts.map((text) => ({ type: 'text', text })) }] } }) });
const ok = (id) => new Response(JSON.stringify({ messages: [{ id }] }));
const hook = (...statuses) => ({ entry: [{ changes: [{ value: { statuses: statuses.map((s) => ({ recipient_id: '919876543210', ...s })) } }] }] });
const T = Date.parse('2026-12-10T12:00:00Z');
const sec = (ms) => String(Math.floor(ms / 1000));
const ORDER = { id: 'IC-CW-20261210-AAAAA', phone: '+91 98765 43210', awb: '14344961', at: '2026-12-10T11:59:00Z' };

test('reads the order number or the AWB out of a template send, and ignores everything else', () => {
  assert.deepEqual(wa.describeSend(URL_, body('order_confirmed', ['A', 'IC-CW-20261210-AAAAA', '₹1'])), { phone: '9876543210', tpl: 'order_confirmed', ref: 'IC-CW-20261210-AAAAA', awb: '' });
  assert.equal(wa.describeSend(URL_, body('order_shipped', ['A', 'XpressBees', '14344961', 'https://t/1'])).awb, '14344961');
  assert.equal(wa.describeSend(URL_, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', to: '1', type: 'text', text: { body: 'x' } }) }), null);
  assert.equal(wa.describeSend('https://graph.facebook.com/v20.0/1/media', body('x', [])), null);
  assert.equal(wa.describeSend('https://example.com/messages', body('x', [])), null);
});

test('a message goes sent → delivered → read, even when the receipt overtakes the send', async () => withLog(async () => {
  await wa.recordReceipts(hook({ id: 'w1', status: 'sent', timestamp: sec(T + 1000) }, { id: 'w1', status: 'delivered', timestamp: sec(T + 2000) }));
  assert.deepEqual(await wa.readFor([ORDER]), {});   // a receipt alone is not shown
  await wa.recordSend(wa.describeSend(URL_, body('order_confirmed', ['A', ORDER.id])), ok('w1'), T);
  let got = (await wa.readFor([ORDER]))[ORDER.id];
  assert.deepEqual(got, [{ label: 'Order confirmation', state: 'delivered', at: T, done_at: T + 2000 }]);
  await wa.recordReceipts(hook({ id: 'w1', status: 'read', timestamp: sec(T + 9000) }));
  got = (await wa.readFor([ORDER]))[ORDER.id];
  assert.equal(got[0].state, 'read');
}));

test('a number that is not on WhatsApp is said in plain words', async () => withLog(async () => {
  await wa.recordSend(wa.describeSend(URL_, body('order_shipped', ['A', 'XB', '14344961', 'https://t'])), ok('w2'), T);
  await wa.recordReceipts(hook({ id: 'w2', status: 'failed', timestamp: sec(T + 1000), errors: [{ code: 131026, title: 'Message undeliverable' }] }));
  const [m] = (await wa.readFor([ORDER]))[ORDER.id];
  assert.deepEqual([m.label, m.state, m.code, m.reason, m.to_number], ['Shipped message', 'failed', '131026', 'this number may not be on WhatsApp', undefined]);
}));

test('another order of the same customer does not leak in; unnamed messages are marked', async () => withLog(async () => {
  await wa.recordSend(wa.describeSend(URL_, body('order_confirmed', ['A', 'IC-CW-20261210-BBBBB'])), ok('w3'), T);
  await wa.recordSend(wa.describeSend(URL_, body('order_in_transit', ['A', 'Book', 'XB'])), ok('w4'), T + 1);
  const got = (await wa.readFor([ORDER]))[ORDER.id];
  assert.deepEqual(got.map((m) => [m.label, !!m.to_number]), [['In transit message', true]]);
}));

test('a refused first try followed by an accepted fallback is not shown as a failure', async () => withLog(async () => {
  const s = wa.describeSend(URL_, body('order_confirmed_cover', ['A', ORDER.id]));
  await wa.recordSend(s, new Response(JSON.stringify({ error: { code: 132001, message: 'no such template' } }), { status: 404 }), T);
  assert.equal((await wa.readFor([ORDER]))[ORDER.id][0].state, 'failed');
  await wa.recordSend({ ...s, tpl: 'order_confirmed' }, ok('w5'), T + 900);
  assert.deepEqual((await wa.readFor([ORDER]))[ORDER.id].map((m) => m.state), ['sent']);
}));

test('old rows are cleared, and nothing throws without the binding', async () => {
  await withLog(async (db) => {
    const s = wa.describeSend(URL_, body('order_confirmed', ['A', ORDER.id]));
    await wa.recordSend(s, ok('old'), T - 200 * 86400000);
    await wa.recordReceipts(hook({ id: 'stub', status: 'sent', timestamp: sec(T - 5 * 86400000) }));
    await wa.recordSend(s, ok('new'), T);
    assert.deepEqual(db.prepare('SELECT wamid FROM msg').all().map((r) => r.wamid), ['new']);
  });
  await wa.recordSend({ phone: '1', tpl: 'x' }, ok('z'));
  await wa.recordReceipts(hook({ id: 'z', status: 'sent' }));
  assert.deepEqual(await wa.readFor([ORDER]), {});
});

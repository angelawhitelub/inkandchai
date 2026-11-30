const test = require('node:test');
const assert = require('node:assert');
const wb = require('./wa-blocklist');

const store = (phones) => ({ get: async () => ({ phones }) });
const send = (to, path = 'messages') => ['https://graph.facebook.com/v20.0/123/' + path,
  { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text' }) }];

test('wa-blocklist refuses sends to a blocked number in any format', async () => {
  wb._reset();
  const s = store(['98116 90850']);
  for (const to of ['919811690850', '9811690850', '+91 98116-90850']) {
    const r = await wb.refuse(...send(to), { store: s });
    assert.ok(r, to);
    assert.strictEqual(r.status, 403);
  }
  assert.ok(await wb.refuse(...send('919811690850', 'marketing_messages'), { store: s }));
});

test('wa-blocklist lets other numbers and other Graph calls through', async () => {
  wb._reset();
  const s = store(['9811690850']);
  assert.strictEqual(await wb.refuse(...send('919999999999'), { store: s }), null);
  assert.strictEqual(await wb.refuse('https://graph.facebook.com/v20.0/123/media', { method: 'POST', body: '{"to":"9811690850"}' }, { store: s }), null);
  assert.strictEqual(await wb.refuse('https://graph.facebook.com/v20.0/123/messages', { method: 'GET' }, { store: s }), null);
  assert.strictEqual(await wb.refuse('https://example.com/messages', send('9811690850')[1], { store: s }), null);
});

test('wa-blocklist keeps the last good list when KV fails', async () => {
  wb._reset();
  await wb.blockedSet(store(['9811690850']), 0);
  const broken = { get: async () => { throw new Error('kv down'); } };
  const set = await wb.blockedSet(broken, 10 * 60 * 1000);
  assert.ok(set.has('9811690850'));
  wb._reset();
  assert.strictEqual((await wb.blockedSet(broken, 0)).size, 0);
});

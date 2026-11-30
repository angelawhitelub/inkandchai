'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// cancelNimbusOrder with the v2 cancel stubbed: what it reports when NimbusPost
// has no such order, versus when the lookup itself failed.
function load(forGood) {
  const oc = path.join(__dirname, 'nimbuspost-order-cancel.js');
  const real = require(oc);
  require.cache[oc].exports = { ...real, cancelNimbusOrderForGood: async () => forGood };
  const nc = path.join(__dirname, 'nimbuspost-cancel.js');
  delete require.cache[nc];
  const mod = require(nc);
  require.cache[oc].exports = real;
  delete require.cache[nc];
  return mod;
}

test('an order NimbusPost never had is "nothing to cancel", not a failure (IC-20261130-2K1MJ)', async () => {
  const saved = process.env.NIMBUSPOST_API_KEY;
  delete process.env.NIMBUSPOST_API_KEY;
  try {
    const { cancelNimbusOrder } = load({ handled: false, ok: false, error: 'Not found in NimbusPost' });
    const r = await cancelNimbusOrder('IC-20261130-2K1MJ');
    assert.equal(r.ok, true);
    assert.equal(r.notFound, true);
    const failed = load({ handled: false, ok: false, error: 'NimbusPost lookup failed: 500' });
    const r2 = await failed.cancelNimbusOrder('IC-20261130-2K1MJ');
    assert.equal(r2.ok, false, 'a failed lookup is still reported');
  } finally {
    if (saved !== undefined) process.env.NIMBUSPOST_API_KEY = saved;
  }
});

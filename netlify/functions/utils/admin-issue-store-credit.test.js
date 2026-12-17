const test = require('node:test');
const assert = require('node:assert/strict');
const { issueStoreCredit } = require('../admin-issue-store-credit')._test;

const ORDER = {
  id: 'u1', razorpay_order_id: 'IC-CW-20261126-JST80', customer_name: 'Latish P K',
  customer_phone: '9000000000', customer_email: 'c@example.com', status: 'delivered', amount_paise: 5400,
  cart_items: [{ title: 'Influencing the Masses', qty: 1, price: 554,
    _payment: { mode: 'partial_cod', full_total: 534, balance: 480, deposit: 54 } }],
};

function fakeDb({ orders = [ORDER], cards = [] } = {}) {
  return {
    from(table) {
      const q = { table, filters: [], like: null };
      const rows = () => {
        if (table === 'orders') return orders.filter((o) => (!q.eq || o[q.eq[0]] === q.eq[1]) && (!q.like || o.razorpay_order_id.endsWith(q.like)));
        return cards.filter((c) => !q.eq || c[q.eq[0]] === q.eq[1]);
      };
      const api = {
        select() { return api; },
        eq(k, v) { q.eq = [k, v]; return api; },
        ilike(_k, v) { q.like = v.replace('%', ''); return api; },
        order() { return api; },
        limit() { return Promise.resolve({ data: rows(), error: null }); },
        maybeSingle() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
        then(res, rej) { return Promise.resolve({ data: rows(), error: null }).then(res, rej); },
      };
      return api;
    },
  };
}

test('dry run without an amount suggests what the customer paid (partial COD = full total)', async () => {
  const out = await issueStoreCredit(fakeDb(), { order_id: 'ic-cw-20261126-jst80' });
  assert.equal(out.status, 200);
  assert.equal(out.dry_run, true);
  assert.equal(out.suggested_amount, 534);
  assert.deepEqual(out.existing_credits, []);
});

test('the last 5 letters find the order', async () => {
  const out = await issueStoreCredit(fakeDb(), { order_id: 'JST80' });
  assert.equal(out.order_id, 'IC-CW-20261126-JST80');
});

test('a real issue mints the code, emails only when asked and returns a paste message', async () => {
  const minted = []; const mails = [];
  const deps = {
    mintWalletCredit: async (_db, a) => { minted.push(a); return { code: 'SCRATCH-ABC234', value_paise: a.valuePaise, expires_at: 'x' }; },
    sendEmail: async (m) => { mails.push(m); },
  };
  const out = await issueStoreCredit(fakeDb(), { order_id: 'JST80', amount: 534, dry_run: false }, deps);
  assert.equal(out.issued, true);
  assert.equal(out.code, 'SCRATCH-ABC234');
  assert.equal(minted[0].valuePaise, 53400);
  assert.equal(mails.length, 0);
  assert.match(out.message, /SCRATCH-ABC234/);
  const again = await issueStoreCredit(fakeDb(), { order_id: 'JST80', amount: 100, email: true, dry_run: false }, deps);
  assert.equal(again.emailed, true);
  assert.equal(mails.length, 1);
});

test('a second credit for the same order needs allow_another', async () => {
  const db = fakeDb({ cards: [{ code: 'SCRATCH-OLD222', value_paise: 53400, min_subtotal_paise: 53400, status: 'scratched', source_order_id: 'IC-CW-20261126-JST80' }] });
  let calls = 0;
  const deps = { mintWalletCredit: async () => { calls++; return { code: 'SCRATCH-NEW333', value_paise: 1000, expires_at: 'x' }; }, sendEmail: async () => {} };
  const refused = await issueStoreCredit(db, { order_id: 'JST80', amount: 10, dry_run: false }, deps);
  assert.equal(refused.status, 409);
  assert.equal(calls, 0);
  const ok = await issueStoreCredit(db, { order_id: 'JST80', amount: 10, allow_another: true, dry_run: false }, deps);
  assert.equal(ok.issued, true);
});

test('bad amounts and missing orders are refused without minting', async () => {
  const deps = { mintWalletCredit: async () => { throw new Error('should not mint'); }, sendEmail: async () => {} };
  assert.equal((await issueStoreCredit(fakeDb(), { order_id: 'JST80', amount: 0, dry_run: false }, deps)).status, 400);
  assert.equal((await issueStoreCredit(fakeDb(), { order_id: 'JST80', amount: 99999, dry_run: false }, deps)).status, 400);
  assert.equal((await issueStoreCredit(fakeDb(), { order_id: 'JST80', dry_run: false }, deps)).status, 400);
  assert.equal((await issueStoreCredit(fakeDb(), { order_id: 'IC-NOPE-1', amount: 5, dry_run: false }, deps)).status, 404);
});

test('the cashback or reward card an order earned is not "existing store credit"', async () => {
  const db = fakeDb({ cards: [
    { code: 'SCRATCH-CBABC234', value_paise: 2300, min_subtotal_paise: 2300, status: 'scratched', source_order_id: 'IC-CW-20261126-JST80' },
    { code: 'SCRATCH-ABC2345', value_paise: 7500, min_subtotal_paise: 39900, status: 'unscratched', source_order_id: 'IC-CW-20261126-JST80' },
  ] });
  const out = await issueStoreCredit(db, { order_id: 'JST80', amount: 10, dry_run: true }, {});
  assert.equal(out.status, 200);
  assert.deepEqual(out.existing_credits, []);
});

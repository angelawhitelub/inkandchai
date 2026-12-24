const test = require('node:test');
const assert = require('node:assert/strict');
process.env.ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || 'test-secret';
const { issueStoreCredit } = require('../admin-issue-store-credit')._test;

const ORDER = {
  id: 'u1', razorpay_order_id: 'IC-CW-20261126-JST80', customer_name: 'Latish P K',
  customer_phone: '9000000000', customer_email: 'c@example.com', status: 'delivered', amount_paise: 5400,
  cart_items: [{ title: 'Influencing the Masses', qty: 1, price: 554,
    _payment: { mode: 'partial_cod', full_total: 534, balance: 480, deposit: 54 } }],
};

const dig = (row, k) => k.split(/->>?/).reduce((v, p) => (v == null ? undefined : v[p]), row);

// supabase-js over in-memory tables; scratch_cards.code is unique, as in the database.
function fakeDb({ orders = [ORDER], cards = [], returns = [], fail = '' } = {}) {
  const tables = { orders, scratch_cards: cards, return_requests: returns };
  return {
    tables,
    from(table) {
      const f = []; let insert = null; let patch = null; let max = Infinity;
      const run = () => {
        if (fail === table) return { data: null, error: { message: 'timeout' } };
        if (insert) {
          if (table === 'scratch_cards' && cards.some((c) => c.code === insert.code)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
          tables[table].push({ created_at: new Date().toISOString(), ...insert });
          return { data: null, error: null };
        }
        const hit = tables[table].filter((r) => f.every((t) => t(r))).slice(0, max);
        if (patch) hit.forEach((r) => Object.assign(r, patch));
        return { data: hit, error: null };
      };
      const api = {
        select() { return api; },
        insert(r) { insert = r; return api; },
        update(p) { patch = p; return api; },
        eq(k, v) { f.push((r) => dig(r, k) === v); return api; },
        in(k, vs) { f.push((r) => vs.includes(dig(r, k))); return api; },
        ilike(k, v) { f.push((r) => String(r[k]).endsWith(v.replace('%', ''))); return api; },
        order() { return api; },
        limit(n) { max = n; return api; },
        maybeSingle() { const r = run(); return Promise.resolve({ data: r.data ? r.data[0] || null : null, error: r.error }); },
        then(res, rej) { return Promise.resolve(run()).then(res, rej); },
      };
      return api;
    },
  };
}
const credit = (code, source, extra = {}) => ({ code, value_paise: 53400, min_subtotal_paise: 53400, status: 'scratched', source_order_id: source, created_at: '2026-12-01T00:00:00Z', ...extra });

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

test('a second credit for the same order is refused, with no way round it', async () => {
  let calls = 0;
  const deps = { mintWalletCredit: async () => { calls += 1; return { code: 'SCRATCH-NEW333', value_paise: 1000, expires_at: 'x' }; }, sendEmail: async () => {} };
  for (const extra of [{}, { status: 'redeemed', redeemed_order_id: 'IC-NEXT' }, { status: 'expired' }]) {
    const db = fakeDb({ cards: [credit('SCRATCH-OLD222', ORDER.razorpay_order_id, extra)] });
    const out = await issueStoreCredit(db, { order_id: 'JST80', amount: 10, allow_another: true, dry_run: false }, deps);
    assert.equal(out.status, 409);
    assert.equal(out.already, true);
    assert.match(out.error, /SCRATCH-OLD222 ₹534 .*A second one cannot be issued/);
  }
  assert.equal(calls, 0);
});

test('credit given on a linked order counts too, in both directions', async () => {
  const link = (meta) => [{ title: 'Influencing the Masses', qty: 1, ...meta }];
  const cases = [
    { _replacement: { original_order_id: ORDER.razorpay_order_id } }, { _clone: { of: ORDER.razorpay_order_id } }, { _split: { of: ORDER.razorpay_order_id } },
  ];
  for (const meta of cases) {
    const child = { ...ORDER, id: 'u2', razorpay_order_id: 'IC-R-20261201-AAAAA', cart_items: link(meta) };
    const onChild = await issueStoreCredit(fakeDb({ orders: [ORDER, child], cards: [credit('SCRATCH-OLD222', child.razorpay_order_id)] }), { order_id: 'JST80', amount: 10, dry_run: false });
    assert.equal(onChild.status, 409, JSON.stringify(meta));
    assert.match(onChild.error, /given on IC-R-20261201-AAAAA/);
    const onParent = await issueStoreCredit(fakeDb({ orders: [ORDER, child], cards: [credit('SCRATCH-OLD222', ORDER.razorpay_order_id)] }), { order_id: 'AAAAA', amount: 10, dry_run: false });
    assert.equal(onParent.status, 409, JSON.stringify(meta));
  }
  const other = await issueStoreCredit(fakeDb({ cards: [credit('SCRATCH-OLD222', 'IC-SOMEONE-ELSE')] }), { order_id: 'JST80', amount: 10 });
  assert.equal(other.status, 200, 'another customer\'s credit does not block');
});

test('two people issuing at the same moment: only one credit is made', async () => {
  const db = fakeDb();
  const go = () => issueStoreCredit(db, { order_id: 'JST80', amount: 534, dry_run: false }, { sendEmail: async () => {}, creditsFor: async () => [] });
  const out = await Promise.all([go(), go(), go()]);
  assert.deepEqual(out.map((o) => o.status).sort(), [200, 409, 409]);
  assert.equal(db.tables.scratch_cards.length, 1);
  assert.match(out.find((o) => o.status === 409).error, /already issued.*Nothing more was issued/);
});

test('nothing is issued when the check itself cannot be made', async () => {
  const deps = { mintWalletCredit: async () => { throw new Error('should not mint'); }, sendEmail: async () => {} };
  for (const fail of ['scratch_cards', 'return_requests']) {
    const out = await issueStoreCredit(fakeDb({ fail }), { order_id: 'JST80', amount: 10, dry_run: false }, deps);
    assert.equal(out.status, 503, fail);
    assert.match(out.error, /nothing was issued/);
  }
});

test('a return that will give its own credit is pointed out', async () => {
  const ret = { order_id: 'u1', status: 'pickup_scheduled', refund_method: 'wallet', refund_status: 'awaiting_return_delivery', refund_amount_paise: 53400 };
  assert.equal((await issueStoreCredit(fakeDb({ returns: [ret] }), { order_id: 'JST80' })).return_credit_due, 534);
  assert.equal((await issueStoreCredit(fakeDb({ returns: [{ ...ret, status: 'cancelled' }] }), { order_id: 'JST80' })).return_credit_due, 0);
});

test('a return on an order that already has credit gives only what is left', async () => {
  const { issueReturnWallet } = require('./return-auto-refund');
  const ret = (paise) => ({ id: 'r1', order_id: 'u1', order_display_id: ORDER.razorpay_order_id, refund_amount_paise: paise, refund_status: 'refunding', created_at: '2026-12-10T00:00:00Z' });
  const run = async (paise, cards) => {
    const row = ret(paise); const db = fakeDb({ cards, returns: [row] });
    return { out: await issueReturnWallet(db, row, ORDER, { atPickup: true }), row, cards: db.tables.scratch_cards };
  };
  const none = await run(53400, []);
  assert.equal(none.cards.length, 1); assert.equal(none.cards[0].value_paise, 53400);
  const covered = await run(53400, [credit('SCRATCH-OLD222', ORDER.razorpay_order_id)]);
  assert.equal(covered.cards.length, 1, 'no second credit');
  assert.equal(covered.out.already, true);
  assert.equal(covered.row.refund_status, 'wallet_issued'); assert.equal(covered.row.wallet_code, 'SCRATCH-OLD222');
  const part = await run(53400, [credit('SCRATCH-OLD222', ORDER.razorpay_order_id, { value_paise: 10000, min_subtotal_paise: 10000 })]);
  assert.equal(part.cards.length, 2); assert.equal(part.cards[1].value_paise, 43400);
  assert.equal(part.row.wallet_code, part.cards[1].code);
});

test('credit codes: same order same code, not guessable without the secret, typed easily', () => {
  const { creditCode } = require('./return-refund');
  const env = { ADMIN_TOKEN_SECRET: 's1' };
  assert.equal(creditCode('IC-1', 0, 0, env), creditCode('IC-1', 0, 0, env));
  assert.notEqual(creditCode('IC-1', 0, 0, env), creditCode('IC-1', 1, 0, env));
  assert.notEqual(creditCode('IC-1', 0, 0, env), creditCode('IC-1', 0, 0, { ADMIN_TOKEN_SECRET: 's2' }));
  assert.match(creditCode('IC-1', 0, 0, env), /^SCRATCH-[A-HJ-NP-Z2-9]{6}$/);
  assert.notEqual(creditCode('IC-1', 0, 0, {}), creditCode('IC-1', 0, 0, {}), 'random when there is no secret');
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

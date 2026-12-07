'use strict';
const test = require('node:test');
const assert = require('node:assert');
const TC = require('./ticket-cod-cancel');

const ticket = (o = {}) => ({ ticket_no: 'TKT-NR2AGA', category: 'change_cancel', customer_email: 'debashis1433@gmail.com', customer_phone: '7022376046', message: 'By mistake the order got placed. Please cancel the order.', ...o });
const order = (o = {}) => ({ id: 'uuid-1', razorpay_order_id: 'IC-CW-20261207-L0X99', status: 'cod_pending', customer_email: 'debashis1433@gmail.com', customer_phone: '+917022376046', tracking_id: null, cart_items: [{ title: 'Designing Data-Intensive Applications' }], ...o });
const ok = (over = {}) => TC.eligible({ ticket: ticket(over.ticket), order: 'order' in over ? over.order : order(over.o), intent: over.intent || 'cancel_request', text: over.text || 'By mistake the order got placed. Please cancel the order.' });

test('TKT-NR2AGA: COD, not shipped, asked to cancel → eligible', () => {
  assert.deepStrictEqual(ok(), { ok: true });
  assert.deepStrictEqual(ok({ ticket: { customer_email: 'other@x.com' } }), { ok: true }, 'phone alone matches');
});

test('anything else stays with a person', () => {
  assert.strictEqual(ok({ intent: 'address_change' }).ok, false);
  assert.strictEqual(ok({ text: 'please change the delivery address or cancel' }).ok, false, 'mentions address');
  assert.strictEqual(ok({ text: 'wrong pincode, cancel it' }).ok, false);
  assert.strictEqual(ok({ text: 'I do not want it any more' }).ok, false, 'never wrote cancel');
  assert.strictEqual(ok({ ticket: { category: 'damaged_wrong' } }).ok, false);
  assert.strictEqual(ok({ order: null }).ok, false);
  assert.strictEqual(ok({ ticket: { customer_email: 'x@y.com', customer_phone: '9999999999' } }).ok, false, 'contact not the order\'s');
  assert.strictEqual(ok({ o: { status: 'paid', razorpay_payment_id: 'pay_1' } }).ok, false, 'prepaid');
  assert.strictEqual(ok({ o: { status: 'partial_cod_pending', advance_paid_paise: 5000 } }).ok, false, 'partial COD');
  assert.strictEqual(ok({ o: { advance_paid_paise: 5000 } }).ok, false, 'advance captured');
  assert.strictEqual(ok({ o: { tracking_id: '1234567890' } }).ok, false, 'AWB booked');
  assert.strictEqual(ok({ o: { shipment_moved_at: '2026-12-08T00:00:00Z' } }).ok, false);
  assert.strictEqual(ok({ o: { status: 'shipped' } }).ok, false);
  assert.strictEqual(ok({ o: { status: 'cancelled' } }).ok, false);
  assert.strictEqual(ok({ o: { razorpay_order_id: 'IC-R-20261207-AAAAA' } }).ok, false, 'replacement');
});

test('cancelCod: atomic guarded update, NimbusPost order cancelled, customer told', async () => {
  const calls = [];
  const q = (table) => {
    const st = { table, ops: [] };
    const b = {
      update(v) { st.ops.push(['update', v]); return b; },
      eq(c, v) { st.ops.push(['eq', c, v]); return b; },
      in(c, v) { st.ops.push(['in', c, v]); return b; },
      is(c, v) { st.ops.push(['is', c, v]); return b; },
      select() { return b; },
      maybeSingle() { calls.push(st); return Promise.resolve({ data: { id: 'uuid-1' }, error: null }); },
      then(r, j) { calls.push(st); return Promise.resolve({ error: null }).then(r, j); },
    };
    return b;
  };
  const told = [];
  const r = await TC.cancelCod({ db: { from: q }, now: () => Date.parse('2026-12-08T00:00:00Z'),
    cancelNimbusOrder: async (id) => { told.push(['np', id]); return { ok: true }; },
    notifyOrderCancelled: async (o, opt) => { told.push(['notify', o.status, opt.kind]); } }, order());
  assert.deepStrictEqual(r, { ok: true, np: 'cancelled' });
  const first = calls[0].ops;
  assert.deepStrictEqual(first[0], ['update', { status: 'cancelled' }]);
  assert.ok(first.some((o) => o[0] === 'is' && o[1] === 'tracking_id' && o[2] === null), 'only while no AWB');
  assert.ok(first.some((o) => o[0] === 'in' && o[1] === 'status'));
  assert.deepStrictEqual(told, [['np', 'IC-CW-20261207-L0X99'], ['notify', 'cancelled', 'customer']]);
});

test('cancelCod: order booked meanwhile → not cancelled, nobody told', async () => {
  const b = { update() { return b; }, eq() { return b; }, in() { return b; }, is() { return b; }, select() { return b; }, maybeSingle: async () => ({ data: null, error: null }) };
  let told = 0;
  const r = await TC.cancelCod({ db: { from: () => b }, cancelNimbusOrder: async () => { told += 1; }, notifyOrderCancelled: async () => { told += 1; } }, order());
  assert.strictEqual(r.ok, false);
  assert.strictEqual(told, 0);
});

test('the ticket job cancels only under the auto-close switch, before drafting a reply', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../support-ticket-ai-scheduled.js'), 'utf8');
  assert.match(src, /if \(intent !== 'cancel_request' \|\| !\(settings\.close \|\| dryRun\)\) return false;/);
  assert.match(src, /if \(dryRun\) \{ out\.would_cod_cancel\.push/);
  assert.match(src, /A\.staffClose\(deps, \{ id: t\.id, resolution: TC\.closeText\(order\) \}\)/);
  assert.match(TC.closeText(order()), /cancelled as you asked.*nothing was charged/);
});

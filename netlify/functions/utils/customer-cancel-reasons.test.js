const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const R = require('./customer-cancel-reasons');
const read = (p) => fs.readFileSync(path.join(__dirname, '../../../public', p), 'utf8');

test('the window customers see has exactly the same list', () => {
  const src = read('js/cancel-reason.js');
  const block = src.slice(src.indexOf('var REASONS = ['), src.indexOf('];') + 1);
  // eslint-disable-next-line no-new-func
  const page = new Function(`${block}; return REASONS;`)();
  assert.deepEqual(page, R.REASONS.map((r) => [r.code, r.label]));
});

test('every customer cancel button asks for the reason and sends it', () => {
  const auth = read('js/auth.js');
  for (const fn of ['iacCancelOrder', 'iacUnpickedCancel', 'iacLateCancel']) {
    const body = auth.slice(auth.indexOf(`window.${fn} = async`)).split('\n  };\n')[0];
    assert.match(body, /await askCancelReason\(/, fn);
    assert.match(body, /if \(!why\) return;/, fn);
    assert.match(body, /order_id: orderId, \.\.\.why/, fn);
  }
  assert.match(read('order-help/index.html'), /cancel-reason\.js/);
});

test('a reason must be from the list; "not listed" needs a comment', () => {
  assert.match(R.readCustomerReason({ cancel_reason: 'nonsense' }).error, /choose a reason/i);
  assert.match(R.readCustomerReason({ cancel_reason: 'other', cancel_comment: ' ' }).error, /comments/i);
  assert.equal(R.readCustomerReason({ cancel_reason: 'other', cancel_comment: 'moving  city' }).text, 'My reason is not listed here: moving city');
  assert.equal(R.readCustomerReason({ cancel_reason: 'mistake' }).text, 'I ordered by mistake');
  assert.ok(R.readCustomerReason({ cancel_reason: 'price', cancel_comment: 'x'.repeat(900) }).text.length < 400);
});

test('a page opened before this change can still cancel', () => {
  assert.deepEqual(R.readCustomerReason({}).text, R.NOT_GIVEN);
});

test('no label can be mistaken for our own "out of stock" cancels', () => {
  const { oosCancel } = require('./stock-health');
  for (const r of R.REASONS) assert.doesNotMatch(r.label, /stock/i);
  if (oosCancel) {
    const o = { status: 'cancelled', cancellation_reason: 'My reason is not listed here: you are out of stock' };
    assert.equal(oosCancel({ ...o, cancellation_source: 'customer' }), false);
  }
});

test('the WhatsApp bot fills in the same list', () => {
  assert.deepEqual(R.BOT_REASON_PARAMS.reason.enum, [...R.REASONS.map((r) => r.code), 'not_said']);
  assert.equal(R.botReasonText({ reason: 'not_said' }), R.NOT_GIVEN);
  assert.equal(R.botReasonText({ reason: 'too_slow' }), 'I was hoping for a shorter delivery time');
  assert.equal(R.botReasonText({ reason: 'other', reason_text: 'exam is over' }), 'My reason is not listed here: exam is over');
  assert.equal(R.botReasonText(undefined), R.NOT_GIVEN);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const window = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../../public/admin/payment-info.js'), 'utf8'),
  { window, document: { addEventListener() {} } });
const { describe, html } = window.adminPayment;
const order = id => ({ status: 'shipped', razorpay_payment_id: id });

test('order panel uses the gateway reference even when shipping status has changed', () => {
  for (const [id, gateway, ref] of [['pay_ABcd12','Razorpay','pay_ABcd12'], ['T123','PhonePe','T123'], ['cf_1234','Cashfree','1234']]) {
    const info = describe(order(id));
    assert.equal(info.gateway, gateway);
    assert.equal(info.ref, ref);
    assert.equal(info.label, 'Payment reference');
    assert.match(html(order(id), 'partial', String), /Advance gateway/);
  }
});

test('order, link and manual markers do not become payment references', () => {
  for (const id of ['cf_order_123', 'plink:plink_xyz', 'IC-W-123_L1']) {
    assert.notEqual(describe(order(id)).label, 'Payment reference');
  }
  for (const id of [null, 'prepaid:456', 'manual:paid', 'cod:123']) {
    const info = describe(order(id));
    assert.equal(info.ref, '');
    assert.equal(info.gateway, '');
    assert.doesNotMatch(html(order(id), 'online_paid', String), /<button/);
  }
  assert.equal(html(order(null), 'cod', String), '');
});

test('a pending Cashfree checkout uses the shared pending_phonepe status without claiming payment', () => {
  const pending = { status: 'pending_partial_phonepe', cart_items: [{ _gateway: 'cashfree' }] };
  assert.equal(describe(pending).gateway, 'Cashfree');
  assert.match(html(pending, 'partial', String), /Awaiting payment/);
  assert.doesNotMatch(html(pending, 'partial', String), /<button/);
});

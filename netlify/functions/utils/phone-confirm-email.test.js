'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { plan } = require('../admin-phone-confirm-email')._test;

const o = (id, over = {}) => ({ id, razorpay_order_id: id, status: 'shipped', customer_name: 'Ruhi K', customer_email: 'R@x.in', customer_phone: '98113265855', ...over });

test('one email per customer; delivered, fixed, emailed and no-email orders skipped', () => {
  const { emails, skipped } = plan([
    o('IC-1'), o('IC-2'),
    o('IC-3', { customer_email: 'b@x.in', status: 'paid', customer_name: 'Gangaram P' }),
    o('IC-4', { customer_email: 'c@x.in', status: 'delivered' }),
    o('IC-5', { customer_email: 'd@x.in', customer_phone: '9811326585' }),
    o('IC-6', { customer_email: '' }),
    o('IC-7', { customer_email: 'e@x.in' }),
  ], new Set(['e@x.in']));
  assert.deepEqual(emails.map((e) => [e.to, e.orders]), [['r@x.in', ['IC-1', 'IC-2']], ['b@x.in', ['IC-3']]]);
  assert.match(emails[0].html, /orders IC-1 and IC-2 from Ink &amp; Chai\. They have been shipped\./);
  assert.match(emails[0].subject, /orders IC-1, IC-2$/);
  assert.doesNotMatch(emails[1].html, /shipped/);
  assert.match(emails[1].html, /Hi Gangaram,/);
  assert.deepEqual(skipped.map((s) => s.order_id), ['IC-4', 'IC-5', 'IC-6', 'IC-7']);
});

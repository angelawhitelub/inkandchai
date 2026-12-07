'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTrackingUrl } = require('./tracking-url');

test('international courier list: India Post, Delhivery and DHL each get a link that opens on the number', () => {
  const u = (courier) => buildTrackingUrl({ courier, awb: 'EE123456789IN', orderNumber: 'IC-1' });
  for (const svc of ['India Post', 'India Post International Tracked Packet', 'India Post International Air Parcel', 'India Post International Speed Post Merchandise']) {
    assert.equal(u(svc), 'https://t.17track.net/en#nums=EE123456789IN');
  }
  assert.equal(u('Delhivery'), 'https://www.delhivery.com/track-v2/package/EE123456789IN');
  assert.equal(u('DHL'), 'https://www.dhl.com/in-en/home/tracking.html?tracking-id=EE123456789IN&submit=1');
  assert.equal(u('Aramex'), 'https://inkandchai.in/track/?id=IC-1');
});

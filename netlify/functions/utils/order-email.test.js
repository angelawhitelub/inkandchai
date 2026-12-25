const test = require('node:test');
const assert = require('node:assert');
process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-secret-for-order-email';
const { _test } = require('../admin-order-email');
const handler = _test.handle;
const { buildRawMime } = require('./ses-send');

const event = (body, key = process.env.ADMIN_SECRET) => ({ httpMethod: 'POST', path: '/.netlify/functions/admin-order-email', headers: { 'x-admin-key': key }, body: JSON.stringify(body) });
function deps(email = 'asha@example.com') {
  const sent = []; const kv = {};
  const q = { select: () => q, eq: () => q, limit: async () => ({ data: email === null ? [] : [{ id: 'u', razorpay_order_id: 'IC-1', customer_email: email }], error: null }) };
  return { sent, db: { from: () => q }, store: { get: async (k) => kv[k], setJSON: async (k, v) => { kv[k] = v; } }, sendEmail: async (m) => { sent.push(m); return { ok: true }; } };
}
const mail = { order_id: 'ic-1', subject: 'About your order', text: 'Hi Asha,\n\nLine one\nline <two>.' };

test('dry run is the default; a real send goes once to the address on the order', async () => {
  const d = deps();
  const dry = JSON.parse((await handler(event(mail), d)).body);
  assert.equal(dry.dry_run, true); assert.equal(dry.to, 'asha@example.com'); assert.equal(d.sent.length, 0);
  assert.equal((await handler(event({ ...mail, dry_run: false }), d)).statusCode, 200);
  assert.equal((await handler(event({ ...mail, dry_run: false }), d)).statusCode, 409);
  assert.equal(d.sent.length, 1);
  assert.match(d.sent[0].html, /<p[^>]*>Hi Asha,<\/p><p[^>]*>Line one<br>line &lt;two&gt;\.<\/p>/);
});

test('refused: no key, no such order, no email on the order, no text', async () => {
  assert.ok([401, 403].includes((await handler(event(mail, 'wrong'), deps())).statusCode));
  assert.equal((await handler(event(mail), deps(null))).statusCode, 404);
  assert.equal((await handler(event(mail), deps(''))).statusCode, 400);
  assert.equal((await handler(event({ ...mail, text: '' }), deps())).statusCode, 400);
});

test('Reply-To is in the raw email only when asked for', () => {
  const raw = (o) => Buffer.from(buildRawMime({ from: 'a@x.in', to: 'b@x.in', subject: 's', html: 'h', attachments: [], ...o }), 'base64').toString();
  assert.match(raw({ replyTo: 'me@x.in' }), /\r\nReply-To: me@x\.in\r\n/);
  assert.doesNotMatch(raw({}), /Reply-To/);
  assert.ok(_test.toHtml('a').startsWith('<div'));
});

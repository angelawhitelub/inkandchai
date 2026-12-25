/**
 * The customer invoice (public/js/auth.js) must show the GST-registered
 * address, and must never show the owner's home (the courier pickup point).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

function renderInvoice(order) {
  const src = fs.readFileSync(path.join(__dirname, '../../../public/js/auth.js'), 'utf8');
  const start = src.indexOf('window.iacDownloadInvoice = function');
  const end = src.indexOf('// ── Cancel order block', start);
  assert.ok(start > 0 && end > start, 'invoice function not found in auth.js');
  let html = '';
  const window = { open: () => ({ document: { write: (h) => { html = h; }, close() {} } }) };
  // eslint-disable-next-line no-new-func
  new Function('window', 'escHtml', 'splitInfoClient', 'isReplacementOrderClient', 'isFreeCopyClient', 'alert', 'document', src.slice(start, end))(
    window, (s) => String(s ?? ''), () => ({}), () => false, () => false, (m) => { throw new Error(m); }, {},
  );
  window.iacDownloadInvoice(order);
  return html;
}

test('invoice: Sold By is the GST-registered address', () => {
  const html = renderInvoice({
    status: 'delivered', created_at: '2026-12-06T10:00:00Z', razorpay_order_id: 'IC-TEST', amount_paise: 48900,
    customer_name: 'Test Reader', customer_address: '1 Test Street, Pune 411001', tracking_id: '1',
    cart_items: [{ title: 'A Book', price: 489, qty: 1 }],
  });
  const soldBy = html.slice(html.indexOf('Sold By'), html.indexOf('Ship To</h4>'));
  assert.match(soldBy, /2379, Third Floor, Kucha Meer Hashim/);
  assert.match(soldBy, /Turkman Gate, Near Masjid/);
  assert.match(soldBy, /New Delhi, Delhi – 110006/);
  assert.doesNotMatch(html, /Ansari Road|2969|Mai Dass|9625836117/);
});

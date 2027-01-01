'use strict';
// The admin's Payment Links page (public/admin/payment-links.js), run on a stand-in for the page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ADMIN = path.join(__dirname, '../../../public/admin');
const code = fs.readFileSync(path.join(ADMIN, 'payment-links.js'), 'utf8');
const html = fs.readFileSync(path.join(ADMIN, 'index.html'), 'utf8');
const link = (o) => ({ id: 'PL-AAAAAAAA', url: 'https://inkandchai.in/pay/PL-AAAAAAAA/sig', state: 'open', at: 1, by: 'owner', amount: 49950, phone: '9800000000', name: 'Asha Kumar', order: '', purpose: 'Extra delivery charge', until: Date.parse('2027-01-09T23:59:00+05:30'), pressed: 0, ended: 0, cancelled_by: '', payment: '', utr: '', refunded: 0, twice: false, ...o });
const settle = () => new Promise((r) => setTimeout(r, 5));

/** Opens the page. `server(body)` answers it: body null = the list was asked for. */
function open(server, orders = []) {
  const els = {}; const hears = {};
  const el = (id) => {
    // Every box the script looks for has to be on the real page.
    assert.ok(html.includes(`id="${id}"`), `#${id} is missing in index.html`);
    return els[id] || (els[id] = { id, value: id === 'lkDays' ? '7' : '', textContent: '', innerHTML: '', className: '', style: {}, classList: { contains: () => true }, scrollIntoView() {}, focus() {}, addEventListener: (t, fn) => { hears[`${id} ${t}`] = fn; } });
  };
  const asked = []; let tick;
  const ctx = {
    document: { getElementById: el, hidden: false }, console, setTimeout, Date, Intl, Error, encodeURIComponent,
    setInterval: (fn) => { tick = fn; }, navigator: { clipboard: { writeText: async (t) => asked.push(['copied', t]) } },
    esc: (v) => String(v).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`), confirm: () => true, alert: (t) => asked.push(['alert', t]), prompt() {},
    allOrders: orders, switchTab: (t) => asked.push(['tab', t]), foldOrderPanel() {}, isOrderId: (v) => /^IC-\d{8}-\w{5}$/.test(v),
    adminFetch: async (url, o = {}) => {
      const body = o.body ? JSON.parse(o.body) : null; asked.push([url.split('/').pop(), body]);
      const d = url.includes('get-orders') ? { orders } : await server(body);
      return { ok: !d.error, status: d.error ? 400 : 200, json: async () => d };
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(code, ctx);
  const press = (lk, id) => { const b = { dataset: { lk, id }, textContent: '' }; hears['tab-paylinks click']({ target: { closest: () => b } }); return b; };
  return { els: new Proxy({}, { get: (_, id) => el(id) }), asked, ctx, press, tick: () => tick(), type: (id) => hears[`${id} change`](), submit: () => hears['lkForm submit']({ preventDefault() {} }) };
}

test('a link cancelled while the list is being loaded again shows as cancelled at once', async () => {
  let answer; let state = 'open';
  const p = open((body) => (body ? new Promise((r) => { answer = r; }) : { links: [link({ state })] }));
  await p.ctx.loadPaymentLinks();
  assert.match(p.els.lkOut.innerHTML, /Not paid yet/);
  p.press('cancel', 'PL-AAAAAAAA');
  await settle();
  p.tick(); await settle();                          // the once-a-minute look still finds it open
  answer({ link: link({ state: 'cancelled', ended: 2, cancelled_by: 'owner' }) }); await settle();
  assert.match(p.els.lkOut.innerHTML, /Cancelled/);
  assert.doesNotMatch(p.els.lkOut.innerHTML, /Not paid yet/);
  p.press('remove', 'PL-AAAAAAAA'); await settle(); p.tick(); await settle();
  answer({ removed: 'PL-AAAAAAAA' }); await settle();
  assert.match(p.els.lkOut.innerHTML, /No payment links yet/);
});

test('a new link: what was typed is sent, the message is ready, and it is listed once', async () => {
  let saved = [];
  const p = open(async (body) => { if (!body) return { links: saved }; const l = link({ phone: body.phone, name: body.name }); saved = [l]; await p.ctx.loadPaymentLinks(true); return { link: l }; });
  await p.ctx.loadPaymentLinks();
  p.els.lkAmount.value = '499.50'; p.els.lkPhone.value = '9800000000'; p.els.lkName.value = 'Asha Kumar'; p.els.lkPurpose.value = 'Extra delivery charge';
  await p.submit();
  assert.deepEqual({ ...p.asked.find((a) => a[1] && a[1].action)[1] }, { action: 'create', days: '7', amount: '499.50', phone: '9800000000', name: 'Asha Kumar', purpose: 'Extra delivery charge', order: '' });
  const made = p.els.lkMade.innerHTML;
  assert.match(made, /Link ready: ₹499\.50 for Asha Kumar/);
  assert.match(made, /Hi Asha, here is your payment link from Ink and Chai:\nhttps:\/\/inkandchai\.in\/pay\/PL-AAAAAAAA\/sig\n\nAmount: ₹499\.50\nFor: Extra delivery charge\nPlease pay by 9 January 2027\./);
  assert.match(made, /https:\/\/wa\.me\/919800000000\?text=Hi%20Asha/);
  assert.equal(p.els.lkOut.innerHTML.match(/<tr><td>/g).length, 1);
  assert.equal(p.els.lkAmount.value + p.els.lkPhone.value, '');
});

test('a number abroad keeps its own country code; a name or purpose cannot put code on the page', async () => {
  const p = open(() => ({ links: [link({ phone: '+12025550123', name: '<img src=x onerror=alert(1)>', purpose: '<script>' })] }));
  await p.ctx.loadPaymentLinks();
  assert.match(p.els.lkOut.innerHTML, /https:\/\/wa\.me\/12025550123\?text=/);
  assert.doesNotMatch(p.els.lkOut.innerHTML, /<img|<script/);
});

test('an order number fills in its customer; a wrong one makes no link', async () => {
  const order = { id: '1', razorpay_order_id: 'IC-20261222-ABCDE', customer_name: 'Ravi Shah', customer_phone: '9811111111', amount_paise: 64900, created_at: '2026-12-22T10:00:00Z' };
  const p = open(() => ({ links: [] }), [order]);
  await p.ctx.loadPaymentLinks();
  p.els.lkOrder.value = 'abcde'; p.type('lkOrder'); await settle();
  assert.deepEqual([p.els.lkOrder.value, p.els.lkName.value, p.els.lkPhone.value], ['IC-20261222-ABCDE', 'Ravi Shah', '9811111111']);
  p.els.lkOrder.value = 'zzzzz'; p.type('lkOrder'); p.els.lkAmount.value = '10'; await p.submit();
  assert.match(p.els.lkSay.textContent, /Correct the order number/);
  assert.equal(p.asked.some((a) => a[1] && a[1].action), false);
  // From the order's side panel it starts clean, with that customer.
  p.ctx.paymentLinkForOrder('IC-20261222-ABCDE');
  assert.deepEqual([p.els.lkAmount.value, p.els.lkPhone.value, p.els.lkOrder.value, p.els.lkSay.textContent], ['', '9811111111', 'IC-20261222-ABCDE', '']);
});

test('the page is in the menu, in the employee’s list behind its box, and in the order panel', () => {
  assert.match(html, /data-tab="paylinks" href="\/admin\/#paylinks"/);
  assert.match(html, /const TABS = \[[^\]]*'paylinks'/);
  assert.match(html, /STAFF_TABS = new Set\(\[[^\]]*'paylinks'/);
  assert.match(html, /STAFF_TAB_NEEDS = \{[^}]*paylinks: 'payment_links'/);
  assert.match(html, /tab === 'paylinks' && _authed\) loadPaymentLinks\(\)/);
  const panel = fs.readFileSync(path.join(ADMIN, 'order-panel.js'), 'utf8');
  assert.match(panel, /may\('payment_links'\) \? btn\('💳 Payment link', "paymentLinkForOrder\(/);
});

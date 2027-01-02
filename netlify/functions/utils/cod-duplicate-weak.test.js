'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const risk = require('./cod-risk');
const weak = require('./cod-weak-address');
const dupCheck = require('./duplicate-check');
const elig = require('../check-cod-eligibility');

const PK = { slug: 'peer-e-kamil-in-roman-english-by-umera-ahmad', title: 'Peer e Kamil in Roman English (Roman Urdu) by Umera Ahmad', qty: 1 };
const NOW = Date.parse('2026-12-17T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const emptyStore = { get: async () => null };
const noRto = async () => ({ blocked: false });

test('weak address: no number and 6 words or fewer in the typed address field', () => {
  assert.equal(weak.weakAddress('Kharadi, Pune, Maharashtra, 411014'), true);
  assert.equal(weak.weakAddress('Near masjid gali, Aligarh, Uttar Pradesh, 202001'), true);
  assert.equal(weak.weakAddress('one two three four five six seven, Pune, Maharashtra, 411014'), false);
  assert.equal(weak.weakAddress('Flat 4B Sunrise, Pune, Maharashtra, 411014'), false);
  assert.equal(weak.weakAddress('H.No 12, Aligarh, Uttar Pradesh, 202001'), false);
});

test('rule scope: off by default, books by slug or product link, whole site', () => {
  assert.equal(weak.cleanRule(null).mode, 'off');
  const r = weak.cleanRule({ mode: 'books', slugs: ['https://inkandchai.in/product/peer-e-kamil-in-roman-english-by-umera-ahmad/', 'BAD SLUG!', ''] });
  assert.deepEqual(r.slugs, ['peer-e-kamil-in-roman-english-by-umera-ahmad']);
  assert.equal(weak.ruleCovers(r, [PK]), true);
  assert.equal(weak.ruleCovers(r, [{ url: '/product/peer-e-kamil-in-roman-english-by-umera-ahmad/' }]), true);
  assert.equal(weak.ruleCovers(r, [{ slug: 'other-book' }]), false);
  assert.equal(weak.ruleCovers({ mode: 'all', slugs: [] }, [{ slug: 'x' }]), true);
  assert.equal(weak.ruleCovers({ mode: 'off', slugs: [] }, [PK]), false);
});

test('weak-address gate: full COD only, partial stays open, past delivery exempts', async () => {
  const rule = { mode: 'all', slugs: [] };
  const addr = 'Kharadi, Pune, Maharashtra, 411014';
  const base = { store: emptyStore, codBlockedForCustomer: noRto, findDuplicate: async () => ({ duplicate: false }), rule, pins: null };
  const g = await risk.codGate({}, { cart: [PK], phone: '9999999999', address: addr, mode: 'cod' }, { ...base, deliveredBefore: async () => false });
  assert.equal(g.code, 'cod_weak_address');
  assert.equal(g.partial_ok, true);
  assert.equal((await risk.codGate({}, { cart: [PK], phone: '9999999999', address: addr, mode: 'partial' }, { ...base, deliveredBefore: async () => false })).blocked, false);
  assert.equal((await risk.codGate({}, { cart: [PK], phone: '9999999999', address: addr, mode: 'cod' }, { ...base, deliveredBefore: async () => true })).blocked, false);
  assert.equal((await risk.codGate({}, { cart: [PK], phone: '9999999999', address: 'Flat 4B, Pune, Maharashtra, 411014', mode: 'cod' }, { ...base, deliveredBefore: async () => false })).blocked, false);
  // Switched off (no KV value): never blocks.
  assert.equal((await risk.codGate({}, { cart: [PK], phone: '9999999999', address: addr, mode: 'cod' }, { ...base, rule: undefined, deliveredBefore: async () => false })).blocked, false);
});

test('duplicate order: COD and partial COD both refused, online only', async () => {
  const findDuplicate = async (_db, q) => {
    assert.equal(q.windowH, 72);
    assert.equal(q.skipDelivered, true);
    return { duplicate: true, titles: [PK.title], hours: 2 };
  };
  for (const mode of ['cod', 'partial']) {
    const g = await risk.codGate({}, { cart: [PK], phone: '9999999999', mode }, { store: emptyStore, codBlockedForCustomer: noRto, findDuplicate });
    assert.equal(g.code, 'cod_duplicate');
    assert.ok(!g.partial_ok);
    assert.deepEqual(g.titles, [PK.title]);
  }
  // A broken lookup fails open.
  const broken = async () => { throw new Error('db down'); };
  assert.deepEqual(await risk.codGate({}, { cart: [PK], phone: '9999999999' }, { store: emptyStore, codBlockedForCustomer: noRto, findDuplicate: broken }), { blocked: false });
});

test('duplicate match: 72 h window, a delivered earlier order is a re-buy', () => {
  const rows = [{ id: 'IC-1', status: 'delivered', created_at: ago(30), cart_items: [PK] }];
  assert.equal(dupCheck.matchDuplicates([PK], rows, NOW, { windowH: 72, skipDelivered: true }).duplicate, false);
  assert.equal(dupCheck.matchDuplicates([PK], rows, NOW, { windowH: 72 }).duplicate, true);
  const live = [{ id: 'IC-2', status: 'shipped', created_at: ago(60), cart_items: [PK] }];
  assert.equal(dupCheck.matchDuplicates([PK], live, NOW, { windowH: 72, skipDelivered: true }).duplicate, true);
  assert.equal(dupCheck.matchDuplicates([PK], live, NOW, { windowH: 24 }).duplicate, false);
});

test('check-cod-eligibility passes cart, address and mode; answers partial_ok and titles', async () => {
  const seen = [];
  const codGate = async (_db, q) => { seen.push(q); return q.mode === 'partial' ? { blocked: false } : { blocked: true, code: 'cod_duplicate', message: 'm', titles: ['T'], hours: 1 }; };
  const ev = (body) => ({ httpMethod: 'POST', headers: {}, body: JSON.stringify(body) });
  const r = JSON.parse((await elig._handle(ev({ phone: '9999999999', cart: [PK], address: 'A, B, C, 110002' }), { db: {}, codGate, overLimit: async () => false })).body);
  assert.equal(r.cod_blocked, true);
  assert.equal(r.partial_ok, false);
  assert.deepEqual(r.titles, ['T']);
  assert.equal(seen[0].mode, 'cod');
  assert.equal(seen[0].address, 'A, B, C, 110002');
  const p = JSON.parse((await elig._handle(ev({ phone: '9999999999', cart: [PK], mode: 'partial' }), { db: {}, codGate, overLimit: async () => false })).body);
  assert.equal(p.cod_blocked, false);
  // Over the rate limit: open.
  const o = JSON.parse((await elig._handle(ev({ phone: '9999999999', cart: [PK] }), { db: {}, codGate, overLimit: async () => true })).body);
  assert.equal(o.cod_blocked, false);
});

test('checkout is two steps: payment hidden until "Deliver to this address" asks the server (owner, 17 Dec 2026)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '../../../public/checkout/index.html'), 'utf8');
  assert.ok(html.includes('<div id="paymentBlock" style="display:none;">'), 'payment block starts hidden');
  assert.ok(html.includes('onclick="deliverHere()"'));
  assert.ok(html.includes("if (_pb) _pb.style.display = _checkoutStep === 2 ? '' : 'none';"), 'renderSummary never shows it in step 1');
  const rs = html.slice(html.indexOf('function renderSummary'), html.indexOf('function esc(s)'));
  assert.ok(rs.includes('applyCountryUi();\n  applyCodGateUi();'), 'gate applied after the country rules');
  const dh = html.slice(html.indexOf('async function deliverHere()'), html.indexOf('function changeAddress()'));
  assert.ok(dh.includes('collectAddr()') && dh.includes("fetchCodGate(addr, 'cod', 5000)") && dh.includes('setCheckoutStep(2)'));
  assert.ok(dh.indexOf('collectAddr()') < dh.indexOf('fetchCodGate') && dh.indexOf('fetchCodGate') < dh.indexOf('setCheckoutStep(2)'));
  const ui = html.slice(html.indexOf('function applyCodGateUi()'), html.indexOf('// "Online payment only" popup:'));
  assert.ok(ui.includes("hide('btnCOD')") && ui.includes("if (!g.partial_ok) { hide('btnPartial')"));
  assert.ok(/var _checkoutStep = 1;/.test(html) && /var _codGate = null;/.test(html), 'var, so an early renderSummary cannot throw');
});

test('short address is fine where short addresses usually get delivered (pincode counts from delivered orders)', async () => {
  const R = require('./address-risk');
  const model = R.buildModel([
    'Ramnagar, Gaya, Bihar, 823001', 'Bhusunda, Gaya, Bihar, 823001', 'House 4 Station Road, Gaya, Bihar, 823001',
    'Flat 2 Tower B, Pune, Maharashtra, 411014', 'Flat 3 Tower C, Pune, Maharashtra, 411014', 'Plot 9 Lane 4, Pune, Maharashtra, 411014',
    'Flat 5, Pune, Maharashtra, 411014', 'Flat 6, Pune, Maharashtra, 411014', 'Kharadi, Pune, Maharashtra, 411014',
    'Ward 2, Leh, Ladakh, 194101', 'Ward 3, Leh, Ladakh, 194101',
  ]);
  assert.deepEqual(model.pins['823001'], [3, 2]);
  assert.deepEqual(model.pins['411014'], [6, 1]);
  assert.equal(model.pins['194101'], undefined, 'under 3 deliveries: not judged');
  assert.equal(weak.shortIsNormalHere('Mohanpur, Gaya, Bihar, 823001', model.pins), true);   // 67% short there
  assert.equal(weak.shortIsNormalHere('Kharadi, Pune, Maharashtra, 411014', model.pins), false); // 17%
  assert.equal(weak.shortIsNormalHere('Somewhere, Leh, Ladakh, 194101', model.pins), false);
  assert.equal(weak.shortIsNormalHere('Kharadi, Pune, Maharashtra, 411014', null), false);   // no model: every short address counts
  const deps = { rule: { mode: 'all', slugs: [] }, pins: model.pins, deliveredBefore: async () => false };
  assert.equal((await weak.weakAddressGate({}, { cart: [PK], phone: '9999999999', address: 'Mohanpur, Gaya, Bihar, 823001' }, deps)).blocked, false);
  const g = await weak.weakAddressGate({}, { cart: [PK], phone: '9999999999', address: 'Kharadi, Pune, Maharashtra, 411014' }, deps);
  assert.equal(g.blocked, true);
  assert.ok(!/address/i.test(g.message), 'the customer is not told it is the address');
  assert.ok(/non-delivery/.test(g.message));
});

test('checkout never tells the customer the address is the reason', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '../../../public/checkout/index.html'), 'utf8');
  const ui = html.slice(html.indexOf('function applyCodGateUi()'), html.indexOf('// "Online payment only" popup:'));
  const weakPart = ui.slice(ui.indexOf("g.code === 'cod_weak_address'"), ui.indexOf('} else {', ui.indexOf("g.code === 'cod_weak_address'")));
  assert.ok(weakPart.includes('To avoid non-delivery of your order'));
  const shown = weakPart.replace("'cod_weak_address'", '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!/address/i.test(shown), 'customer-facing text does not mention the address');
  const pop = html.slice(html.indexOf('function codConfirmChoice('), html.indexOf('// ── Address check before the payment step'));
  assert.ok(!pop.includes('house / flat number') && !pop.includes('Edit address'));
});

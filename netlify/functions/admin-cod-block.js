/**
 * Owner's COD blocklist (29 Nov 2026: "block this order from ordering further
 * cod orders"). KV catalog `cod-blocklist` { entries: [{ phone, email, name,
 * reason, order_id, at }] }. A listed phone (last 10 digits) or email gets no
 * COD and no partial COD anywhere (utils/cod-risk codGate: cod-order,
 * create-order, phonepe-create-order, check-cod-eligibility) and the WhatsApp
 * bot never auto-pushes their COD order. Prepaid is untouched.
 *
 * GET -> { entries }
 * POST { action:'add', phone?, email?, name?, reason?, order_id? }
 * POST { action:'remove', phone?, email? }
 */
const { requireAdmin } = require('./utils/admin-auth');
const { last10, BLOCKLIST_KEY, readBlocklist } = require('./utils/cod-risk');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

/** Pure: the list after adding (merged with an entry for the same phone/email) or removing. */
function apply(entries, { action, phone, email, name, reason, order_id: orderId }, now = new Date().toISOString()) {
  const p = last10(phone);
  const e = clean(email, 120).toLowerCase();
  const ph = p.length === 10 ? p : '';
  const em = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(e) ? e : '';
  if (!ph && !em) throw new Error('Give a 10-digit phone or an email.');
  const same = (x) => (ph && x.phone === ph) || (em && x.email === em);
  const rest = (entries || []).filter((x) => x && !same(x));
  if (action === 'remove') return rest;
  const old = (entries || []).find((x) => x && same(x)) || {};
  return [{
    phone: ph || old.phone || '', email: em || old.email || '',
    name: clean(name, 80) || old.name || '', reason: clean(reason, 200) || old.reason || '',
    order_id: clean(orderId, 40) || old.order_id || '', at: now,
  }, ...rest].slice(0, 2000);
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = requireAdmin(event, CORS); if (block) return block;
  const store = require('@netlify/blobs').getStore('catalog');
  try {
    if (event.httpMethod === 'GET') return json(200, { entries: await readBlocklist(store) });
    let body = {};
    try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
    if (!['add', 'remove'].includes(body.action)) return json(400, { error: 'action must be add or remove' });
    let entries;
    try { entries = apply(await readBlocklist(store), body); } catch (e) { return json(400, { error: e.message }); }
    await store.setJSON(BLOCKLIST_KEY, { entries, updated_at: new Date().toISOString() });
    return json(200, { entries });
  } catch (e) {
    return json(500, { error: e.message });
  }
};

exports._test = { apply };

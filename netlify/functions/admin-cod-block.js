/**
 * Owner's COD blocklist (29 Nov 2026: "block this order from ordering further
 * cod orders"). KV catalog `cod-blocklist` { entries: [{ phone, email, name,
 * reason, order_id, at }] }. A listed phone (last 10 digits) or email gets no
 * COD and no partial COD anywhere (utils/cod-risk codGate: cod-order,
 * create-order, phonepe-create-order, check-cod-eligibility) and the WhatsApp
 * bot never auto-pushes their COD order. Prepaid is untouched.
 *
 * Entries can also carry ips: [{ ip, at }] -- the shopper IP of a blocked
 * order (utils/order-ip), honoured for IP_BLOCK_DAYS, COD only.
 *
 * GET -> { entries }       GET ?lookup=<order no. | IP> -> { ip, orders }
 * POST { action:'add', phone?, email?, ip?, name?, reason?, order_id? }
 *      (an order_id adds that order's recorded IP unless with_ip:false)
 * POST { action:'remove', phone?, email?, ip? }
 * POST { action:'address_rule', mode:'off'|'books'|'all', slugs:[...] }
 *   weak address -> no full COD (utils/cod-weak-address), KV `cod-address-rule`.
 * POST { action:'fake_rule', on:true|false }
 *   fake / missing address -> no full COD (utils/cod-fake-address).
 * GET ?fake=1 -> { rule, total, rows }: who that rule stopped (45 days) and
 *   what they did next.
 */
const { requireAdmin } = require('./utils/admin-auth');
const { last10, BLOCKLIST_KEY, readBlocklist, IP_BLOCK_DAYS } = require('./utils/cod-risk');
const weak = require('./utils/cod-weak-address');
const fake = require('./utils/cod-fake-address');
/** { built_at, counts } of the nightly read of returned parcels (utils/returned-address), or null. */
const returnedCounts = async () => { const i = await require('./utils/returned-address').readIndex(); return i ? { built_at: i.built_at, ...i.counts } : null; };
const { IP_RE, readOrderIp, ordersFromIp } = require('./utils/order-ip');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

/** Pure: the list after adding (merged with an entry for the same phone/email/IP) or removing. */
function apply(entries, { action, phone, email, ip, name, reason, order_id: orderId }, now = new Date().toISOString()) {
  const p = last10(phone);
  const e = clean(email, 120).toLowerCase();
  const ph = p.length === 10 ? p : '';
  const em = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(e) ? e : '';
  const addr = clean(ip, 45).toLowerCase();
  const ipOk = IP_RE.test(addr) ? addr : '';
  if (!ph && !em && !ipOk) throw new Error('Give a 10-digit phone, an email or an IP address.');
  const hasIp = (x) => Array.isArray(x.ips) && x.ips.some((y) => y && y.ip === ipOk);
  const same = (x) => (ph && x.phone === ph) || (em && x.email === em) || (!ph && !em && ipOk && hasIp(x));
  const rest = (entries || []).filter((x) => x && !same(x));
  if (action === 'remove') return rest;
  const old = (entries || []).find((x) => x && same(x)) || {};
  // An IP is re-dated each time it is blocked again (blocks run IP_BLOCK_DAYS).
  const ips = [...(ipOk ? [{ ip: ipOk, at: now }] : []), ...(old.ips || []).filter((y) => y && y.ip !== ipOk)].slice(0, 20);
  return [{
    phone: ph || old.phone || '', email: em || old.email || '',
    ...(ips.length ? { ips } : {}),
    name: clean(name, 80) || old.name || '', reason: clean(reason, 200) || old.reason || '',
    order_id: clean(orderId, 40) || old.order_id || '', at: now,
  }, ...rest].slice(0, 2000);
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = requireAdmin(event, CORS); if (block) return block;
  const store = require('@netlify/blobs').getStore('catalog');
  try {
    if (event.httpMethod === 'GET') {
      // ?lookup=<order no. or IP>: that order's IP and every recorded order from it.
      const q = clean((event.queryStringParameters || {}).lookup, 60);
      if (q) {
        const isIp = IP_RE.test(q) && /[.:]/.test(q);
        const rec = isIp ? null : await readOrderIp(q, { store });
        const ip = isIp ? q.toLowerCase() : (rec && rec.ip) || '';
        return json(200, { lookup: q, ip, ua: rec && rec.ua || '', orders: ip ? await ordersFromIp(ip, { store }) : [] });
      }
      if ((event.queryStringParameters || {}).fake) {
        const { createClient } = require('@supabase/supabase-js');
        const db = process.env.SUPABASE_URL ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY) : null;
        return json(200, { rule: await fake.readRule(store), google: !!process.env.GOOGLE_MAPS_API_KEY, ...(await fake.recent(db)), returned: await returnedCounts() });
      }
      return json(200, { entries: await readBlocklist(store), ip_block_days: IP_BLOCK_DAYS, address_rule: await weak.readRule(store) });
    }
    let body = {};
    try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
    if (body.action === 'address_rule') {
      if (!weak.MODES.includes(body.mode)) return json(400, { error: 'mode must be off, books or all' });
      const rule = weak.cleanRule({ mode: body.mode, slugs: body.slugs, updated_at: new Date().toISOString() });
      if (rule.mode === 'books' && !rule.slugs.length) return json(400, { error: 'add at least one book link or slug' });
      await store.setJSON(weak.RULE_KEY, rule);
      return json(200, { address_rule: rule });
    }
    if (body.action === 'fake_rule') {
      if (typeof body.on !== 'boolean') return json(400, { error: 'on must be true or false' });
      const rule = { ...(await fake.readRule(store)), on: body.on, updated_at: new Date().toISOString() };
      await store.setJSON(fake.RULE_KEY, rule);
      return json(200, { rule });
    }
    if (!['add', 'remove'].includes(body.action)) return json(400, { error: 'action must be add or remove' });
    // Blocking from an order takes that order's recorded IP with it.
    let ipFrom = '';
    if (body.action === 'add' && body.order_id && !body.ip && body.with_ip !== false) {
      const rec = await readOrderIp(body.order_id, { store });
      if (rec && rec.ip) { body = { ...body, ip: rec.ip }; ipFrom = body.order_id; }
    }
    let entries;
    try { entries = apply(await readBlocklist(store), body); } catch (e) { return json(400, { error: e.message }); }
    await store.setJSON(BLOCKLIST_KEY, { entries, updated_at: new Date().toISOString() });
    return json(200, { entries, ip_block_days: IP_BLOCK_DAYS, ip: body.ip || '', ip_from: ipFrom });
  } catch (e) {
    return json(500, { error: e.message });
  }
};

exports._test = { apply };

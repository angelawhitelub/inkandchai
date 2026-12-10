/**
 * WhatsApp's answer for every template message, kept per message in the WA_LOG
 * Durable Object (worker/wa-log.js) and shown on the order in the admin.
 *
 * Sends are noticed in worker/index.js's fetch patch, so every sender is
 * covered without touching it. Receipts come from Meta's webhook (whatsapp-bot).
 * Nothing here may break a send: every failure is logged and swallowed.
 */
const bindings = require('../../../worker/shims/runtime-bindings');

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const ORDER_ID = /\bIC-[A-Z0-9]+(?:-[A-Z0-9]+)*/i;

function stub() {
  const ns = bindings.get('WA_LOG');
  return ns ? ns.get(ns.idFromName('main')) : null;
}

async function call(body, ms = 3000) {
  const s = stub();
  if (!s) return null;
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('timed out')), ms); });
  try {
    const res = await Promise.race([s.fetch('https://wa-log.internal/', { method: 'POST', body: JSON.stringify(body) }), late]);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

/** { phone, tpl, ref, awb } of a template send, or null when this fetch is not one. */
function describeSend(input, init) {
  try {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'graph.facebook.com' || !/\/(marketing_)?messages\/?$/.test(url.pathname)) return null;
    if (!init || String(init.method || 'GET').toUpperCase() !== 'POST' || typeof init.body !== 'string') return null;
    const b = JSON.parse(init.body);
    const phone = last10(b.to);
    if (b.messaging_product !== 'whatsapp' || b.type !== 'template' || !b.template || phone.length < 7) return null;
    const texts = (b.template.components || []).filter((c) => c.type !== 'header')
      .flatMap((c) => (c.parameters || []).map((p) => String(p.text || p.payload || '')));
    const ref = (texts.map((t) => t.match(ORDER_ID)).find(Boolean) || [])[0];
    // The shipped template names no order; its AWB sits right before the link.
    const awb = b.template.name === 'order_shipped' && texts.length >= 4 ? texts[texts.length - 2] : '';
    return { phone, tpl: String(b.template.name), ref: ref ? ref.toUpperCase() : '', awb: /\d/.test(awb) ? awb : '' };
  } catch { return null; }
}

async function recordSend(sent, res, now = Date.now()) {
  try {
    const data = await res.json().catch(() => ({}));
    const id = data && data.messages && data.messages[0] && data.messages[0].id;
    const e = (data && data.error) || {};
    await call({ op: 'send', row: id
      ? { ...sent, wamid: id, at: now }
      : { ...sent, wamid: `err:${now}:${Math.random().toString(36).slice(2)}`, at: now, code: String(e.code || res.status), why: String(e.message || 'refused').slice(0, 200) } });
  } catch (err) { console.error('[wa-log] send not recorded:', err.message); }
}

async function recordReceipts(body) {
  const rows = [];
  for (const entry of (body && body.entry) || []) for (const ch of (entry && entry.changes) || []) {
    for (const st of (ch && ch.value && ch.value.statuses) || []) {
      const err = (st.errors || [])[0] || {};
      rows.push({
        wamid: st.id, phone: last10(st.recipient_id), status: st.status, at: (Number(st.timestamp) * 1000) || Date.now(),
        ...(st.status === 'failed' ? { code: String(err.code || ''), why: String((err.error_data && err.error_data.details) || err.title || '').slice(0, 200) } : {}),
      });
    }
  }
  if (!rows.length) return 0;
  try { await call({ op: 'receipts', rows }); } catch (err) { console.error('[wa-log] receipts not recorded:', err.message); }
  return rows.length;
}

const LABELS = {
  order_shipped: 'Shipped message', order_in_transit: 'In transit message', order_out_for_delivery: 'Out for delivery message',
  order_delivered: 'Order delivered message', order_cancelled: 'Cancellation message', address_incomplete: 'Address question',
  duplicate_order_check: 'Duplicate order question', cart_reminder: 'Cart reminder', cart_reminder_ig: 'Cart reminder',
};
function label(tpl) {
  if (LABELS[tpl]) return LABELS[tpl];
  if (/^order_confirmed/.test(tpl)) return 'Order confirmation';
  if (/^refund/.test(tpl)) return 'Refund message';
  const s = String(tpl).replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Why it failed, in words the team can act on. */
function reason(code, why) {
  switch (String(code || '')) {
    case '131026': return 'this number may not be on WhatsApp';
    case '131049': case '130472': return 'WhatsApp limited promotional messages to this person';
    case '131050': return 'they stopped promotional messages from us';
    case '131042': return 'payment problem on our WhatsApp account';
    case '130429': case '131048': case '131056': return 'too many messages at once';
    case '131021': return 'this is our own number';
    default: return why ? String(why) : 'no reason given';
  }
}

function stateOf(r) {
  if (r.read_at) return 'read';
  if (r.delivered_at) return 'delivered';
  if (r.failed_at) return 'failed';
  return 'sent';
}

/**
 * The messages belonging to one order, oldest first. A message that names
 * another order is left out; one that names none (in transit, delivered) is
 * kept with `to_number: true`, since it went to this customer's number.
 */
function forOrder(order, rows) {
  const phone = last10(order.phone), id = String(order.id || '').toUpperCase(), awb = String(order.awb || '');
  const from = (Date.parse(order.at) || 0) - 10 * 60000;
  const mine = rows.filter((r) => r.phone === phone && r.at >= from && (!r.ref || r.ref === id));
  return mine
    // A refused first try followed by an accepted one (image or language fallback) is not a failure.
    .filter((r, i) => !(r.failed_at === r.at && mine.slice(i + 1).some((n) => n.at - r.at < 60000 && n.failed_at !== n.at)))
    .map((r) => {
      const state = stateOf(r);
      return {
        label: label(r.tpl), state, at: r.at, done_at: r.read_at || r.delivered_at || r.failed_at || null,
        ...(state === 'failed' ? { code: r.code || '', reason: reason(r.code, r.why) } : {}),
        ...(r.ref || (awb && r.awb === awb) ? {} : { to_number: true }),
      };
    });
}

async function readFor(orders) {
  const phones = [...new Set(orders.map((o) => last10(o.phone)).filter((p) => p.length >= 7))];
  const out = {};
  if (!phones.length) return out;
  const since = Math.min(...orders.map((o) => Date.parse(o.at) || 0)) - 10 * 60000;
  const got = await call({ op: 'read', phones, since }, 8000);
  const by = new Map();
  for (const r of (got && got.rows) || []) by.set(r.phone, [...(by.get(r.phone) || []), r]);
  for (const o of orders) {
    const list = forOrder(o, by.get(last10(o.phone)) || []);
    if (list.length) out[o.id] = list;
  }
  return out;
}

module.exports = { describeSend, recordSend, recordReceipts, readFor, forOrder, stateOf, reason, label, last10 };

/**
 * POST /.netlify/functions/admin-phone-confirm-email   (admin)
 *   { order_ids: ["IC-…", …], dry_run: true }
 *
 * Owner, 7 Dec 2026 ("ok send"): email customers whose order carries a mobile
 * number that is not a valid 10-digit Indian mobile, asking them to reply with
 * the right one so the courier can call. Wording approved by the owner.
 *
 * Each order is read again here. Skipped: delivered / cancelled / refunded /
 * RTO orders, orders whose number is valid by now, orders with no email.
 * One email per customer (orders grouped by email address). Fire-once per
 * email address (KV catalog `phone-confirm-email:sent`). dry_run defaults to
 * TRUE: it lists what would go out and sends nothing.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { sendEmail } = require('./utils/email');
const { indianMobile } = require('./utils/indian-mobile');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const KEY_SENT = 'phone-confirm-email:sent';
const DONE = /delivered|cancel|^refunded$|^refund_|rto|returned/i;   // partially_refunded keeps shipping
const SHIPPED = /shipped|transit|out_for_delivery|pickup|ndr/i;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Pure: orders -> { emails: [{ to, orders, subject, html }], skipped }. */
function plan(orders, sent = new Set()) {
  const groups = new Map();
  const skipped = [];
  for (const o of orders || []) {
    const id = o.razorpay_order_id || o.id;
    const to = String(o.customer_email || '').trim().toLowerCase();
    const why = !to ? 'no email address'
      : DONE.test(String(o.status || '')) ? `order is ${o.status}`
        : indianMobile(o.customer_phone) ? 'number is valid now'
          : sent.has(to) ? 'already emailed'
            : null;
    if (why) { skipped.push({ order_id: id, why }); continue; }
    const g = groups.get(to) || [];
    g.push(o);
    groups.set(to, g);
  }
  const emails = [];
  for (const [to, list] of groups) {
    const ids = list.map((o) => o.razorpay_order_id || o.id);
    const first = String(list[0].customer_name || '').trim().split(/\s+/)[0] || 'there';
    const many = ids.length > 1;
    const idText = many ? `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}` : ids[0];
    const shipped = list.every((o) => SHIPPED.test(String(o.status || '')));
    const phones = [...new Set(list.map((o) => String(o.customer_phone || '').trim() || '(none)'))].join(', ');
    const subject = `Please confirm your mobile number – Ink & Chai ${many ? 'orders' : 'order'} ${ids.join(', ')}`;
    const p = (t) => `<p style="margin:0 0 14px;line-height:1.55">${t}</p>`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#222;max-width:560px">`
      + p(`Hi ${esc(first)},`)
      + p(`Thank you for your ${many ? 'orders' : 'order'} ${esc(idText)} from Ink &amp; Chai.${shipped ? (many ? ' They have been shipped.' : ' It has been shipped.') : ''}`)
      + p(`The mobile number on your ${many ? 'orders' : 'order'}, ${esc(phones)}, is not a valid 10-digit Indian mobile number, so the courier may not be able to call you when they deliver.`)
      + p(`Please reply to this email with your correct 10-digit mobile number and we will update your ${many ? 'orders' : 'order'}.`)
      + p('Thank you,<br>Team Ink &amp; Chai')
      + '</div>';
    emails.push({ to, orders: ids, subject, html });
  }
  return { emails, skipped };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  const block = requireAdmin(event, CORS); if (block) return block;
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  const ids = [...new Set((Array.isArray(body.order_ids) ? body.order_ids : []).map((x) => String(x || '').trim().toUpperCase()).filter(Boolean))].slice(0, 50);
  if (!ids.length) return json(400, { error: 'order_ids required' });
  const dryRun = body.dry_run !== false;
  try {
    const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const { data, error } = await sb.from('orders')
      .select('id, razorpay_order_id, status, customer_name, customer_email, customer_phone')
      .in('razorpay_order_id', ids);
    if (error) throw error;
    const store = require('@netlify/blobs').getStore('catalog');
    const sentList = await store.get(KEY_SENT, { type: 'json' }).catch(() => null);
    const sent = new Set((Array.isArray(sentList) ? sentList : []).map((x) => String(x).toLowerCase()));
    const found = new Set((data || []).map((o) => String(o.razorpay_order_id).toUpperCase()));
    const { emails, skipped } = plan(data || [], sent);
    for (const id of ids) if (!found.has(id)) skipped.push({ order_id: id, why: 'no such order' });
    if (dryRun) return json(200, { dry_run: true, would_send: emails.map((e) => ({ orders: e.orders, subject: e.subject })), skipped });
    const results = [];
    for (const e of emails) {
      const r = await sendEmail({ to: e.to, subject: e.subject, html: e.html }).catch((err) => ({ ok: false, error: err.message }));
      if (r && r.ok) sent.add(e.to);
      results.push({ orders: e.orders, ok: !!(r && r.ok), provider: r && r.provider, error: r && !r.ok ? String(r.error || '').slice(0, 200) : undefined });
    }
    await store.setJSON(KEY_SENT, [...sent].slice(-5000)).catch((err) => console.error('[phone-confirm-email] KV', err.message));
    console.log(`[phone-confirm-email] sent ${results.filter((r) => r.ok).length}/${results.length}`);
    return json(200, { dry_run: false, sent: results.filter((r) => r.ok).length, results, skipped });
  } catch (e) {
    console.error('[phone-confirm-email]', e.message);
    return json(500, { error: e.message });
  }
};

exports._test = { plan };

/**
 * POST /.netlify/functions/admin-order-email   (owner only)
 *   { order_id: "IC-…", subject, text, dry_run }
 *
 * One plain email about one order, from support@, to the address on the order.
 * For the case no template covers (a mistake to explain, an address to
 * confirm). Replies reach the support mailbox like any customer email.
 *
 * `text` is plain: blank line = new paragraph. dry_run defaults to TRUE and
 * returns what would go out. The same text is sent once per order (KV
 * "order-email"), so a repeated click cannot send it twice.
 */
'use strict';

const { createHash } = require('node:crypto');
const { requireAdmin } = require('./utils/admin-auth');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toHtml(text) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#222;max-width:560px;line-height:1.55">${String(text).trim().split(/\n\s*\n/)
    .map((p) => `<p style="margin:0 0 14px">${esc(p.trim()).replace(/\n/g, '<br>')}</p>`).join('')}</div>`;
}

function liveDeps() {
  const { createClient } = require('@supabase/supabase-js');
  return {
    db: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY),
    store: require('@netlify/blobs').getStore('order-email'),
    sendEmail: require('./utils/email').sendEmail,
  };
}

async function handle(event = {}, injected) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  const block = requireAdmin(event, CORS); if (block) return block;
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  const id = String(body.order_id || '').trim().toUpperCase();
  const subject = String(body.subject || '').replace(/\s+/g, ' ').trim();
  const text = String(body.text || '').trim();
  if (!id || subject.length < 5 || text.length < 20) return json(400, { error: 'order_id, subject and text are required' });
  if (subject.length > 200 || text.length > 5000) return json(400, { error: 'The email is too long' });
  try {
    const deps = injected || liveDeps();
    const { data, error } = await deps.db.from('orders').select('id,razorpay_order_id,customer_email').eq('razorpay_order_id', id).limit(1);
    if (error) throw new Error(error.message);
    const order = (data || [])[0];
    if (!order) return json(404, { error: 'No such order' });
    const to = String(order.customer_email || '').trim();
    if (!to) return json(400, { error: 'This order has no email address' });
    const key = `${id}:${createHash('sha256').update(`${subject}\n${text}`).digest('hex').slice(0, 24)}`;
    const before = await deps.store.get(key, { type: 'json' }).catch(() => null);
    if (body.dry_run !== false) return json(200, { dry_run: true, to, subject, html: toHtml(text), already_sent: before?.at || null });
    if (before) return json(409, { error: `This email was already sent on ${before.at}` });
    const r = await deps.sendEmail({ to, subject, html: toHtml(text) });
    if (!r?.ok) return json(502, { error: 'The email was not accepted by any mail provider' });
    await deps.store.setJSON(key, { at: new Date().toISOString(), subject }).catch((e) => console.error('[order-email] KV', e.message));
    console.log(`[order-email] ${id} sent`);
    return json(200, { sent: true, order: id });
  } catch (e) {
    console.error('[order-email]', e.message);
    return json(500, { error: e.message });
  }
}

// The Worker calls handler(event, context): never take that context for test deps.
exports.handler = (event) => handle(event);
exports._test = { handle, toHtml };

/**
 * Scheduled: address-ask-scheduled -- every 15 minutes (jobs.toml)
 *
 * Orders whose delivery address has no house/street are asked for the full
 * address (WhatsApp + email), held from booking meanwhile, and cash on
 * delivery ones are cancelled if it never comes. Rules: utils/address-ask.js.
 * Off until the Worker secret ADDRESS_ASK=on.
 *
 * Over HTTP (owner only) it is a preview: who would be asked, who is waiting,
 * who would be cancelled. Nothing is sent or changed. The one exception:
 * POST { ask_ids: ["IC-..."], send: true } asks those named orders now
 * (without send: a preview of just them). Cancels nothing.
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const ask = require('./utils/address-ask');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
const json = (statusCode, body) => ({ statusCode, headers: { ...CORS, 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

exports.handler = async (event = {}) => {
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
    const blocked = requireAdmin(event, CORS);
    if (blocked) return blocked;
  }
  const dryRun = !fromCron;
  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { sendWhatsApp, sendText, normalizePhone } = require('./utils/whatsapp');
    const { sendEmail } = require('./utils/email');
    const { isOptedOut } = require('./utils/bot-optout');
    const agentQueue = require('./utils/agent-queue');
    const deps = {
      db,
      // The template may have been made as English (en) or English US (en_US).
      sendTemplate: async (m) => {
        const first = process.env.WHATSAPP_ADDRESS_INCOMPLETE_TEMPLATE_LANG || 'en';
        const res = await sendWhatsApp({ ...m, lang: first });
        if (res && !res.ok && res.data && res.data.error && res.data.error.code === 132001) return sendWhatsApp({ ...m, lang: first === 'en' ? 'en_US' : 'en' });
        return res;
      },
      sendText,
      // In-window free text, with the two quick replies.
      sendButtons: async (to, text, titles) => {
        const token = process.env.WHATSAPP_TOKEN;
        const phoneId = process.env.WHATSAPP_PHONE_ID || '1188708014316574';
        if (!token) return { ok: false, error: 'WHATSAPP_TOKEN not set' };
        const res = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messaging_product: 'whatsapp', to: normalizePhone(to), type: 'interactive',
            interactive: { type: 'button', body: { text: String(text).slice(0, 1024) }, action: { buttons: titles.slice(0, 3).map((title, i) => ({ type: 'reply', reply: { id: `addr_${i + 1}`, title } })) } },
          }),
        }).catch((e) => ({ ok: false, error: e.message, json: async () => ({}) }));
        const data = await res.json().catch(() => ({}));
        return res.ok ? { ok: true, data } : { ok: false, status: res.status, data };
      },
      sendEmail,
      isOptedOut: (client, phone) => isOptedOut(client, normalizePhone(phone)),
      logMessage: async (phone, message) => {
        await db.from('bot_messages').insert({ customer_phone: normalizePhone(phone), role: 'bot', message, created_at: new Date().toISOString() });
      },
      cancelCod: async (order, note) => {
        const { signAdminToken } = require('./utils/admin-auth');
        const token = signAdminToken({ sub: 'system:address-ask', role: 'owner', ttlMs: 5 * 60 * 1000 });
        const res = await require('./update-order-status').handler({
          httpMethod: 'POST', headers: { 'x-admin-token': token },
          body: JSON.stringify({ id: order.id, status: 'cancelled', cancel_reason: 'incomplete_address', cancel_note: note }),
        });
        if (res.statusCode !== 200) console.error(`[address-ask] cancel ${order.razorpay_order_id} -> ${res.statusCode} ${String(res.body || '').slice(0, 200)}`);
        return res.statusCode === 200;
      },
      xbBooked: async (order) => {
        const { xbPanelIndex, baseOrderNumber } = require('./utils/booking-guard');
        const row = (await xbPanelIndex()).get(baseOrderNumber(order.razorpay_order_id || order.id));
        return !!(row && row.state === 'booked');
      },
      queue: (phone, reason, text) => agentQueue.add(normalizePhone(phone), { reason, text }),
    };
    if (!fromCron && event.httpMethod === 'POST') {
      let body = {};
      try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
      if (Array.isArray(body.ask_ids)) return json(200, { ok: true, ...(await ask.askNow(deps, body.ask_ids, { dryRun: body.send !== true })) });
    }
    const out = await ask.run(deps, { dryRun });
    console.log(`[address-ask] ${dryRun ? 'preview' : 'run'} asked=${out.asked.length} fixed=${out.fixed.length} cancelled=${out.cancelled.length} team=${out.team.length} waiting=${out.waiting.length} failed=${out.failed.length}`);
    return json(200, { ok: true, ...out });
  } catch (e) {
    console.error('[address-ask]', e);
    return json(500, { ok: false, error: e.message });
  }
};

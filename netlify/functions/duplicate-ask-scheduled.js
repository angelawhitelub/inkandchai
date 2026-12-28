/**
 * Scheduled: duplicate-ask-scheduled
 *
 * Every 15 minutes, sending only 09:00-21:00 IST: WhatsApps each customer whose
 * repeat order is held as a duplicate (utils/duplicate-orders), once per group,
 * asking which order to keep. The WhatsApp bot acts on the answer: cash on
 * delivery duplicates are cancelled, paid ones go to the Bot Inbox agent queue,
 * "both" releases the hold. Rules: utils/duplicate-ask.js.
 *
 * With WHATSAPP_DUPLICATE_ORDER_TEMPLATE set, everyone is asked; without it,
 * only customers who messaged us in the last 23 h (free text is delivered only
 * inside WhatsApp's 24 h window).
 *
 * Over HTTP (owner only) it is always a preview of who would be messaged.
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const ask = require('./utils/duplicate-ask');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
const json = (statusCode, body) => ({ statusCode, headers: { ...CORS, 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

function daytimeIST(now = Date.now()) {
  const h = new Date(now + 330 * 60000).getUTCHours();
  return h >= 9 && h < 21;
}

const API_VER = 'v20.0';

/** Free text with up to three reply buttons (inside the 24 h window only). */
async function sendButtons(to, text, titles) {
  const { normalizePhone } = require('./utils/whatsapp');
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_ID || '1188708014316574';
  if (!token) return { ok: false, error: 'WHATSAPP_TOKEN not set' };
  const res = await fetch(`https://graph.facebook.com/${API_VER}/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: normalizePhone(to),
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: String(text).slice(0, 1024) },
        action: { buttons: titles.slice(0, 3).map((title, i) => ({ type: 'reply', reply: { id: `dup_${i + 1}`, title } })) },
      },
    }),
  }).catch((e) => ({ ok: false, error: e.message, json: async () => ({}) }));
  const data = await res.json().catch(() => ({}));
  return res.ok ? { ok: true, data } : { ok: false, status: res.status, data, error: res.error };
}

exports.handler = async (event = {}) => {
  const fromCron = !event.rawUrl;
  if (!fromCron) {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
    const blocked = requireAdmin(event, CORS);
    if (blocked) return blocked;
  }
  const dryRun = !fromCron;
  if (!dryRun && !daytimeIST()) return json(200, { ok: true, skipped: 'outside 09:00-21:00 IST' });
  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { sendWhatsApp, normalizePhone } = require('./utils/whatsapp');
    const { isOptedOut } = require('./utils/bot-optout');
    const dup = require('./utils/duplicate-orders');
    const logMessage = async (phone, message) => {
      await db.from('bot_messages').insert({
        customer_phone: normalizePhone(phone), role: 'bot', message, created_at: new Date().toISOString(),
      });
    };
    const summary = await ask.sendAsks({
      db,
      holds: () => { dup.resetCache(); return dup.duplicateHolds(); },
      // The template may have been made as English (en) or English US (en_US):
      // Meta answers 132001 for the wrong one, so try the other before failing.
      send: async (m) => {
        const first = process.env.WHATSAPP_DUPLICATE_ORDER_TEMPLATE_LANG || 'en';
        const res = await sendWhatsApp({ ...m, lang: first });
        if (res && !res.ok && res.data && res.data.error && res.data.error.code === 132001) {
          return sendWhatsApp({ ...m, lang: first === 'en' ? 'en_US' : 'en' });
        }
        return res;
      },
      sendButtons,
      isOptedOut: (client, phone) => isOptedOut(client, normalizePhone(phone)),
      logMessage,
    }, { dryRun });
    console.log(`[duplicate-ask] ${dryRun ? 'preview' : 'run'} sent=${summary.sent.length} would_send=${summary.would_send.length} failed=${summary.failed.length} skipped=${summary.skipped.length}`);
    return json(200, { ok: true, ...summary });
  } catch (e) {
    console.error('[duplicate-ask]', e);
    return json(500, { ok: false, error: e.message });
  }
};

exports.sendButtons = sendButtons;
exports.__test = { daytimeIST };

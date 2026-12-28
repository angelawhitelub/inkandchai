/**
 * Scheduled: rto-reship-offer-scheduled
 *
 * Hourly, sending only 09:00-21:00 IST (jobs.toml): asks each prepaid customer
 * whose order the courier has marked RTO, once, on WhatsApp and by email,
 * whether they want the books sent again (free, with another courier) or a
 * refund. The WhatsApp bot and /rto-answer/ take the answer, and the RTO refund
 * job pays only after a refund answer or 48 h of silence. Rules and states:
 * utils/rto-reship.js; what was sent, and older returns on hold: utils/rto-ask.js.
 *
 * WhatsApp needs WHATSAPP_RTO_RESHIP_TEMPLATE (an approved template); without it
 * only customers who wrote to us in the last 23 h get it there.
 *
 * Over HTTP (owner only): GET is a preview of who would be messaged; POST
 * { action: 'release_backlog' } takes the older returns off hold, so the next
 * runs ask them too. Neither sends anything itself.
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const reship = require('./utils/rto-reship');
const rtoAsk = require('./utils/rto-ask');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
/** 09:00-20:59 IST: no customer is woken by it; a night RTO waits for morning. */
function daytimeIST(now = Date.now()) {
  const h = new Date(now + 330 * 60000).getUTCHours();
  return h >= 9 && h < 21;
}
const json = (statusCode, body) => ({ statusCode, headers: { ...CORS, 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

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
    if (!fromCron && event.httpMethod === 'POST') {
      let body = {};
      try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { ok: false, error: 'Invalid JSON' }); }
      if (body.action !== 'release_backlog') return json(400, { ok: false, error: 'Unknown action' });
      return json(200, { ok: true, ...(await rtoAsk.releaseBacklog()) });
    }
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { sendWhatsApp, normalizePhone, sendText } = require('./utils/whatsapp');
    const { isOptedOut } = require('./utils/bot-optout');
    const summary = await reship.sendOffers({
      supabase,
      // The template may have been made as English (en) or English US (en_US):
      // Meta answers 132001 for the wrong one, so try the other before failing.
      send: async (m) => {
        const first = process.env.WHATSAPP_RTO_RESHIP_TEMPLATE_LANG || 'en';
        const res = await sendWhatsApp({ ...m, lang: first });
        if (res && !res.ok && res.data && res.data.error && res.data.error.code === 132001) {
          return sendWhatsApp({ ...m, lang: first === 'en' ? 'en_US' : 'en' });
        }
        return res;
      },
      sendButtons: require('./duplicate-ask-scheduled').sendButtons,
      sendEmail: require('./utils/email').sendEmail,
      lastInboundAt: require('./utils/duplicate-ask').lastInboundAt,
      isOptedOut: (db, phone) => isOptedOut(db, normalizePhone(phone)),
      logMessage: async (phone, message) => {
        await supabase.from('bot_messages').insert({ customer_phone: normalizePhone(phone), role: 'bot', message, created_at: new Date().toISOString() });
      },
      ownerAlert: async (text) => {
        if (process.env.STORE_OWNER_PHONE) await sendText(process.env.STORE_OWNER_PHONE, text).catch(() => {});
      },
    }, { dryRun });
    console.log(`[rto-reship-offer] ${dryRun ? 'preview' : 'run'} sent=${summary.sent.length} would_send=${summary.would_send.length} reshipped=${summary.reshipped.length} on_hold=${summary.on_hold.length} failed=${summary.failed.length} skipped=${summary.skipped.length}`);
    return json(200, { ok: true, ...summary });
  } catch (e) {
    console.error('[rto-reship-offer]', e);
    return json(500, { ok: false, error: e.message });
  }
};

exports.__test = { daytimeIST };

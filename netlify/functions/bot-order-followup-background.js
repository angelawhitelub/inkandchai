/**
 * Scheduled: send a 5-minute "still confirming?" ping to WhatsApp book-order
 * requests placed via the bot.
 *
 * Runs every 2 minutes via netlify.toml. Finds rows in bot_order_requests
 * where follow_up_at <= now(), follow_up_sent_at IS NULL, and the row is
 * still in an actionable state (status=new, no cancel/confirm yet).
 *
 * Design notes:
 *  - Idempotent by follow_up_sent_at: once a row gets its ping, follow_up_sent_at
 *    is set so a second scheduler tick won't re-ping.
 *  - Small batch cap so a backlog never fans out too many messages in one run.
 *  - Uses the store's default WhatsApp number (PHONE_ID) to send from — we don't
 *    track which of the 2 numbers the original conversation used, and the
 *    customer will read replies from either number the same way.
 */

const { createClient } = require('@supabase/supabase-js');
const { normalizePhone } = require('./utils/whatsapp');
const { fetchLinkStatus, parseState, BOT_LINK_DAYS } = require('./utils/phonepe-link');
const { settleBotPayment } = require('./utils/bot-payment');

const PHONE_ID = process.env.WHATSAPP_PHONE_ID || '1188708014316574';
const API_VER  = 'v20.0';
const BATCH    = 25;

async function sendReply(to, text) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) throw new Error('WHATSAPP_TOKEN not set');
  const phone = normalizePhone(to) || to;
  const url = `https://graph.facebook.com/${API_VER}/${PHONE_ID}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'text',
      text: { body: text, preview_url: false },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`WhatsApp send ${res.status}: ${body.slice(0, 200)}`);
  }
}

function buildMessage(row) {
  const orderId = row.order_id || '—';
  const books = (row.books || '').split(',').map(s => s.trim()).filter(Boolean);
  const title = books.length === 1 ? books[0] : `${books[0]}${books.length > 1 ? ` (+${books.length - 1} more)` : ''}`;
  const linkLine = row.payment_mode === 'prepaid' && row.payment_link
    ? `\n\n💳 Pay online here (dispatched as soon as we receive payment):\n${row.payment_link}`
    : (row.payment_mode === 'cod' ? '\n\n💵 Payment mode: Cash on Delivery' : '');
  return (
    `Hi ${row.customer_name || 'there'}! 👋\n\n` +
    `Just checking on your Ink & Chai order:\n` +
    `🆔 ${orderId}\n` +
    `📚 ${title || 'your books'}\n\n` +
    `Reply *YES* to confirm, or *NO* if you'd like to cancel.${linkLine}`
  );
}

// ── Poll unpaid prepaid orders, mark paid and notify ─────────────────────────
// The net under the webhook and the customer's own return (utils/phonepe-link).
// PhonePe links: only ones whose payment page was opened in the last 6 hours (a
// page lives 20 minutes). Razorpay links sent before 22 Dec 2026: first 24 hours.
const COLS = 'id, order_id, customer_phone, customer_name, address, books, amount_paise, payment_mode, razorpay_payment_link_id, payment_status, order_pushed_id, status, customer_cancelled_at';
async function pollPaymentStatuses(db, deps = {}) {
  const now = deps.now || Date.now();
  const q = (like, days) => db.from('bot_order_requests').select(COLS)
    .eq('payment_mode', 'prepaid')
    .like('razorpay_payment_link_id', like)
    .in('payment_status', ['created', 'partially_paid'])
    .gt('created_at', new Date(now - days * 86400000).toISOString())
    .order('created_at', { ascending: false });
  const [pp, rp] = await Promise.all([q('phonepe:IC%', BOT_LINK_DAYS + 1).limit(200), q('plink%', 1).limit(BATCH)]);
  for (const r of [pp, rp]) if (r.error) console.error('[payment-poll] query:', r.error.message);
  const rows = [
    ...(pp.data || []).filter((r) => now - parseState(r.razorpay_payment_link_id).at < 6 * 3600000).slice(0, BATCH),
    ...(rp.data || []),
  ];
  let paid = 0;
  for (const row of rows) {
    try {
      const link = await (deps.fetchLinkStatus || fetchLinkStatus)(row.razorpay_payment_link_id);
      if (link.status === 'paid') {
        if (link.amountPaise && link.amountPaise < Number(row.amount_paise)) { console.warn(`[payment-poll] ${row.order_id}: short payment, left for a person`); continue; }
        const r = await (deps.settleBotPayment || settleBotPayment)(db, row);
        if (!r.already) paid++;
      } else if (link.status === 'expired' || link.status === 'cancelled') {
        await db.from('bot_order_requests').update({ payment_status: link.status }).eq('id', row.id);
      }
    } catch (e) {
      console.error(`[payment-poll] ${row.order_id}:`, e.message);
    }
  }
  return { paid, checked: rows.length };
}

exports.handler = async () => {
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const nowIso = new Date().toISOString();

  // Payment polling runs on every tick — separate from the confirmation ping
  // so a payment gets marked as soon as we notice it.
  let paymentResult = { paid: 0, checked: 0 };
  try { paymentResult = await pollPaymentStatuses(db); }
  catch (e) { console.error('[payment-poll] batch:', e.message); }
  if (paymentResult.checked) {
    console.log(`[payment-poll] checked=${paymentResult.checked} paid=${paymentResult.paid}`);
  }

  const { data: rows, error } = await db
    .from('bot_order_requests')
    .select('id, order_id, customer_phone, customer_name, books, payment_mode, payment_link, follow_up_at')
    .lte('follow_up_at', nowIso)
    .is('follow_up_sent_at', null)
    .is('customer_confirmed_at', null)
    .is('customer_cancelled_at', null)
    .eq('status', 'new')
    .order('follow_up_at', { ascending: true })
    .limit(BATCH);

  if (error) {
    console.error('bot-order-followup query error:', error.message);
    return { statusCode: 500, body: error.message };
  }
  if (!rows?.length) {
    console.log('[followup] no due rows');
    return { statusCode: 200, body: JSON.stringify({ followup: 'no-op', ...paymentResult }) };
  }

  console.log(`[followup] sending ${rows.length} confirmation pings`);
  let sent = 0, failed = 0;
  for (const row of rows) {
    if (!row.customer_phone) { failed++; continue; }
    try {
      await sendReply(row.customer_phone, buildMessage(row));
      await db.from('bot_order_requests')
        .update({ follow_up_sent_at: new Date().toISOString(), status: 'contacted' })
        .eq('id', row.id);
      sent++;
    } catch (e) {
      console.error(`[followup] ${row.order_id} send failed:`, e.message);
      // Mark it sent anyway to prevent retry-loop hammering — we can't tell if
      // it was a permanent (opted-out) or transient failure from just the API
      // error, and Netlify scheduled functions have no per-row backoff. Better
      // to miss a ping than to flood the same number every 2 minutes forever.
      await db.from('bot_order_requests')
        .update({ follow_up_sent_at: new Date().toISOString() })
        .eq('id', row.id);
      failed++;
    }
  }
  return { statusCode: 200, body: JSON.stringify({ sent, failed, ...paymentResult }) };
};

exports._test = { pollPaymentStatuses };

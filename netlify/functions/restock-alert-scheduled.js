/**
 * Scheduled: restock-alert-scheduled -- daily, 10:30 IST (jobs.toml)
 *
 * Owner, 9 Dec 2026: "a system by which i get notified daily which needs to be
 * ordered from publishers or amazon ... both email and whatsapp". Emails and
 * WhatsApps the books waiting in orders no courier has picked up -- copies
 * needed, oldest wait, and each book's stock record from all orders to date
 * (utils/stock-health: missing-book reports and the pickup cycle). Runs after
 * the 10:00 Not Picked Up report, whose live courier check refreshes the
 * pickup state this reads. Read-only on orders; internal recipients only.
 *
 * Config (Worker vars/secrets):
 *   RESTOCK_PHONES     WhatsApp numbers, comma-separated. Default NPU_REPORT_PHONES.
 *   RESTOCK_EMAILS     addresses. Default NPU_REPORT_EMAILS, then DAILY_REPORT_EMAIL.
 *   RESTOCK_MIN_DAYS   default 2: a book is listed once an order for it has
 *                      waited this long (books often out of stock: at once).
 *   RESTOCK_TEMPLATE   default restock_list, UTILITY, with a DOCUMENT header and:
 *       Restock list: {{1}} books ({{2}} copies) are waiting in orders not
 *       picked up yet. The oldest order is {{3}} days old. Full list attached.
 *       - Ink & Chai
 *     Until Meta approves it, the PDF goes as a plain document, which WhatsApp
 *     delivers only inside the 24-hour window; the email always carries it.
 *
 * Admin POST { dry_run: true, min_days?, pdf? } builds the list and says who would
 * get it; pdf: true also returns the PDF (base64) without sending anything.
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { bookStats, restockList, CLASS_LABEL } = require('./utils/stock-health');
const { buildRestockPdf, restockCsv } = require('./utils/restock-pdf');
const { sendEmail } = require('./utils/email');
const { sendWhatsApp, sendDocument, uploadMedia, normalizePhone } = require('./utils/whatsapp');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const list = (v) => String(v || '').split(/[,\s;]+/).map((x) => x.trim()).filter(Boolean);
const escHtml = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ORDER_COLS = 'razorpay_order_id,status,created_at,cart_items,tracking_id,shipment_moved_at,delivered_at,last_courier_status,cancellation_reason,cancellation_source,cancellation_requested_at,refund_items,source';
const NEVER_PLACED = '(pending,payment_failed,created,abandoned,draft,failed)';

function recipients() {
  const phones = [...new Set(list(process.env.RESTOCK_PHONES || process.env.NPU_REPORT_PHONES).map(normalizePhone).filter(Boolean))];
  const emails = [...new Set(list(process.env.RESTOCK_EMAILS || process.env.NPU_REPORT_EMAILS || process.env.DAILY_REPORT_EMAIL)
    .filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))];
  return { phones, emails };
}

/** Only what stock-health reads of a cart line: 36k orders must fit a Worker. */
function slimItem(i) {
  if (!i || typeof i !== 'object') return null;
  const out = {
    title: i.title || i.name || i.product_name || i.product_title || '',
    slug: i.slug || i.handle || i.url || i.product_url || '',
    qty: i.qty || i.quantity || 1,
  };
  if (i._missing === true) out._missing = true;
  if (i._publisher_sourced) out._publisher_sourced = true;
  if (i._replacement) out._replacement = { reason: i._replacement.reason, original_order_id: i._replacement.original_order_id };
  return out;
}
function slimOrder(o) {
  return { ...o, cart_items: (Array.isArray(o.cart_items) ? o.cart_items : []).map(slimItem).filter(Boolean) };
}

async function loadOrders(db) {
  const out = [];
  for (let from = 0; from < 500000; from += 1000) {
    const { data, error } = await db.from('orders').select(ORDER_COLS)
      .not('status', 'in', NEVER_PLACED)
      .order('created_at', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`orders: ${error.message}`);
    // Failed payments never became orders (stock-health skips them too).
    for (const o of data || []) if (!/payment[ _]?failed/i.test(String(o.cancellation_reason || ''))) out.push(slimOrder(o));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function loadMissingTickets(db) {
  const { data, error } = await db.from('support_tickets').select('order_id,category,message').eq('category', 'missing_item').limit(5000);
  if (error) { console.warn('[restock-alert] tickets:', error.message); return []; }
  return data || [];
}

function emailHtml({ rows, copies, oldestDays, minDays, when, shortCount, publisherCount }) {
  const shown = rows.slice(0, 60);
  const td = 'padding:3px 8px;border-bottom:1px solid #eee;';
  return `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#222;max-width:720px;">
    <h2 style="margin:0 0 6px;font-size:18px;">Books to order: ${rows.length} (${copies} copies)</h2>
    <p style="color:#666;margin:0 0 14px;font-size:12px;">${when} IST</p>
    <p style="margin:0 0 10px;">These books are in orders no courier has picked up yet (waiting ${minDays}+ days, or a book we are often short of). The oldest order is <strong>${oldestDays} days</strong> old. ${shortCount} of them are often out of stock; ${publisherCount} have the Publisher Sourced badge.</p>
    <p style="margin:0 0 12px;color:#555;font-size:12px;">Stock record comes from every order to date: missing-book reports per delivery, and how quickly the last 60 days' orders were picked up. The full list is attached (PDF and CSV).</p>
    <table style="border-collapse:collapse;font-size:13px;">
      <tr style="background:#f3efe8;"><th style="${td}text-align:right;">Copies</th><th style="${td}text-align:left;">Book</th><th style="${td}text-align:right;">Oldest</th><th style="${td}text-align:left;">Stock record</th><th style="${td}text-align:left;">Order from</th></tr>
      ${shown.map((r) => `<tr><td style="${td}text-align:right;font-weight:700;">${r.copies}</td><td style="${td}">${escHtml(r.title)}</td><td style="${td}text-align:right;${r.oldest_days >= 7 ? 'color:#b02020;' : ''}">${r.oldest_days}d</td><td style="${td}${r.class === 'short' ? 'color:#b02020;font-weight:700;' : ''}">${escHtml(CLASS_LABEL[r.class] || r.class)}</td><td style="${td}">${r.source === 'Publisher' ? 'Publisher' : 'Amazon/other'}</td></tr>`).join('')}
    </table>${rows.length > shown.length ? `<p style="color:#666;font-size:12px;">…and ${rows.length - shown.length} more in the attachments.</p>` : ''}
  </div>`;
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }

  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { body = {}; }
  let minDays = Math.round(Number(body.min_days ?? process.env.RESTOCK_MIN_DAYS ?? 2));
  minDays = Number.isFinite(minDays) ? Math.min(30, Math.max(0, minDays)) : 2;
  const dryRun = body.dry_run === true;
  const { phones, emails } = recipients();
  const now = Date.now();

  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const [orders, tickets] = await Promise.all([loadOrders(db), loadMissingTickets(db)]);
    const books = bookStats({ orders, tickets, now });
    const rows = restockList(books, { minDays });
    const counts = {};
    for (const b of books.values()) counts[b.class] = (counts[b.class] || 0) + 1;

    const generatedAt = new Date(now);
    const pdf = await buildRestockPdf(rows, { minDays, generatedAt });
    const when = generatedAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    const day = generatedAt.toISOString().slice(0, 10);
    const filename = `books-to-order-${day}.pdf`;
    const shortCount = rows.filter((r) => r.class === 'short').length;
    const publisherCount = rows.filter((r) => r.source === 'Publisher').length;
    const summary = {
      books: rows.length, copies: pdf.copies, oldest_days: pdf.oldestDays, min_days: minDays, short_books: shortCount,
      orders_read: orders.length, missing_tickets: tickets.length, stock_record: counts,
    };

    if (dryRun) {
      return json(200, {
        dry_run: true, ...summary, would_email: emails, would_whatsapp: phones, pdf_bytes: pdf.bytes.length,
        // { dry_run, pdf: true }: the PDF itself, for the owner to download now.
        ...(body.pdf === true ? { filename, pdf_base64: Buffer.from(pdf.bytes).toString('base64') } : {}),
        top: rows.slice(0, 15).map((r) => ({ title: r.title, copies: r.copies, oldest_days: r.oldest_days, record: r.class, source: r.source })),
      });
    }
    if (!rows.length) {
      console.log('[restock-alert] nothing to order — not sent');
      return json(200, { sent: false, reason: 'nothing waiting', ...summary });
    }

    const email = [];
    for (const to of emails) {
      const r = await sendEmail({
        to,
        subject: `📚 Books to order: ${rows.length} (${pdf.copies} copies, oldest ${pdf.oldestDays}d) · ${when}`,
        html: emailHtml({ rows, copies: pdf.copies, oldestDays: pdf.oldestDays, minDays, when, shortCount, publisherCount }),
        attachments: [
          { filename, content: Buffer.from(pdf.bytes), contentType: 'application/pdf' },
          { filename: `books-to-order-${day}.csv`, content: Buffer.from(restockCsv(rows), 'utf8'), contentType: 'text/csv' },
        ],
      }).catch((e) => ({ ok: false, error: e.message }));
      email.push({ to, ok: !!(r && r.ok !== false), error: r && r.error });
    }

    const whatsapp = [];
    if (phones.length) {
      const media = await uploadMedia(pdf.bytes, { mime: 'application/pdf', filename });
      const template = process.env.RESTOCK_TEMPLATE || 'restock_list';
      const params = [rows.length, pdf.copies, pdf.oldestDays];
      const caption = `Books to order: ${rows.length} books, ${pdf.copies} copies waiting in orders not picked up. Oldest: ${pdf.oldestDays} days. Most copies first. - Ink & Chai`;
      for (const to of phones) {
        // 1. The template with the PDF as its header -- reaches the number any time.
        if (media.ok) {
          const withPdf = await sendWhatsApp({ to, template, params, headerDocument: { id: media.id, filename } });
          if (withPdf.ok) { whatsapp.push({ to, ok: true, via: 'template + pdf' }); continue; }
        }
        // 2. The PDF as a plain document: only inside the 24 h window.
        const doc = media.ok ? await sendDocument(to, { id: media.id, filename, caption }) : { ok: false };
        whatsapp.push({
          to, ok: !!doc.ok, via: doc.ok ? 'pdf' : undefined,
          error: doc.ok ? undefined : `template "${template}" not approved yet and the number has not messaged us in 24 h — the list is in the email`,
        });
      }
    }

    console.log(`[restock-alert] ${rows.length} books / ${pdf.copies} copies; email ${email.filter((e) => e.ok).length}/${email.length}, whatsapp ${whatsapp.filter((w) => w.ok).length}/${whatsapp.length}`);
    return json(200, { sent: true, ...summary, email, whatsapp });
  } catch (e) {
    console.error('[restock-alert]', e);
    return json(500, { error: e.message });
  }
};

exports._test = { emailHtml, slimItem, slimOrder, recipients };

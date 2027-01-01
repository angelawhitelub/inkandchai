/**
 * Scheduled: complaint-labels-scheduled -- daily 16:00 IST (jobs.toml); 16:15
 * tries again only if nothing went out at 16:00.
 *
 * Owner, 1 Jan 2027: "auto prioritise order if customer complaints regarding non
 * pickup ... send me labels of those customers automatically daily at 4:00pm".
 * Emails the owner one PDF (pick list, then labels) for the customers who
 * complained and whose order no courier has picked up, with what each of them
 * said, and WhatsApps them the same PDF. Nothing goes to a customer, and
 * nothing is booked, cancelled or changed at a courier.
 *
 * Each label goes out once per AWB: a second copy is how an order gets packed
 * twice. Orders still waiting stay in the email's list with the day their label
 * went out.
 *
 * Owner, same night: "filter orders which are either cancelled / too old (past
 * 20 days) / still not picked after last scan". So no label when
 *   - the order or its booking is cancelled, or the customer asked for that or
 *     for the money back (cancelled orders are not on the list at all);
 *   - the order is older than 20 days;
 *   - the courier's latest scan does not say "not picked up": asked now, or
 *     its saved scan of the last 24 hours when it gives no answer.
 * They are listed apart in the email. An order with no courier yet has no label;
 * the 9 PM run books those first.
 *
 * Owner, 2 Jan 2027: unpaid COD orders are cancelled when the customer asks on
 * WhatsApp (cod-chat-cancel-scheduled), and customers on the shop's own number are
 * told "today or tomorrow" (utils/team-replies). The email says what was done, and
 * lists everyone else who asked to cancel, also those who never complained.
 *
 * Config (Worker vars/secrets; the repository is public, so no numbers here):
 *   COMPLAINT_LABEL_EMAILS  default NPU_REPORT_EMAILS, then DAILY_REPORT_EMAIL, then STORE_OWNER_EMAIL
 *   COMPLAINT_LABEL_PHONES  default STORE_OWNER_PHONE
 *   LABEL_TEMPLATE          default packing_labels_pdf (utils/labels-whatsapp)
 *
 * Owner over HTTP:
 *   GET                 who is on the list now; asks no courier, sends nothing
 *   POST {dry_run:true} everything except sending: couriers asked, PDF built
 *   POST {send:true}    send it now
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { listNotPicked, REPORT_DAYS } = require('./utils/not-picked-up-list');
const { checkPickups, gentle } = require('./utils/pickup-live');
const C = require('./utils/pickup-complaints');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const DAY = 86400e3;
const KEEP_LABELS = 60 * DAY;
const SCAN_FRESH = DAY;                 // a saved scan older than this says nothing about today
const MAX_LABELS = 120;                 // about 8 MB, so it still fits in an email; the rest go tomorrow, longest wait first
const TEAM_FRESH = 20 * 3600e3;         // the shop's own WhatsApp counts as read today
const MAIL_LIMIT = 9 * 1024 * 1024;     // bigger attachments are refused by the mail companies
const LAST_TRY = 16 * 60 + 10;          // from 16:10 IST there is no later run today

const ist = (ms) => new Date(ms + 5.5 * 3600e3);
const istDate = (ms) => ist(ms).toISOString().slice(0, 10);
const istMinutes = (ms) => ist(ms).getUTCHours() * 60 + ist(ms).getUTCMinutes();
const dayName = (ms) => ist(ms).toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const list = (v) => String(v || '').split(/[,\s;]+/).map((x) => x.trim()).filter(Boolean);
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function recipients(env = process.env) {
  const { normalizePhone } = require('./utils/whatsapp');
  return {
    emails: [...new Set(list(env.COMPLAINT_LABEL_EMAILS || env.NPU_REPORT_EMAILS || env.DAILY_REPORT_EMAIL || env.STORE_OWNER_EMAIL).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))],
    phones: [...new Set(list(env.COMPLAINT_LABEL_PHONES || env.STORE_OWNER_PHONE).map(normalizePhone).filter(Boolean))],
  };
}

/** Pure. The marked rows, sorted by what has to happen with them. Said "pickup" first, then longest wait. */
function groups(rows, marks, now = Date.now()) {
  const g = { fresh: [], sent: [], unbooked: [], voided: [], decide: [], old: [] };
  for (const r of rows) {
    const mark = marks[r.order_id];
    if (!mark) continue;
    const x = { ...r, mark };
    const awb = String(r.tracking_id || '').trim();
    if (mark.cancel === true) g.decide.push(x);
    else if (C.tooOld(r.created_at, now)) g.old.push(x);
    else if (!awb || r.bucket === 'not_booked') g.unbooked.push(x);
    else if (r.courier_cancelled) g.voided.push(x);
    else if (mark.label_awb === awb) g.sent.push(x);
    else g.fresh.push(x);
  }
  const first = (a, b) => (a.mark.kind === 'pickup' ? 0 : 1) - (b.mark.kind === 'pickup' ? 0 : 1) || String(a.created_at).localeCompare(String(b.created_at));
  for (const l of Object.values(g)) l.sort(first);
  return g;
}

/** The courier's saved scan says "not picked up" and is from the last 24 hours. */
const waitingAtLastScan = (r, now) => r.confirmed === true && now - Date.parse(r.checked_at || 0) < SCAN_FRESH;

// ── the email ────────────────────────────────────────────────────────────────

const waited = (r) => plural(Math.max(1, Math.floor(Number(r.age_hours || 0) / 24)), 'day');
const payName = { prepaid: 'paid', cod: 'COD', partial_cod: 'part paid', replacement: 'replacement' };
const box = (title, note, body) => `<h3 style="margin:22px 0 2px;font-size:16px;color:#222;">${title}</h3>${note ? `<p style="margin:0 0 8px;color:#666;font-size:13px;">${note}</p>` : ''}${body}`;

function rowHtml(r, extra = '', { cancel = false } = {}) {
  const m = r.mark;
  const who = [r.customer_name, r.customer_phone].filter(Boolean).map(esc).join(' · ');
  const words = (cancel && m.cancel_text) || m.text;
  const said = words ? `“${esc(words)}”` : cancel ? 'Asked to cancel or for the money back' : 'Marked by hand';
  const where = cancel && m.cancel_text ? `${esc(m.cancel_via)}, ${dayName(m.cancel_at)}`
    : `${esc((m.via || []).join(', '))}${(m.via || []).length ? ', ' : ''}${dayName(m.text_at || m.last_at || m.cancel_at)}${m.times > 1 ? ` (${m.times} messages)` : ''}${m.ticket ? ` · ${esc(m.ticket)}` : ''}`;
  return `<div style="border-top:1px solid #e6e0d6;padding:9px 0;">
    <div><strong>${esc(r.order_id)}</strong> · <strong style="color:#b02020;">${waited(r)}</strong> · ${esc(payName[r.payment] || r.payment || '')} ₹${esc(r.amount_rs)}${extra ? ` · ${extra}` : ''}</div>
    <div style="color:#333;">${said} <span style="color:#888;">${where}</span></div>
    <div style="color:#666;font-size:13px;">${esc(r.books)}</div>
    <div style="color:#888;font-size:12px;">${who}${r.tracking_id ? ` · ${esc(r.courier)} ${esc(r.tracking_id)}` : ''}${r.last_scan && r.checked_at ? ` · last scan “${esc(r.last_scan)}”, ${dayName(Date.parse(r.checked_at))}` : ''}</div>
  </div>`;
}

/** Pure. What the website did since then about unpaid COD orders whose customer asked to cancel, and why it left the rest. */
function codNews(doc = {}, since = 0, now = Date.now()) {
  const done = Object.entries(doc.done || {}).map(([order_id, d]) => ({ order_id, ...d })).sort((a, b) => a.at - b.at);
  const why = {};
  for (const p of Object.values(doc.people || {})) {
    Object.assign(why, p.left);
    for (const c of p.cancel || []) why[c.order_id] = c.wait_until > now ? `we asked them to confirm; cancelled by itself on ${dayName(c.wait_until)} if they stay silent` : 'will be cancelled by itself within a few hours';
  }
  for (const d of done) if (d.outcome === 'requested') why[d.order_id] = `could not be cancelled by itself (${d.note || 'the courier did not confirm'}): please cancel it by hand`;
  return { cancelled: done.filter((d) => d.outcome === 'cancelled' && d.at > since), moved: done.filter((d) => d.outcome === 'moved' && d.at > since), why };
}
const codRow = (d) => `<div style="border-top:1px solid #e6e0d6;padding:7px 0;">
    <div><strong>${esc(d.order_id)}</strong> · COD ₹${esc(d.amount_rs)}</div>
    <div style="color:#333;">“${esc(d.words)}” <span style="color:#888;">${esc(d.via)}, ${dayName(d.asked_at || d.at)}</span></div>
    <div style="color:#666;font-size:13px;">${esc(d.books)}</div>
  </div>`;

function emailHtml({ g, labelled, missing, cancelled, unsure = [], moved, when, attached, more, errors, team = 0, mailAt = 0, now = Date.now(), cod = codNews(), again = [], answered = 0 }) {
  const parts = [];
  const wrote = new Set(again);
  // "told today or tomorrow" on the shop's own number: in red once that is over, or they wrote again.
  const promise = (r) => {
    const at = r.mark.told_at;
    if (!at) return '';
    const late = now - at > 2 * DAY || wrote.has(r.order_id);
    const words = `told “today or tomorrow” on ${dayName(at)}${wrote.has(r.order_id) ? ', wrote again since' : ''}`;
    return late ? `<strong style="color:#b02020;">${words}</strong>` : words;
  };
  const tags = (...t) => t.filter(Boolean).join(' · ');
  const why = new Map(missing.map((x) => [x.order, x.reason]));
  if (labelled.length) {
    parts.push(box(`Labels to pack first: ${labelled.length}`,
      `${attached ? 'The PDF is attached: pick list first, then the labels.' : 'The PDF was too big for email. It is on your WhatsApp; or use Admin → Not Picked Up → Customer complained → Labels.'} These labels were also in the daily label files, so check the parcel is not already packed.`,
      labelled.map((r) => rowHtml(r, promise(r))).join('')));
  } else {
    parts.push(`<p style="margin:12px 0;">No new labels today.</p>`);
  }
  if (more) parts.push(`<p style="color:#666;font-size:13px;">${plural(more, 'more order')} did not fit in this PDF and will be in tomorrow's.</p>`);
  if (missing.length) {
    parts.push(box(`Label not found: ${missing.length}`, 'No courier had a label for these. Open the order in the admin panel.',
      g.fresh.filter((r) => why.has(r.order_id)).map((r) => rowHtml(r, esc(why.get(r.order_id)))).join('')));
  }
  if (unsure.length) parts.push(box(`No scan from the courier: ${unsure.length}`, 'No label was made, because the courier does not say whether it has the parcel. Check these by hand.', unsure.map((r) => rowHtml(r)).join('')));
  if (g.unbooked.length) parts.push(box(`No courier yet: ${g.unbooked.length}`, 'The 9 PM run books orders up to 7 days old, these first. An older one, or one still here tomorrow, must be booked by hand or needs a fix: address, pincode or release date.', g.unbooked.map((r) => rowHtml(r)).join('')));
  if (g.sent.length) parts.push(box(`Label already sent, still not picked up: ${g.sent.length}`, 'Check whether these parcels are packed and handed over.', g.sent.map((r) => rowHtml(r, tags(`label sent ${dayName(r.mark.label_at)}`, promise(r)))).join('')));
  const gone = [...g.voided, ...cancelled];
  if (gone.length) parts.push(box(`The courier cancelled the booking: ${gone.length}`, 'No label was made. Book a new one or refund.', gone.map((r) => rowHtml(r)).join('')));
  if (g.decide.length) {
    parts.push(box(`Asked to cancel or for a refund, needs you: ${g.decide.length}`, 'No label was made. Cash on Delivery orders are cancelled by the website when the customer clearly asks on WhatsApp; these are paid orders, and requests that are not clear.',
      g.decide.map((r) => rowHtml(r, esc(cod.why[r.order_id] || ''), { cancel: true })).join('')));
  }
  if (cod.cancelled.length) parts.push(box(`Cancelled by the website, as the customer asked on WhatsApp: ${cod.cancelled.length}`, 'Cash on Delivery, nothing was paid, not picked up yet. The customer got the usual cancellation message. If a parcel is already packed, do not hand it over.', cod.cancelled.map(codRow).join('')));
  if (g.old.length) parts.push(box(`Older than ${C.MAX_DAYS} days: ${g.old.length}`, 'No label was made. Refund these customers, or send the order by hand.', g.old.map((r) => rowHtml(r)).join('')));
  const notes = [];
  if (answered) notes.push(`Told on the shop's own WhatsApp number since the last list that the order is picked up today or tomorrow: ${plural(answered, 'order')}.`);
  if (cod.moved.length) notes.push(`Asked to cancel, but the courier already has the parcel: ${cod.moved.map((d) => esc(d.order_id)).join(', ')}.`);
  if (moved) notes.push(`${plural(moved, 'more order')} had a complaint but the courier has just picked ${moved === 1 ? 'it' : 'them'} up.`);
  const names = { chats: 'WhatsApp chats', tickets: 'Support tickets' };
  for (const [k, v] of Object.entries(errors || {})) {
    if (k === 'mail') {
      notes.push(`<strong style="color:#b02020;">The website is signed out of support@</strong>, so customers' emails reach nobody. ${now - mailAt <= TEAM_FRESH ? 'For this list they were read on the shop\'s computer.' : 'A complaint sent by email may be missing here.'} To fix it: Admin → More → Admin Access → Connect Gmail.`);
    } else notes.push(names[k] ? `${names[k]} could not be read today (${esc(v)}), so a complaint may be missing.` : esc(v));
  }
  // The shop's own WhatsApp number is read by a job on the shop's computer, which may have been off.
  if (now - team > TEAM_FRESH) notes.push(`The shop's own WhatsApp number was ${team ? `last read on ${dayName(team)}` : 'not read yet'}, so a newer complaint there may be missing.`);
  return `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.45;color:#222;max-width:680px;">
    <h2 style="margin:0 0 4px;font-size:19px;">Customers complaining about pickup</h2>
    <p style="color:#666;margin:0;font-size:12px;">${esc(when)}. Read from WhatsApp (bot and the shop's own number), support tickets and support@ emails.</p>
    ${parts.join('')}
    ${notes.length ? `<p style="margin:20px 0 0;color:#666;font-size:12px;">${notes.join('<br>')}</p>` : ''}
  </div>`;
}

// ── the run ──────────────────────────────────────────────────────────────────

async function run({ mode, now = Date.now() }, deps = {}) {
  const kv = deps.kv || C.store();
  const labels = await C.readJSON(kv, 'labels');
  const today = istDate(now);
  if (mode === 'cron' && labels.last_day === today) return { sent: false, reason: 'already sent today' };

  const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { orders, rows } = await (deps.listNotPicked || listNotPicked)(db, { minHours: 0, days: REPORT_DAYS, now });
  const dry = mode === 'look' || mode === 'dry';
  const { marks, read, errors, team_read_at: team, mail_read_at: mailAt } = await C.scan({ db, kv, orders, now, mail: deps.mail }, { dryRun: dry });
  const [manual, replied, codDoc, heard] = await Promise.all(['manual', 'replied', 'cod-cancel', 'heard'].map((k) => C.readJSON(kv, k)));
  const g = groups(rows, C.joinMarks({ marks, manual, labels, replied, cancels: true }), now);
  const last = labels.last_at || now - DAY;
  const cod = codNews(codDoc, last, now);
  const answered = Object.values(replied).filter((r) => r.at > last).length;
  const again = require('./utils/team-replies').wroteAgain({ replied, heard: heard.list, orders });
  const counts = Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v.length]));
  const to = deps.to || recipients();
  const out = { mode, counts, cod_cancelled: cod.cancelled.map((d) => d.order_id), told_on_whatsapp: answered, wrote_again: again, read, errors, team_read_at: team, to: { emails: to.emails.length, phones: to.phones.length } };
  const brief = (r) => ({ order_id: r.order_id, days: Math.floor(Number(r.age_hours || 0) / 24), payment: r.payment, courier: r.courier, awb: r.tracking_id || '', ...r.mark });
  if (mode === 'look') return { ...out, orders: Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v.map(brief)])) };

  // Ask the couriers now: a label only where the latest scan still says "not picked up".
  const raw = new Map(orders.map((o) => [o.razorpay_order_id, o]));
  const live = g.fresh.length ? await (deps.checkPickups || checkPickups)(g.fresh.map((r) => raw.get(r.order_id)), { xb: gentle(deps.xb, deps.gap) }) : new Map();
  const state = (r) => (live.get(raw.get(r.order_id).id) || {}).state || 'unknown';
  const moved = g.fresh.filter((r) => state(r) === 'moved');
  const cancelled = g.fresh.filter((r) => state(r) === 'cancelled');
  const unsure = g.fresh.filter((r) => state(r) === 'unknown' && !waitingAtLastScan(r, now));
  g.fresh = g.fresh.filter((r) => !moved.includes(r) && !cancelled.includes(r) && !unsure.includes(r));
  const batch = g.fresh.slice(0, MAX_LABELS);
  const more = g.fresh.length - batch.length;

  let pdf = null;
  let summary = { labels: 0, units: 0 };
  let missing = [];
  let labelError = '';
  if (batch.length) {
    try {
      const made = await (deps.bulkLabels || require('./admin-order-label')._test.bulkLabels)(batch.map((r) => ({ awb: String(r.tracking_id).trim().toUpperCase(), order: r.order_id, courier: r.courier, items: r.items })));
      pdf = made.pdf ? Buffer.from(made.pdf) : null;
      summary = made.summary || summary;
      summary.units += summary.image_units || 0;      // labels that are a picture are counted from our order
      missing = made.summary ? made.summary.missing || [] : made.missing || [];
    } catch (e) { labelError = String(e.message || e).slice(0, 200); missing = batch.map((r) => ({ order: r.order_id, reason: labelError })); }
  }
  const without = new Set(missing.map((x) => x.order));
  const labelled = pdf ? batch.filter((r) => !without.has(r.order_id)) : [];
  Object.assign(out, { labels: labelled.length, books: summary.units, pdf_bytes: pdf ? pdf.length : 0, picked_up_since: moved.map((r) => r.order_id), courier_cancelled: cancelled.map((r) => r.order_id), no_scan: unsure.map((r) => r.order_id), missing, more });
  if (mode === 'dry') return { ...out, orders: labelled.map(brief) };
  // The couriers' label service was down: let the 16:15 run try before sending a list without labels.
  if (batch.length && !pdf && mode === 'cron' && istMinutes(now) < LAST_TRY) return { ...out, sent: false, reason: `no labels could be made, trying again at 16:15: ${labelError || 'no courier had one'}` };

  const attached = !!pdf && pdf.length <= MAIL_LIMIT;
  const filename = `complaint-labels-${today}.pdf`;
  const when = `${ist(now).toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}, ${ist(now).toLocaleTimeString('en-IN', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' })}`;
  const waiting = labelled.length + missing.length + cancelled.length + unsure.length + Object.entries(g).reduce((n, [k, v]) => n + (k === 'fresh' ? 0 : v.length), 0);
  const html = emailHtml({ g, labelled, missing, cancelled, unsure, moved: moved.length, when, attached, more, errors, team, mailAt, now, cod, again, answered });
  const subject = labelled.length ? `📣 Pickup complaints: ${plural(labelled.length, 'label')} to pack first · ${dayName(now)}`
    : waiting ? `📣 Pickup complaints: no new labels, ${plural(waiting, 'order')} waiting · ${dayName(now)}` : `📣 Pickup complaints: none waiting · ${dayName(now)}`;

  const email = [];
  for (const addr of to.emails) {
    const r = await (deps.sendEmail || require('./utils/email').sendEmail)({ to: addr, subject, html, ...(attached ? { attachments: [{ filename, content: pdf, contentType: 'application/pdf' }] } : {}) })
      .catch((e) => ({ ok: false, error: e.message }));
    email.push({ ok: !!r && r.ok !== false, ...(r && r.error ? { error: String(r.error).slice(0, 200) } : {}) });
  }
  const whatsapp = [];
  if (pdf && to.phones.length) {
    const wa = deps.wa || require('./utils/whatsapp');
    const media = await wa.uploadMedia(pdf, { mime: 'application/pdf', filename });
    for (const phone of to.phones) {
      if (!media.ok) { whatsapp.push({ ok: false, error: 'the PDF could not be uploaded to WhatsApp' }); continue; }
      const day = `${dayName(now)}, customers who complained`;
      const { to: _, ...r } = await require('./utils/labels-whatsapp').deliver(phone, {
        mediaId: media.id, filename, template: process.env.LABEL_TEMPLATE || 'packing_labels_pdf', params: [day, labelled.length, summary.units],
        caption: `Labels of customers who complained about pickup, ${dayName(now)}: ${plural(labelled.length, 'label')}, ${plural(summary.units, 'book')}. Please pack these first.`,
      }, wa);
      whatsapp.push(r);
    }
  }

  // A label counts as sent once the PDF reached at least one place.
  const pdfArrived = (attached && email.some((e) => e.ok)) || whatsapp.some((w) => w.ok);
  const told = email.some((e) => e.ok) || whatsapp.some((w) => w.ok);
  if (told) {
    const keep = Object.fromEntries(Object.entries(labels.orders || {}).filter(([, l]) => now - l.at < KEEP_LABELS));
    if (pdfArrived) for (const r of labelled) keep[r.order_id] = { at: now, awb: String(r.tracking_id).trim() };
    // A send by hand does not replace the day's 4 PM run.
    await kv.setJSON('labels', { ...labels, ...(mode === 'cron' ? { last_day: today } : {}), last_at: now, orders: keep });
  }
  return { ...out, sent: told, pdf_arrived: pdfArrived, subject, email, whatsapp };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { body = {}; }
  const mode = fromCron ? 'cron' : event.httpMethod !== 'POST' ? 'look' : body.dry_run === true ? 'dry' : body.send === true ? 'send' : 'look';
  try {
    const r = await run({ mode });
    console.log('[complaint-labels]', JSON.stringify({ ...r, orders: undefined }));
    return json(200, r);
  } catch (e) {
    console.error('[complaint-labels]', e);
    return json(500, { error: e.message });
  }
};

exports._test = { run, groups, gentle, emailHtml, codNews, recipients, istMinutes };

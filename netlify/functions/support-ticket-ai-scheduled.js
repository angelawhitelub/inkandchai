/**
 * Scheduled: support-ticket-ai-scheduled   (every 15 minutes)
 *
 * For each ticket waiting on us (unresolved, no staff reply since the
 * customer last wrote) that has no suggestion for that customer message yet:
 * asks the AI helper (utils/support-ticket-ai) for the question's intent and
 * a suggested reply, and keeps it in KV ticket-ai for staff to use.
 *
 * Automatic replies happen only when the owner switches them on in the
 * Tickets tab (KV ticket-ai/settings auto:true, default OFF) AND the rules in
 * autoEligible pass (plain "where is my order" on an order moving with a fresh
 * courier scan). The text sent is our fact template, never model text.
 *
 * Under the auto-close switch (settings close:true) it also closes, by itself:
 *   - tickets whose order is already settled (support-ticket-ai autoClose);
 *   - cancel requests on unshipped cash on delivery orders (ticket-cod-cancel);
 *   - tickets the customer has not answered for 48 hours (ticket-silence);
 *   - requests for a book we do not sell, saved to Book Requests (ticket-book-request).
 *
 * Over HTTP (owner) it is always a preview: nothing is
 * stored, nothing is sent.
 */
'use strict';

const { requireAdmin } = require('./utils/admin-auth');
const AI = require('./utils/support-ticket-ai');
const A = require('./utils/support-ticket-actions');
const D = require('./utils/support-ticket-deps');
const TC = require('./utils/ticket-cod-cancel');
const refundLog = require('./utils/refund-log');
const Silence = require('./utils/ticket-silence');
const Books = require('./utils/ticket-book-request');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const MAX_PER_RUN = 30;
const CLOSE_PER_RUN = 30;
const PREVIEW_MAX = 8;

async function run(deps, { dryRun }) {
  const now = deps.now ? deps.now() : Date.now();
  const store = deps.aiStore || require('@netlify/blobs').getStore(AI.STORE);
  const settings = (await store.get(AI.SETTINGS_KEY, { type: 'json' }).catch(() => null)) || { auto: false };

  const { data: tickets, error } = await deps.db.from('support_tickets').select('*')
    .in('status', ['open', 'in_progress', 'waiting_customer']).order('created_at', { ascending: false }).limit(500);
  if (error) throw new Error(error.message);
  const ids = (tickets || []).map((t) => t.id);
  const evRows = [];
  for (let i = 0; i < ids.length; i += 150) {
    const { data } = await deps.db.from('support_ticket_events').select('ticket_id,actor,kind,internal,created_at')
      .in('ticket_id', ids.slice(i, i + 150)).eq('actor', 'staff').eq('kind', 'message');
    evRows.push(...(data || []));
  }
  const replies = AI.lastStaffReplies(evRows);
  const waiting = (tickets || []).filter((t) => AI.needsReply(t, replies.get(t.id)));

  // Pre-order / handling-time holds give the planned dispatch date for the reply.
  let holdFor = () => null;
  try { holdFor = await (deps.preorderChecker || require('./utils/preorder-hold').preorderChecker)(deps.db, now); } catch (e) { console.warn('[ticket-ai] holds unreadable:', e.message); }

  const out = { auto: !!settings.auto, close: !!settings.close, waiting: waiting.length, drafted: [], sent: [], would_send: [], closed: [], would_close: [], failed: [], already: 0, cod_cancelled: [], would_cod_cancel: [], cod_cancel_skipped: [] };

  // Auto-close: tickets whose order is already settled (utils/support-ticket-ai autoClose).
  const closedIds = new Set();
  if (settings.close || dryRun) {
    const orderIds = [...new Set((tickets || []).map((t) => t.order_id).filter((x) => x && !/^ENQ-/.test(x)))];
    const orders = new Map();
    for (let i = 0; i < orderIds.length; i += 100) {
      const { data, error: oe } = await deps.db.from('orders').select('*').in('razorpay_order_id', orderIds.slice(i, i + 100));
      if (oe) throw new Error(`orders: ${oe.message}`);
      for (const o of data || []) orders.set(o.razorpay_order_id, o);
    }
    let left = dryRun ? 500 : CLOSE_PER_RUN;
    for (const t of tickets || []) {
      if (left <= 0) break;
      const c = AI.autoClose({ ticket: t, order: orders.get(t.order_id) });
      if (!c.ok) continue;
      left -= 1;
      if (dryRun) { out.would_close.push({ ticket: t.ticket_no, kind: c.kind, text: c.text }); closedIds.add(t.id); continue; }
      try {
        const res = await A.staffClose(deps, { id: t.id, resolution: c.text });
        if (res.status !== 200) { out.failed.push({ ticket: t.ticket_no, error: res.body && res.body.error }); continue; }
        await deps.db.from('support_ticket_events').insert({ ticket_id: t.id, actor: 'system', kind: 'note', internal: true,
          body: `🤖 Closed automatically: the order is already ${c.kind === 'refunded' ? 'fully refunded' : 'cancelled (cash on delivery, nothing charged)'}. The customer can reply to reopen it.`,
          attachments: [], created_at: new Date(now + 1).toISOString() }).then(() => {}, () => {});
        out.closed.push(t.ticket_no);
        closedIds.add(t.id);
      } catch (e) { out.failed.push({ ticket: t.ticket_no, error: e.message }); }
    }
    // Neither of these may stop the drafts below.
    try {
      Object.assign(out, await Silence.closeSilent(deps, { tickets: (tickets || []).filter((t) => !closedIds.has(t.id)), replies, orders, now, dryRun, ...(dryRun ? { limit: 500 } : {}) }));
    } catch (e) { out.failed.push({ ticket: 'silent tickets', error: e.message }); }
    try {
      Object.assign(out, await Books.recordAndClose(deps, { waiting, replies, closedIds, store, now, dryRun }));
    } catch (e) { out.failed.push({ ticket: 'book requests', error: e.message }); }
  }
  // A cancel request on an unshipped Cash on Delivery order: cancel it and
  // close the ticket (owner, 8 Dec 2026; utils/ticket-cod-cancel). Under the
  // auto-close switch. true = handled (cancelled and closed, or would be).
  const codCancel = async (t, intent, order) => {
    if (intent !== 'cancel_request' || !(settings.close || dryRun)) return false;
    const events = await A.loadEvents(deps, t.id);
    if (order === undefined) {
      const { data } = await deps.db.from('orders').select('*').eq('razorpay_order_id', t.order_id).limit(1).maybeSingle();
      order = data || null;
    }
    const e = TC.eligible({ ticket: t, order, intent, text: TC.customerText(t, events) });
    if (!e.ok) { out.cod_cancel_skipped.push({ ticket: t.ticket_no, why: e.why }); return false; }
    if (dryRun) { out.would_cod_cancel.push({ ticket: t.ticket_no, order: order.razorpay_order_id }); closedIds.add(t.id); return true; }
    const c = await refundLog.scope({ customer: true, how: 'Customer asked to cancel in a support ticket; Cash on Delivery, not shipped yet', reason: `Ticket ${t.ticket_no}` },
      () => (deps.codCancel || TC.cancelCod)(deps, order));
    if (!c.ok) { out.failed.push({ ticket: t.ticket_no, error: `cancel: ${c.why}` }); return false; }
    const res = await A.staffClose(deps, { id: t.id, resolution: TC.closeText(order) });
    if (res.status !== 200) out.failed.push({ ticket: t.ticket_no, error: `cancelled ${order.razorpay_order_id} but close failed: ${res.body && res.body.error}` });
    await deps.db.from('support_ticket_events').insert({ ticket_id: t.id, actor: 'system', kind: 'note', internal: true,
      body: `🤖 Order ${order.razorpay_order_id} cancelled automatically: the customer asked to cancel, it is cash on delivery (nothing paid) and not shipped. NimbusPost: ${c.np}.`,
      attachments: [], created_at: new Date(now + 1).toISOString() }).then(() => {}, () => {});
    out.cod_cancelled.push({ ticket: t.ticket_no, order: order.razorpay_order_id, np: c.np });
    closedIds.add(t.id);
    return true;
  };

  let budget = dryRun ? PREVIEW_MAX : MAX_PER_RUN;     // new AI drafts (OpenAI calls)
  let recheck = dryRun ? 300 : 60;                     // re-checks of stored drafts (no AI)
  for (const t of waiting) {
    if (budget <= 0 && recheck <= 0) break;
    if (closedIds.has(t.id)) continue;
    const key = `s:${t.id}`;
    const have = await store.get(key, { type: 'json' }).catch(() => null);
    if (have && have.for === AI.messageKey(t) && have.v === AI.DRAFT_V) {
      if (have.intent === 'cancel_request' && !have.cod_checked) {
        try {
          if (await codCancel(t, have.intent)) continue;
          if (!dryRun && settings.close) await store.setJSON(key, { ...have, cod_checked: true }, { ttl: 30 * 86400 }).catch(() => {});
        } catch (e) { out.failed.push({ ticket: t.ticket_no, error: `cod cancel: ${e.message}` }); }
      }
      // Drafted while auto was off and judged safe then: re-check against the
      // order as it is NOW and send the fact template (owner switched auto on).
      if (!(settings.auto || dryRun) || have.sent_at || (!have.auto_ok && have.rules === AI.RULES) || recheck <= 0) { out.already += 1; continue; }
      recheck -= 1;
      try {
        const { data: order } = await deps.db.from('orders').select('*').eq('razorpay_order_id', t.order_id).limit(1).maybeSingle();
        const elig = AI.autoEligible({ ticket: t, order, intent: have.intent, now });
        if (!elig.ok) {
          if (!dryRun) await store.setJSON(key, { ...have, auto_ok: false, auto_why: elig.why, rules: AI.RULES }, { ttl: 30 * 86400 }).catch(() => {});
          out.already += 1; continue;
        }
        const text = AI.autoReplyText({ ticket: t, order, now, hold: order ? holdFor(order) : null });
        if (dryRun) { out.would_send.push({ ticket: t.ticket_no, text }); continue; }
        const res = await A.staffReply(deps, { id: t.id, message: text, status: 'in_progress' });
        if (res.status !== 200) { out.failed.push({ ticket: t.ticket_no, error: res.body && res.body.error }); continue; }
        await deps.db.from('support_ticket_events').insert({ ticket_id: t.id, actor: 'system', kind: 'note', internal: true,
          body: '🤖 The reply above was sent automatically (order on its way, fresh courier scan).', attachments: [], created_at: new Date(now + 1).toISOString() })
          .then(() => {}, () => {});
        await store.setJSON(key, { ...have, auto_ok: true, auto_text: text, rules: AI.RULES, sent_at: new Date(now).toISOString() }, { ttl: 30 * 86400 });
        out.sent.push(t.ticket_no);
      } catch (e) { out.failed.push({ ticket: t.ticket_no, error: e.message }); }
      continue;
    }
    if (budget <= 0) continue;
    budget -= 1;
    try {
      const events = await A.loadEvents(deps, t.id);
      const { data: order } = await deps.db.from('orders').select('*').eq('razorpay_order_id', t.order_id).limit(1).maybeSingle();
      const d = await (deps.aiDraft || AI.draft)({ ticket: t, events, order, now });
      if (await codCancel(t, d.intent, order || null)) {
        if (!dryRun) await store.setJSON(key, { for: AI.messageKey(t), at: new Date(now).toISOString(), rules: AI.RULES, v: AI.DRAFT_V, ...d, auto_ok: false, cod_cancelled: true, cod_checked: true }, { ttl: 30 * 86400 }).catch(() => {});
        out.drafted.push({ ticket: t.ticket_no, intent: d.intent, summary: d.summary, auto_ok: false, why: 'cancelled (COD, not shipped)' });
        continue;
      }
      const elig = AI.autoEligible({ ticket: t, order, intent: d.intent, now });
      const rec = { for: AI.messageKey(t), at: new Date(now).toISOString(), rules: AI.RULES, v: AI.DRAFT_V, ...d, auto_ok: elig.ok, auto_why: elig.why || null,
        cod_checked: d.intent === 'cancel_request' && !!settings.close,
        auto_text: elig.ok ? AI.autoReplyText({ ticket: t, order, now, hold: order ? holdFor(order) : null }) : null };
      const row = { ticket: t.ticket_no, intent: d.intent, summary: d.summary, auto_ok: elig.ok, why: elig.why || null };
      if (dryRun) { out.drafted.push(row); if (elig.ok) out.would_send.push({ ticket: t.ticket_no, text: rec.auto_text }); continue; }
      if (settings.auto && elig.ok) {
        const res = await A.staffReply(deps, { id: t.id, message: rec.auto_text, status: 'in_progress' });
        if (res.status === 200) {
          rec.sent_at = new Date(now).toISOString();
          await deps.db.from('support_ticket_events').insert({ ticket_id: t.id, actor: 'system', kind: 'note', internal: true,
            body: '🤖 The reply above was sent automatically (order on its way, fresh courier scan).', attachments: [], created_at: new Date(now + 1).toISOString() })
            .then(() => {}, () => {});
          out.sent.push(t.ticket_no);
        } else out.failed.push({ ticket: t.ticket_no, error: res.body && res.body.error });
      }
      await store.setJSON(key, rec, { ttl: 30 * 86400 });
      out.drafted.push(row);
    } catch (e) {
      out.failed.push({ ticket: t.ticket_no, error: e.message });
    }
  }
  return out;
}

exports.handler = async (event = {}) => {
  const fromCron = !event.rawUrl;
  if (!fromCron) {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
    const blocked = requireAdmin(event, CORS);
    if (blocked) return blocked;
  }
  if (!process.env.OPENAI_API_KEY) return json(200, { ok: true, skipped: 'OPENAI_API_KEY not set' });
  try {
    const out = await run(D.realDeps(), { dryRun: !fromCron });
    console.log(`[ticket-ai] ${fromCron ? 'run' : 'preview'} waiting=${out.waiting} drafted=${out.drafted.length} sent=${out.sent.length} failed=${out.failed.length} auto=${out.auto} silent_closed=${(out.silent_closed || []).length} silent_quiet=${(out.silent_quiet || []).length} silent_held=${(out.silent_held || []).length} email_replies=${(out.email_replies || []).length} books=${(out.book_recorded || []).length} problems=${JSON.stringify([...(out.silent_failed || []), ...(out.book_failed || [])]).slice(0, 400)}`);
    return json(200, { ok: true, preview: !fromCron, ...out });
  } catch (e) {
    console.error('[ticket-ai]', e);
    return json(500, { ok: false, error: e.message });
  }
};

exports._run = run;

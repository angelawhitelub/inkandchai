/**
 * Netlify Function: admin-support-tickets   (admin)
 *
 *   GET  ?guide=1 and POST { action:'guide_seen' } → staff's own Tickets walkthrough
 *   GET  ?status=needs_reply|replied|active|waiting|closed|all&q=…   → { tickets, counts }
 *        needs_reply (default) = unresolved and no staff reply since the customer last wrote
 *        &counts=1 leaves the tickets out (the badge asks every 3 minutes)
 *   GET  ?id=<uuid or TKT-XXXXXX>                → { ticket, events, order }
 *   GET  ?team=today|yesterday|7d|month|last_month → (owner) replies and resolved tickets per person
 *   GET  ?evidence=<uuid>&i=<n>                  → the n-th attached file, streamed
 *   POST { action:'reply',  id, message, status? }     emails the customer
 *   POST { action:'note',   id, body }                 internal, never shown to the customer
 *   POST { action:'status', id, status }               open | in_progress | waiting_customer
 *   POST { action:'close',  id, resolution, quiet? }   emails the customer the resolution; quiet (owner, or a login ticked for it) sends nothing
 *   POST { action:'reopen', id }
 *   POST { action:'suggest', id }                      AI draft for the latest customer message
 *   POST { action:'ai_settings', auto? }               read / (owner) set automatic replies
 *
 * Evidence lives in a private bucket and is served only here, behind the admin
 * session, with headers that stop a hostile upload from running as a page.
 */

const { requireAdmin, getAdminPayload } = require('./utils/admin-auth');
const { isStaff, normEmail } = require('./utils/staff-permissions');
const { createHash } = require('node:crypto');
const T = require('./utils/support-ticket');
const A = require('./utils/support-ticket-actions');
const D = require('./utils/support-ticket-deps');
const AI = require('./utils/support-ticket-ai');
const Team = require('./utils/ticket-team');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decorate(t, now) {
  return { ...t, overdue: T.isOverdue(t, now), category_label: (T.CATEGORY_BY_ID[t.category] || {}).label || t.category, evidence_count: (t.evidence || []).length };
}

// Orders for many tickets at once (the list shows each order's stage and date).
async function ordersFor(deps, ids) {
  const want = [...new Set(ids.filter((id) => id && !/^ENQ-/.test(id)))];
  const byId = new Map();
  for (let i = 0; i < want.length; i += 150) {
    const { data, error } = await deps.db.from('orders').select(AI.ORDER_COLUMNS).in('razorpay_order_id', want.slice(i, i + 150));
    if (error) throw new Error(`orders: ${error.message}`);
    for (const o of data || []) byId.set(o.razorpay_order_id, o);
  }
  return byId;
}

// Latest public staff reply per unresolved ticket (status changes and notes do not count).
async function staffReplies(deps, ids) {
  const rows = [];
  for (let i = 0; i < ids.length; i += 150) {
    const { data } = await deps.db.from('support_ticket_events').select('ticket_id,actor,kind,internal,created_at')
      .in('ticket_id', ids.slice(i, i + 150)).eq('actor', 'staff').eq('kind', 'message');
    rows.push(...(data || []));
  }
  return AI.lastStaffReplies(rows);
}

const BUCKETS = {
  needs_reply: (t) => t.needs_reply,
  // Owner, 8 Dec 2026 "filtering for latest customer replies": the customer
  // wrote back AFTER our reply and is waiting on us again.
  customer_replied: (t) => t.needs_reply && !!t.last_staff_reply_at,
  replied: (t) => (t.status === 'open' || t.status === 'in_progress') && !t.needs_reply,
  active: (t) => t.status === 'open' || t.status === 'in_progress',
  waiting: (t) => t.status === 'waiting_customer',
  closed: (t) => t.status === 'closed',
  all: () => true,
};

async function list(deps, q, now) {
  const { data, error } = await deps.db.from('support_tickets')
    .select('id,ticket_no,order_id,customer_name,customer_email,customer_phone,category,priority,message,status,created_at,respond_by,due_at,first_response_at,closed_at,evidence,delay_notices,last_customer_at,last_staff_at,reopened_count')
    .order('created_at', { ascending: false }).limit(1000);
  if (error) {
    if (A.MISSING_TABLE.test(error.message || '')) return json(200, { tickets: [], counts: null, table_missing: true });
    return json(500, { error: error.message });
  }
  const raw = data || [];
  const open = raw.filter((t) => t.status !== 'closed').map((t) => t.id);
  const [replies, orders] = await Promise.all([
    staffReplies(deps, open).catch(() => new Map()),
    ordersFor(deps, raw.map((t) => t.order_id)).catch((e) => { console.warn('[admin-support-tickets]', e.message); return new Map(); }),
  ]);
  const all = raw.map((t) => {
    const lastReply = replies.get(t.id) || null;
    return { ...decorate(t, now), last_staff_reply_at: lastReply, needs_reply: AI.needsReply(t, lastReply), order: AI.orderSummary(orders.get(t.order_id), now) };
  });
  const counts = { needs_reply: 0, customer_replied: 0, replied: 0, active: 0, waiting: 0, closed: 0, overdue: 0, unanswered: 0 };
  for (const t of all) {
    if (t.status === 'closed') counts.closed += 1;
    else if (t.status === 'waiting_customer') counts.waiting += 1;
    else { counts.active += 1; if (t.needs_reply) { counts.needs_reply += 1; if (t.last_staff_reply_at) counts.customer_replied += 1; } else counts.replied += 1; }
    // Overdue only matters while the next move is ours.
    if (t.overdue && t.needs_reply) counts.overdue += 1;
    if (t.status === 'open' && !t.first_response_at) counts.unanswered += 1;
  }
  const status = BUCKETS[q.status] ? String(q.status) : 'needs_reply';
  if (q.counts) return json(200, { tickets: [], counts, bucket: status });
  const needle = String(q.q || '').trim().toLowerCase();
  let rows = all.filter(BUCKETS[status]);
  if (needle) {
    rows = rows.filter((t) => [t.ticket_no, t.order_id, t.customer_name, t.customer_email, t.customer_phone, t.message]
      .some((v) => String(v || '').toLowerCase().includes(needle)));
  }
  // Most urgent first: overdue, then high priority, then the one due soonest.
  if (status === 'customer_replied') {
    rows.sort((a, b) => new Date(b.last_customer_at || b.created_at) - new Date(a.last_customer_at || a.created_at));
  } else if (status !== 'closed' && status !== 'all') {
    rows.sort((a, b) => (b.overdue - a.overdue) || ((b.priority === 'high') - (a.priority === 'high')) || (new Date(a.due_at) - new Date(b.due_at)));
  }
  return json(200, { tickets: rows.map(({ message, ...t }) => ({ ...t, preview: String(message || '').slice(0, 140) })), counts, bucket: status });
}

// By row id, or by the ticket number in the page address (/admin/#tickets/TKT-XXXXXX).
async function detail(deps, id, now) {
  const { data: ticket, error } = await deps.db.from('support_tickets').select('*').eq(UUID.test(id) ? 'id' : 'ticket_no', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!ticket) return json(404, { error: 'Ticket not found' });
  const events = await A.loadEvents(deps, ticket.id);
  const { data: order } = await deps.db.from('orders').select(AI.ORDER_COLUMNS)
    .eq('razorpay_order_id', ticket.order_id).limit(1).maybeSingle();
  const lastReply = AI.lastStaffReplies(events.map((e) => ({ ...e, ticket_id: ticket.id }))).get(ticket.id) || null;
  const suggestion = await readSuggestion(deps, ticket);
  return json(200, {
    ticket: { ...decorate(ticket, now), needs_reply: AI.needsReply(ticket, lastReply) },
    events: Team.foldNames(events).map((e) => ({ ...e, attachments: (e.attachments || []).map((a) => ({ name: a.name, type: a.type, size: a.size, index: (ticket.evidence || []).findIndex((x) => x.key === a.key) })) })),
    order: order ? {
      ...AI.orderSummary(order, now),
      amount: Math.round((Number(order.amount_paise) || 0) / 100), prepaid: !!order.razorpay_payment_id || require('./utils/replacement-order').isFreeReship(order), refund_state: order.refund_state || null,
      items: (Array.isArray(order.cart_items) ? order.cart_items : []).filter((i) => i && i.title).map((i) => ({ title: i.title, qty: i.qty || 1 })),
    } : null,
    suggestion,
  });
}

// ── AI suggestions (KV ticket-ai, one per customer message) ──────────────
function aiStore(deps) {
  if (deps.aiStore) return deps.aiStore;
  try { return require('@netlify/blobs').getStore(AI.STORE); } catch { return null; }
}

async function readSuggestion(deps, ticket) {
  const st = aiStore(deps);
  if (!st || ticket.status === 'closed') return null;
  try {
    const s = await st.get(`s:${ticket.id}`, { type: 'json' });
    return s && s.for === AI.messageKey(ticket) && (s.v === AI.DRAFT_V || s.sent_at) ? s : null;
  } catch { return null; }
}

async function suggest(deps, body, now) {
  const { data: ticket } = await deps.db.from('support_tickets').select('*').eq('id', body.id).maybeSingle();
  if (!ticket) return json(404, { error: 'Ticket not found' });
  const events = await A.loadEvents(deps, ticket.id);
  const { data: order } = await deps.db.from('orders').select('*').eq('razorpay_order_id', ticket.order_id).limit(1).maybeSingle();
  const d = await (deps.aiDraft || AI.draft)({ ticket, events, order, now });
  let hold = null;
  try { hold = order ? (await require('./utils/preorder-hold').preorderChecker(deps.db, now))(order) : null; } catch { hold = null; }
  const elig = AI.autoEligible({ ticket, order, intent: d.intent, now });
  const rec = { for: AI.messageKey(ticket), at: new Date(now).toISOString(), rules: AI.RULES, v: AI.DRAFT_V, ...d, auto_ok: elig.ok, auto_why: elig.why || null,
    auto_text: elig.ok ? AI.autoReplyText({ ticket, order, now, hold }) : null };
  const st = aiStore(deps);
  if (st) await st.setJSON(`s:${ticket.id}`, rec, { ttl: 30 * 86400 }).catch(() => {});
  return json(200, { ok: true, suggestion: rec });
}

async function aiSettings(deps, body, event) {
  const st = aiStore(deps);
  if (!st) return json(503, { error: 'Storage is not available' });
  const cur = (await st.get(AI.SETTINGS_KEY, { type: 'json' }).catch(() => null)) || { auto: false };
  if (body.auto === undefined && body.close === undefined) return json(200, { ok: true, settings: cur });
  // Only the owner turns automatic replies on or off.
  // A legacy admin key is owner access; a signed staff token is not.
  const p = getAdminPayload(event);
  if (p && p.role && p.role !== 'owner') return json(403, { error: 'Only the owner can change this.' });
  const next = { ...cur,
    ...(body.auto !== undefined ? { auto: body.auto === true } : {}),
    ...(body.close !== undefined ? { close: body.close === true } : {}),
    changed_at: new Date().toISOString() };
  await st.setJSON(AI.SETTINGS_KEY, next);
  return json(200, { ok: true, settings: next });
}

async function evidence(deps, id, index) {
  if (!deps.r2 || !deps.r2.configured) return json(503, { error: 'Storage is not configured' });
  const { data: ticket } = await deps.db.from('support_tickets').select('ticket_no,evidence').eq('id', id).maybeSingle();
  const file = ticket && Array.isArray(ticket.evidence) ? ticket.evidence[index] : null;
  // The key must be one this ticket minted, whatever the row says.
  if (!file || !T.isEvidenceKeyFor(file.key, ticket.ticket_no)) return json(404, { error: 'No such file' });
  const got = await deps.r2.get(file.key);
  if (!got || !got.ok) return json(404, { error: 'File not found in storage' });
  const bytes = Buffer.from(got.body);
  const type = T.EVIDENCE_TYPES[file.type] ? file.type : 'application/octet-stream';
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': type,
      'Content-Length': String(bytes.length),
      'Content-Disposition': `inline; filename="${T.cleanFileName(file.name).replace(/"/g, '')}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; media-src 'self'",
    },
  });
}

// The login determines whose guide is acknowledged. Never touch a ticket or
// accept another employee's identity from the browser.
async function ticketGuide(event, deps, markSeen) {
  const user = getAdminPayload(event);
  const email = normEmail(user?.sub);
  if (!isStaff(user) || !email) return json(403, { error: 'Staff only' });
  const store = deps.guideStore || require('@netlify/blobs').getStore('admin');
  const key = 'ticket-guide-v1-' + createHash('sha256').update(email).digest('hex');
  if (markSeen) {
    await store.setJSON(key, { seen: true });
    return json(200, { ok: true });
  }
  const saved = await store.get(key, { type: 'json' });
  return json(200, { key, seen: saved?.seen === true });
}

async function handle(event, injected) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const blocked = requireAdmin(event, CORS);
  if (blocked) return blocked;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return json(500, { error: 'Supabase is not configured.' });
  const deps = injected || D.realDeps();
  const now = deps.now ? deps.now() : Date.now();

  try {
    if (event.httpMethod === 'GET') {
      const q = event.queryStringParameters || {};
      if (q.guide === '1') return await ticketGuide(event, deps, false);
      if (q.evidence) {
        if (!UUID.test(q.evidence)) return json(400, { error: 'Bad id' });
        return await evidence(deps, q.evidence, Number(q.i));
      }
      if (q.id) {
        const id = UUID.test(q.id) ? q.id : T.normTicketNo(q.id);
        if (!id) return json(400, { error: 'Bad id' });
        return await detail(deps, id, now);
      }
      if (q.team) {
        const p = getAdminPayload(event);
        if (p && p.role && p.role !== 'owner') return json(403, { error: 'Only the owner can see this.' });
        const rec = await Team.teamRecord(deps.db, String(q.team), now);
        for (const x of rec.people) for (const t of x.tickets) t.category_label = (T.CATEGORY_BY_ID[t.category] || {}).label || t.category;
        return json(200, rec);
      }
      return await list(deps, q, now);
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
    if (body.action === 'guide_seen') return await ticketGuide(event, deps, true);
    if (body.action === 'ai_settings') return await aiSettings(deps, body, event);
    if (!UUID.test(String(body.id || ''))) return json(400, { error: 'Bad id' });
    if (body.action === 'suggest') return await suggest(deps, body, now);
    const run = { reply: A.staffReply, note: A.staffNote, status: A.staffSetStatus, close: A.staffClose, reopen: A.staffReopen }[body.action];
    if (!run) return json(400, { error: 'Unknown action' });
    const res = await run({ ...deps, by: Team.personOf(getAdminPayload(event)) }, body);
    return json(res.status, res.body);
  } catch (e) {
    console.error('[admin-support-tickets]', e);
    return json(500, { error: e.message });
  }
}

exports.handler = (event) => handle(event);
exports.handle = handle;

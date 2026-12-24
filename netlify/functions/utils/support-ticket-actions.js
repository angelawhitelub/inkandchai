'use strict';

/**
 * The operations on a support ticket, as functions of an explicit `deps` so the
 * handlers stay thin and every one of them is testable without a network:
 *
 *   deps = { db, sendEmail, sendWhatsApp, r2: { presign, head, get }, now, whatsappOn, ownerEmail }
 *
 * Each returns { status, body } -- the HTTP answer -- and never throws for an
 * expected refusal. Emails and WhatsApps are sent AFTER the database write and
 * their failure never undoes it: a ticket that exists but whose confirmation
 * bounced is far better than a ticket that was lost because an email provider
 * was down.
 *
 * Needs sql/support_tickets.sql.
 */

const T = require('./support-ticket');
const Team = require('./ticket-team');
const { findOrderByRef, parseOrderRef, DATE_HINT } = require('./order-ref');

const TICKETS = 'support_tickets';
const EVENTS = 'support_ticket_events';
const MISSING_TABLE = /relation .* does not exist|Could not find the table|schema cache/i;
const UNIQUE_VIOLATION = '23505';
// The partial unique index that allows one unresolved ticket per order.
const ONE_OPEN_INDEX = 'support_tickets_one_open_per_order';
const UNRESOLVED = ['open', 'in_progress', 'waiting_customer'];

// The order's unresolved ticket, if any (other than `exceptId`).
async function unresolvedTicketFor(deps, orderId, exceptId = null) {
  const r = await deps.db.from(TICKETS).select('id,ticket_no,status').eq('order_id', orderId).in('status', UNRESOLVED);
  if (r.error) return { error: r.error };
  return { ticket: (r.data || []).find((t) => t.id !== exceptId) || null };
}

function alreadyOpen(t) {
  return fail(409, `This order already has an open ticket (${t.ticket_no}). We'll resolve that one first — please add any new details or photos to it. You can raise a new ticket for this order once it is closed.`, { existing_ticket: t.ticket_no });
}

const fail = (status, error, extra = {}) => ({ status, body: { ok: false, error, ...extra } });
const ok = (body = {}) => ({ status: 200, body: { ok: true, ...body } });
const NOT_FOUND_TICKET = 'We could not find that ticket for that email or phone number. Check the ticket number and the contact you used on the order.';
const NO_TABLE = 'Tickets are being set up — please WhatsApp us on +91 92171 75546 for now.';

const nowOf = (deps) => (deps.now ? deps.now() : Date.now());

async function safe(label, fn) {
  try { return await fn(); } catch (e) { console.warn(`[support-ticket] ${label}:`, e && e.message); return null; }
}

async function addEvent(deps, ticketId, ev) {
  return safe('event', async () => {
    const at = nowOf(deps);
    const row = {
      ticket_id: ticketId, actor: ev.actor, kind: ev.kind, body: ev.body || null,
      attachments: ev.attachments || [], internal: !!ev.internal,
      created_at: new Date(at).toISOString(),
    };
    // deps.by = the signed-in person (utils/ticket-team). Saved in the same insert, private.
    const named = deps.by && ev.actor === 'staff' && ev.action;
    const { error } = await deps.db.from(EVENTS).insert(named
      ? [row, { ticket_id: ticketId, actor: 'staff', kind: 'status', body: Team.line(ev.action, deps.by), attachments: [], internal: true, created_at: new Date(at + 1).toISOString() }]
      : row);
    if (error) throw error;
  });
}

async function loadTicketFor(deps, ticketNo, contact) {
  const no = T.normTicketNo(ticketNo);
  if (!no) return { error: fail(400, 'Please enter your ticket number, like TKT-AB12CD.') };
  const { data, error } = await deps.db.from(TICKETS).select('*').eq('ticket_no', no).maybeSingle();
  if (error) return { error: MISSING_TABLE.test(error.message || '') ? fail(503, NO_TABLE) : fail(500, 'Could not look that up right now.') };
  // One message for "no such ticket" and "not your ticket": do not confirm which.
  if (!data || !T.contactMatches(data, contact)) return { error: fail(404, NOT_FOUND_TICKET) };
  return { ticket: data };
}

async function loadEvents(deps, ticketId) {
  const { data } = await deps.db.from(EVENTS).select('*').eq('ticket_id', ticketId).order('created_at', { ascending: true });
  return data || [];
}

/** Presigned PUTs, one per declared file, bound to this ticket. */
function signUploads(deps, ticketNo, files) {
  const out = [];
  for (const f of files) {
    const key = T.evidenceKey(ticketNo, f.type, nowOf(deps));
    out.push({ key, name: f.name, type: f.type, upload_url: deps.r2.presign(key, f.type) });
  }
  return out;
}

async function sendBoth(deps, { to, mail, wa }) {
  const jobs = [];
  if (to && mail) jobs.push(safe('email', () => deps.sendEmail({ to, subject: mail.subject, html: mail.html, attachments: mail.attachments })));
  if (wa && deps.whatsappOn && wa.phone) jobs.push(safe('whatsapp', () => deps.sendWhatsApp({ to: wa.phone, template: wa.template, params: wa.params })));
  await Promise.all(jobs);
}

async function tellOwner(deps, mail) {
  return safe('owner email', () => deps.sendEmail({ to: deps.ownerEmail, subject: mail.subject, html: mail.html, attachments: mail.attachments }));
}

// A new ticket goes to the owner and to the staff listed for it, one email each
// so nobody sees another's address and one failure does not stop the rest.
async function tellTeamNewTicket(deps, mail) {
  const copies = deps.newTicketCopies || [];
  const [, ...sent] = await Promise.all([
    tellOwner(deps, mail),
    ...copies.map((to) => safe('staff email', () => deps.sendEmail({ to, subject: mail.subject, html: mail.html }))),
  ]);
  if (copies.length) console.log(`[support-ticket] new ticket emailed to ${sent.filter((r) => r && r.ok).length} of ${copies.length} staff`);
}

// ── Customer: open a ticket ────────────────────────────────────────────────

// One new ticket per connection per window (owner, 25 Oct 2026). Counted by
// the salted IP hash the ticket already stores, so no raw IP is kept. Mobile
// networks put many people behind one address, which is why the refusal points
// to WhatsApp rather than just saying no.
const IP_WINDOW_HOURS = () => Math.max(1, Math.min(168, parseInt(process.env.SUPPORT_TICKET_IP_HOURS, 10) || 24));

async function ipAlreadyRaised(deps, ipHash) {
  if (!ipHash) return { hit: false };
  const since = new Date(nowOf(deps) - IP_WINDOW_HOURS() * 3600 * 1000).toISOString();
  const { data, error } = await deps.db.from(TICKETS).select('id').eq('source_ip_hash', ipHash).gte('created_at', since).limit(1);
  if (error) return { error };
  return { hit: !!(data && data.length) };
}

function ipRefusal() {
  return fail(429, `A ticket has already been raised from this connection in the last ${IP_WINDOW_HOURS()} hours. We'll reply on that one — check your email for its number. For anything else, WhatsApp us 24×7 on +91 92171 75546.`, { field: 'ip' });
}

async function createTicket(deps, body, { ipHash = null } = {}) {
  const parsed = T.parseNewTicket(body);
  if (!parsed.ok) return fail(400, parsed.error, { field: parsed.field });
  const { orderId, contact, category, message, files } = parsed.value;

  // The full order id or just its 5-character short code (utils/order-ref.js).
  const found = await findOrderByRef(deps.db, orderId, (o) => T.contactMatches(o, contact));
  if (found.error) return fail(500, 'Could not check that order right now. Please try again in a minute.');
  if (found.hint) return fail(404, found.hint, { field: 'order_id' });
  const order = found.order || null;
  // Same answer for "no such order" and "wrong contact": an order id alone must
  // never confirm that an order exists.
  if (!order || !T.contactMatches(order, contact)) {
    return fail(404, 'We could not match that order ID with that email or phone number. Please check both — they must be the ones used when the order was placed.', { field: 'order_id' });
  }
  const realOrderId = order.razorpay_order_id || orderId;

  const byIp = await ipAlreadyRaised(deps, ipHash);
  if (byIp.error && MISSING_TABLE.test(byIp.error.message || '')) return fail(503, NO_TABLE);
  if (byIp.hit) return ipRefusal();

  // One unresolved ticket per order, whatever the topic, until it is closed.
  const open = await unresolvedTicketFor(deps, realOrderId);
  if (open.error && MISSING_TABLE.test(open.error.message || '')) return fail(503, NO_TABLE);
  if (open.error) return fail(500, 'Could not check this order right now. Please try again in a minute.');
  if (open.ticket) return alreadyOpen(open.ticket);

  const now = nowOf(deps);
  const sla = T.slaDates(now);
  const base = {
    order_id: realOrderId,
    customer_name: order.customer_name || null,
    customer_email: order.customer_email || null,
    customer_phone: order.customer_phone || null,
    category: category.id,
    priority: category.priority,
    subject: category.label,
    message,
    evidence: [],
    status: 'open',
    created_at: new Date(now).toISOString(),
    updated_at: new Date(now).toISOString(),
    respond_by: sla.respond_by,
    due_at: sla.due_at,
    last_customer_at: new Date(now).toISOString(),
    source_ip_hash: ipHash,
  };

  let ticket = null;
  for (let attempt = 0; attempt < 5 && !ticket; attempt += 1) {
    const { data, error } = await deps.db.from(TICKETS).insert({ ...base, ticket_no: T.newTicketNo(deps.randomBytes ? deps.randomBytes() : undefined) }).select('*').single();
    if (!error) { ticket = data; break; }
    if (MISSING_TABLE.test(error.message || '')) return fail(503, NO_TABLE);
    // Two submissions at once: the index lets only one through.
    if (error.code === UNIQUE_VIOLATION && String(error.message || '').includes(ONE_OPEN_INDEX)) {
      const winner = await unresolvedTicketFor(deps, realOrderId);
      return winner.ticket ? alreadyOpen(winner.ticket) : fail(409, 'This order already has an open ticket. Please check your email for its number.');
    }
    if (error.code !== UNIQUE_VIOLATION) {
      console.error('[support-ticket] insert:', error.message);
      return fail(500, 'We could not save your ticket just now. Please try again, or WhatsApp us on +91 92171 75546.');
    }
  }
  if (!ticket) return fail(500, 'We could not save your ticket just now. Please try again.');

  await addEvent(deps, ticket.id, { actor: 'customer', kind: 'created', body: message });

  let uploads = [];
  let evidenceError = null;
  if (files.length) {
    if (deps.r2 && deps.r2.configured) uploads = signUploads(deps, ticket.ticket_no, files);
    else evidenceError = 'Photo upload is unavailable right now. Your ticket is open — please WhatsApp the photos to +91 92171 75546 quoting the ticket number.';
  }

  await Promise.all([
    sendBoth(deps, { to: ticket.customer_email, mail: T.customerConfirmation(ticket), wa: { phone: ticket.customer_phone, ...T.customerWhatsApp('received', ticket) } }),
    tellTeamNewTicket(deps, T.ownerNewTicket(ticket, order)),
  ]);

  return ok({ ticket_no: ticket.ticket_no, respond_by: ticket.respond_by, due_at: ticket.due_at, uploads, evidence_error: evidenceError });
}

/**
 * The contact page: anyone may write, order or not. With an order id it is the
 * ordinary order ticket above (the contact must match the order). Without one
 * it is an enquiry, stored with order_id ENQ-<ticket no> (T.enquiryOrderId).
 */
async function createGeneralTicket(deps, body, { ipHash = null } = {}) {
  const parsed = T.parseGeneralTicket(body);
  if (!parsed.ok) return fail(400, parsed.error, { field: parsed.field });
  const { name, email, phone, orderId, category, message } = parsed.value;
  if (orderId) {
    return createTicket(deps, { order_id: orderId, contact: email || phone, category: category.id, message, files: [] }, { ipHash });
  }

  const byIp = await ipAlreadyRaised(deps, ipHash);
  if (byIp.error && MISSING_TABLE.test(byIp.error.message || '')) return fail(503, NO_TABLE);
  if (byIp.hit) return ipRefusal();   // any other lookup error fails open

  const now = nowOf(deps);
  const sla = T.slaDates(now);
  const base = {
    customer_name: name,
    customer_email: email || null,
    customer_phone: phone || null,
    category: category.id,
    priority: category.priority,
    subject: category.label,
    message,
    evidence: [],
    status: 'open',
    created_at: new Date(now).toISOString(),
    updated_at: new Date(now).toISOString(),
    respond_by: sla.respond_by,
    due_at: sla.due_at,
    last_customer_at: new Date(now).toISOString(),
    source_ip_hash: ipHash,
  };
  let ticket = null;
  for (let attempt = 0; attempt < 5 && !ticket; attempt += 1) {
    const ticketNo = T.newTicketNo(deps.randomBytes ? deps.randomBytes() : undefined);
    const { data, error } = await deps.db.from(TICKETS).insert({ ...base, ticket_no: ticketNo, order_id: T.enquiryOrderId(ticketNo) }).select('*').single();
    if (!error) { ticket = data; break; }
    if (MISSING_TABLE.test(error.message || '')) return fail(503, NO_TABLE);
    if (error.code !== UNIQUE_VIOLATION) {
      console.error('[support-ticket] enquiry insert:', error.message);
      return fail(500, 'We could not save your message just now. Please try again, or WhatsApp us on +91 92171 75546.');
    }
  }
  if (!ticket) return fail(500, 'We could not save your message just now. Please try again.');

  await addEvent(deps, ticket.id, { actor: 'customer', kind: 'created', body: message });
  await Promise.all([
    sendBoth(deps, { to: ticket.customer_email, mail: T.customerConfirmation(ticket), wa: { phone: ticket.customer_phone, ...T.customerWhatsApp('received', ticket) } }),
    tellTeamNewTicket(deps, T.ownerNewTicket(ticket, null)),
  ]);
  return ok({ ticket_no: ticket.ticket_no, respond_by: ticket.respond_by, due_at: ticket.due_at, uploads: [] });
}

// ── Customer: evidence ─────────────────────────────────────────────────────

async function signMore(deps, body) {
  const { ticket, error } = await loadTicketFor(deps, body.ticket_no, body.contact);
  if (error) return error;
  const files = T.parseFileMetas(body.files);
  if (!files.ok) return fail(400, files.error);
  if (!files.files.length) return fail(400, 'Choose a file to attach.');
  if ((ticket.evidence || []).length + files.files.length > T.MAX_FILES_PER_TICKET) {
    return fail(409, `A ticket can hold ${T.MAX_FILES_PER_TICKET} files in all.`);
  }
  if (!deps.r2 || !deps.r2.configured) return fail(503, 'Photo upload is unavailable right now. Please WhatsApp the photos to +91 92171 75546 quoting your ticket number.');
  return ok({ uploads: signUploads(deps, ticket.ticket_no, files.files) });
}

/** The browser says the PUTs are done; check they really landed before listing them. */
async function attachEvidence(deps, body, { eventBody = null } = {}) {
  const { ticket, error } = await loadTicketFor(deps, body.ticket_no, body.contact);
  if (error) return error;
  const claimed = Array.isArray(body.files) ? body.files.slice(0, T.MAX_FILES_PER_SUBMISSION) : [];
  if (!claimed.length) return fail(400, 'Nothing to attach.');
  const have = Array.isArray(ticket.evidence) ? ticket.evidence : [];
  const haveKeys = new Set(have.map((e) => e.key));

  const accepted = [];
  const rejected = [];
  for (const c of claimed) {
    const key = String((c && c.key) || '');
    const type = String((c && c.type) || '').toLowerCase().split(';')[0].trim();
    const spec = T.EVIDENCE_TYPES[type];
    if (!T.isEvidenceKeyFor(key, ticket.ticket_no) || !spec) { rejected.push(T.cleanFileName(c && c.name)); continue; }
    if (haveKeys.has(key)) continue;
    const head = await safe('head', () => deps.r2.head(key));
    const sentType = head && head.contentType ? String(head.contentType).split(';')[0].trim().toLowerCase() : type;
    if (!head || !head.exists || head.size <= 0 || head.size > spec.maxBytes || sentType !== type) { rejected.push(T.cleanFileName(c && c.name)); continue; }
    accepted.push({ key, name: T.cleanFileName(c.name), type, size: head.size });
  }
  if (have.length + accepted.length > T.MAX_FILES_PER_TICKET) return fail(409, `A ticket can hold ${T.MAX_FILES_PER_TICKET} files in all.`);
  if (!accepted.length) {
    return fail(400, rejected.length ? `We could not receive: ${rejected.join(', ')}. Please try attaching again.` : 'Those files were already attached.');
  }

  const merged = [...have, ...accepted];
  const iso = new Date(nowOf(deps)).toISOString();
  // A photo is an answer: the ticket waits on us again.
  const { error: upErr } = await deps.db.from(TICKETS).update({ evidence: merged, updated_at: iso, last_customer_at: iso,
    ...(ticket.status === 'waiting_customer' ? { status: 'in_progress' } : {}) }).eq('id', ticket.id);
  if (upErr) return fail(500, 'Your files uploaded but could not be attached. Please try again.');
  await addEvent(deps, ticket.id, { actor: 'customer', kind: 'message', body: eventBody || `Attached ${accepted.length} file${accepted.length === 1 ? '' : 's'}.`, attachments: accepted });

  // Owner: small images ride along, so they can be judged from the inbox.
  const attachments = [];
  let budget = 8 * 1024 * 1024;
  const listing = [];
  for (const f of accepted) {
    let attached = false;
    if (T.evidenceKind(f.type) === 'image' && f.type !== 'image/heic' && f.size <= 2.5 * 1024 * 1024 && f.size <= budget && attachments.length < 4) {
      const got = await safe('fetch evidence', () => deps.r2.get(f.key));
      if (got && got.ok) { attachments.push({ filename: f.name, content: Buffer.from(got.body), contentType: f.type }); budget -= f.size; attached = true; }
    }
    listing.push({ ...f, attached });
  }
  const mail = T.ownerEvidence(ticket, { files: listing });
  await tellOwner(deps, { ...mail, attachments });

  return ok({ attached: accepted.length, rejected });
}

// ── Customer: look up / reply ──────────────────────────────────────────────

async function lookupTicket(deps, body) {
  const { ticket, error } = await loadTicketFor(deps, body.ticket_no, body.contact);
  if (error) return error;
  return ok({ ticket: T.publicTicket(ticket, await loadEvents(deps, ticket.id), nowOf(deps)) });
}

/** "I lost my ticket number": every ticket on an order the caller owns. */
async function findTickets(deps, body) {
  let orderId = T.cleanOrderId(body.order_id);
  if (!orderId) return fail(400, 'Enter your order ID.');
  // A short code (AB3CD) or an id typed without its dashes: tickets are stored
  // under the full id, so find the caller's own order first.
  const ref = parseOrderRef(orderId);
  if (ref.kind === 'date') return fail(404, DATE_HINT);
  if (ref.kind === 'code' || ref.kind === 'datecode') {
    const found = await findOrderByRef(deps.db, orderId, (o) => T.contactMatches(o, body.contact), { select: 'razorpay_order_id,customer_email,customer_phone' });
    if (found.order) orderId = found.order.razorpay_order_id;
  }
  const { data, error } = await deps.db.from(TICKETS).select('*').eq('order_id', orderId).order('created_at', { ascending: false });
  if (error) return MISSING_TABLE.test(error.message || '') ? fail(503, NO_TABLE) : fail(500, 'Could not look that up right now.');
  const mine = (data || []).filter((t) => T.contactMatches(t, body.contact));
  if (!mine.length) return fail(404, 'No tickets found for that order and contact.');
  return ok({ tickets: mine.map((t) => ({ ticket_no: t.ticket_no, status: t.status, status_label: T.STATUS_LABEL[t.status], category_label: (T.CATEGORY_BY_ID[t.category] || {}).label, created_at: t.created_at })) });
}

async function customerReply(deps, body) {
  const { ticket, error } = await loadTicketFor(deps, body.ticket_no, body.contact);
  if (error) return error;
  const message = String(body.message || '').replace(/\r\n/g, '\n').trim();
  if (message.length < 3) return fail(400, 'Please write your message.');
  if (message.length > T.MAX_MESSAGE) return fail(400, `Please keep it under ${T.MAX_MESSAGE} characters.`);
  const files = T.parseFileMetas(body.files);
  if (!files.ok) return fail(400, files.error);

  const now = nowOf(deps);
  const iso = new Date(now).toISOString();
  const patch = { last_customer_at: iso, updated_at: iso };
  let reopened = false;
  if (ticket.status === 'closed') {
    if (!T.canReopen(ticket, now)) return fail(409, `This ticket was closed more than ${T.REOPEN_WINDOW_DAYS} days ago. Please open a new ticket and mention ${ticket.ticket_no}.`);
    const other = await unresolvedTicketFor(deps, ticket.order_id, ticket.id);
    if (other.ticket) return alreadyOpen(other.ticket);
    const sla = T.slaDates(now);
    Object.assign(patch, { status: 'open', closed_at: null, resolution: null, reopened_count: (ticket.reopened_count || 0) + 1,
      respond_by: sla.respond_by, due_at: sla.due_at, delay_notices: 0, delay_notified_at: null, owner_reminded_at: null, first_response_at: null });
    reopened = true;
  } else if (ticket.status === 'waiting_customer') {
    // They have answered: the clock restarts with at least a day on it.
    const due = new Date(Math.max(new Date(ticket.due_at).getTime() || 0, now + T.RESPOND_HOURS * 3600 * 1000)).toISOString();
    Object.assign(patch, { status: 'in_progress', due_at: due, delay_notices: 0 });
  }
  if (files.files.length && ((ticket.evidence || []).length + files.files.length > T.MAX_FILES_PER_TICKET)) {
    return fail(409, `A ticket can hold ${T.MAX_FILES_PER_TICKET} files in all.`);
  }
  const { error: upErr } = await deps.db.from(TICKETS).update(patch).eq('id', ticket.id);
  if (upErr && reopened && String(upErr.message || '').includes(ONE_OPEN_INDEX)) {
    const other = await unresolvedTicketFor(deps, ticket.order_id, ticket.id);
    if (other.ticket) return alreadyOpen(other.ticket);
  }
  if (upErr) return fail(500, 'Could not send your message. Please try again.');

  if (reopened) await addEvent(deps, ticket.id, { actor: 'system', kind: 'status', body: 'Reopened by the customer.' });
  await addEvent(deps, ticket.id, { actor: 'customer', kind: 'message', body: message });

  let uploads = [];
  if (files.files.length && deps.r2 && deps.r2.configured) uploads = signUploads(deps, ticket.ticket_no, files.files);

  await tellOwner(deps, T.ownerCustomerReply({ ...ticket, ...patch }, message, files.files));
  return ok({ reopened, uploads, status: patch.status || ticket.status });
}

// ── Staff ──────────────────────────────────────────────────────────────────

async function loadById(deps, id) {
  const { data, error } = await deps.db.from(TICKETS).select('*').eq('id', id).maybeSingle();
  if (error) return { error: fail(500, error.message) };
  if (!data) return { error: fail(404, 'Ticket not found.') };
  return { ticket: data };
}

async function staffReply(deps, { id, message, status }) {
  const { ticket, error } = await loadById(deps, id);
  if (error) return error;
  const text = String(message || '').trim();
  if (text.length < 2) return fail(400, 'Write a reply first.');
  if (ticket.status === 'closed') return fail(409, 'This ticket is closed. Reopen it to reply.');
  const next = ['in_progress', 'waiting_customer'].includes(status) ? status : 'in_progress';
  const iso = new Date(nowOf(deps)).toISOString();
  const patch = { status: next, last_staff_at: iso, updated_at: iso, ...(ticket.first_response_at ? {} : { first_response_at: iso }) };
  const { error: upErr } = await deps.db.from(TICKETS).update(patch).eq('id', ticket.id);
  if (upErr) return fail(500, upErr.message);
  await addEvent(deps, ticket.id, { actor: 'staff', kind: 'message', body: text, action: 'reply' });
  const t = { ...ticket, ...patch };
  await sendBoth(deps, { to: t.customer_email, mail: T.customerReply(t, text) });
  return ok({ status: next, emailed: !!t.customer_email });
}

async function staffNote(deps, { id, body }) {
  const { ticket, error } = await loadById(deps, id);
  if (error) return error;
  const text = String(body || '').trim();
  if (!text) return fail(400, 'Write the note first.');
  await addEvent(deps, ticket.id, { actor: 'staff', kind: 'note', body: text, internal: true, action: 'note' });
  return ok();
}

async function staffSetStatus(deps, { id, status }) {
  const { ticket, error } = await loadById(deps, id);
  if (error) return error;
  if (!['open', 'in_progress', 'waiting_customer'].includes(status)) return fail(400, 'Unknown status.');
  if (ticket.status === 'closed') return fail(409, 'This ticket is closed. Reopen it first.');
  const iso = new Date(nowOf(deps)).toISOString();
  const { error: upErr } = await deps.db.from(TICKETS).update({ status, updated_at: iso, last_staff_at: iso }).eq('id', ticket.id);
  if (upErr) return fail(500, upErr.message);
  await addEvent(deps, ticket.id, { actor: 'staff', kind: 'status', body: `Status set to ${T.STATUS_LABEL[status]}.`, internal: true, action: 'status' });
  return ok({ status });
}

/**
 * Closing requires a resolution: it is the message the customer receives.
 * `quiet` (owner, 25 Dec 2026: old tickets already settled) closes with no
 * email or WhatsApp; the ticket page still shows the resolution.
 */
async function staffClose(deps, { id, resolution, quiet, noReply = false }) {
  const silent = quiet === true;
  const { ticket, error } = await loadById(deps, id);
  if (error) return error;
  const text = String(resolution || '').trim();
  if (text.length < 5) return fail(400, 'Write what was done to resolve it — the customer receives this.');
  if (ticket.status === 'closed') return fail(409, 'Already closed.');
  const iso = new Date(nowOf(deps)).toISOString();
  const patch = { status: 'closed', resolution: text.slice(0, 2000), closed_at: iso, updated_at: iso, last_staff_at: iso, ...(ticket.first_response_at || silent ? {} : { first_response_at: iso }) };
  const { error: upErr } = await deps.db.from(TICKETS).update(patch).eq('id', ticket.id);
  if (upErr) return fail(500, upErr.message);
  await addEvent(deps, ticket.id, { actor: 'staff', kind: 'status', body: `Closed: ${patch.resolution}`, action: 'close' });
  if (silent) {
    await addEvent(deps, ticket.id, { actor: 'system', kind: 'status', body: 'Closed without a message: no email or WhatsApp was sent.', internal: true });
    return ok({ status: 'closed', messaged: false });
  }
  const t = { ...ticket, ...patch };
  await sendBoth(deps, { to: t.customer_email, mail: T.customerClosed(t, { noReply }), wa: { phone: t.customer_phone, ...T.customerWhatsApp('closed', t) } });
  return ok({ status: 'closed' });
}

async function staffReopen(deps, { id }) {
  const { ticket, error } = await loadById(deps, id);
  if (error) return error;
  if (ticket.status !== 'closed') return fail(409, 'Only a closed ticket can be reopened.');
  const other = await unresolvedTicketFor(deps, ticket.order_id, ticket.id);
  if (other.ticket) return fail(409, `Order ${ticket.order_id} already has an open ticket (${other.ticket.ticket_no}). Close that one first, or continue there.`, { existing_ticket: other.ticket.ticket_no });
  const now = nowOf(deps);
  const sla = T.slaDates(now);
  const iso = new Date(now).toISOString();
  const { error: upErr } = await deps.db.from(TICKETS).update({
    status: 'open', closed_at: null, resolution: null, reopened_count: (ticket.reopened_count || 0) + 1,
    respond_by: sla.respond_by, due_at: sla.due_at, delay_notices: 0, delay_notified_at: null, owner_reminded_at: null, updated_at: iso,
  }).eq('id', ticket.id);
  if (upErr && String(upErr.message || '').includes(ONE_OPEN_INDEX)) return fail(409, `Order ${ticket.order_id} already has an open ticket. Close that one first, or continue there.`);
  if (upErr) return fail(500, upErr.message);
  await addEvent(deps, ticket.id, { actor: 'staff', kind: 'status', body: 'Reopened by staff.', internal: true, action: 'reopen' });
  return ok({ status: 'open' });
}

// ── The hourly watchdog ────────────────────────────────────────────────────

/**
 * Tell customers about delays, and the owner about neglect.
 * Each notice is CLAIMED with a conditional update before it is sent, so two
 * overlapping runs cannot both send it.
 */
// We have answered and the next step is theirs: "this is taking longer, you do not
// need to do anything" would be wrong. Any doubt sends the notice as before.
async function waitsOnCustomer(deps, t, now) {
  const events = await loadEvents(deps, t.id);
  if (!events.some((e) => e.actor === 'staff' && e.kind === 'message' && !e.internal)) return false;
  let order = null; let ret = null;
  if (t.order_id && !/^ENQ-/.test(t.order_id)) {
    const [o, r] = await Promise.all([
      deps.db.from('orders').select('*').eq('razorpay_order_id', t.order_id).limit(1).maybeSingle(),
      deps.db.from('return_requests').select('status,refund_status').eq('order_display_id', t.order_id).limit(1).maybeSingle(),
    ]);
    if (o.error || r.error) return false;
    order = o.data || null; ret = r.data || null;
  }
  return require('./ticket-silence').waitingOnCustomer({ ticket: t, events, order, ret, now });
}

async function runSlaSweep(deps, { dryRun = false, limit = 60 } = {}) {
  const now = nowOf(deps);
  const { data, error } = await deps.db.from(TICKETS).select('*').in('status', ['open', 'in_progress']).order('due_at', { ascending: true }).limit(500);
  if (error) {
    if (MISSING_TABLE.test(error.message || '')) return { ok: true, skipped: 'tickets table not created yet' };
    return { ok: false, error: error.message };
  }
  const out = { ok: true, dry_run: dryRun, checked: (data || []).length, delay_notices: [], owner_nudges: [], failed: [] };
  let sent = 0;
  for (const t of data || []) {
    if (sent >= limit) break;

    if (T.ownerNudgeDue(t, now)) {
      if (dryRun) { out.owner_nudges.push(t.ticket_no); sent += 1; }
      else {
        const claim = await deps.db.from(TICKETS).update({ owner_reminded_at: new Date(now).toISOString() })
          .eq('id', t.id).is('owner_reminded_at', null).select('id');
        if (!claim.error && claim.data && claim.data.length) {
          await tellOwner(deps, T.ownerNudge(t));
          out.owner_nudges.push(t.ticket_no); sent += 1;
        }
      }
    }

    const n = Number(t.delay_notices) || 0;
    if (T.delayNoticeDue(t, now) && !(await safe('waiting on the customer', () => waitsOnCustomer(deps, t, now)))) {
      if (dryRun) { out.delay_notices.push(t.ticket_no); sent += 1; continue; }
      const claim = await deps.db.from(TICKETS)
        .update({ delay_notices: n + 1, delay_notified_at: new Date(now).toISOString() })
        .eq('id', t.id).eq('delay_notices', n).in('status', ['open', 'in_progress']).select('id');
      if (claim.error) { out.failed.push(`${t.ticket_no}: ${claim.error.message}`); continue; }
      if (!claim.data || !claim.data.length) continue;
      const fresh = { ...t, delay_notices: n + 1 };
      await Promise.all([
        sendBoth(deps, { to: t.customer_email, mail: T.customerDelay(fresh, now), wa: { phone: t.customer_phone, ...T.customerWhatsApp('delay', t) } }),
        tellOwner(deps, T.ownerOverdue(fresh, now)),
      ]);
      await addEvent(deps, t.id, { actor: 'system', kind: 'delay', body: `Told the customer this is taking longer than the promised 24–48 hours (notice ${n + 1}).` });
      out.delay_notices.push(t.ticket_no); sent += 1;
    }
  }
  return out;
}

module.exports = {
  createTicket, createGeneralTicket, signMore, attachEvidence, lookupTicket, findTickets, customerReply,
  staffReply, staffNote, staffSetStatus, staffClose, staffReopen, runSlaSweep,
  loadEvents, MISSING_TABLE,
};

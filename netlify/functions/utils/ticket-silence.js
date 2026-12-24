'use strict';

/**
 * Owner, 25 Dec 2026: "auto close tickets if customer does not replies within
 * 48 hours." The clock starts at OUR last answer: a ticket still waiting on us
 * never closes. Runs in support-ticket-ai-scheduled under the owner's
 * auto-close switch.
 *
 * Kept open, whatever the clock says, while the next move is ours:
 *   - money is due back on the order, or its return is not finished;
 *   - the order has not been picked up by the courier yet;
 *   - our last message promised to come back ("we will check and update you").
 * A photo added on the ticket page or an email to the support mailbox is a
 * reply too, though neither shows as a message on the ticket.
 */

const AI = require('./support-ticket-ai');

const HOUR = 3600 * 1000;
const SILENT_HOURS = 48;
// Tickets already silent for 48 hours when this began close without a message;
// later ones get the closing email.
const RULE_START = Date.parse('2026-12-25T06:00:00Z');

const ms = (v) => { const t = new Date(v || 0).getTime(); return Number.isFinite(t) ? t : 0; };

const WE = String.raw`(?:we|i|our (?:\w+ ){0,2}team|the team|a team member|someone)`;
const ACT = String.raw`(?:check|look into|update you|get back|inform you|let you know|escalate|arrange|resolve|refund|initiate|process|send you|share|contact you|call you|verify|investigate|try)`;
const PROMISES = [
  new RegExp(String.raw`\b(?:${WE}(?: will|'ll|’ll| shall)|(?:allow|let) (?:me|us)(?: to)?)\s+(?:\w+\s+){0,3}?${ACT}`, 'i'),
  new RegExp(String.raw`\b(?:${WE}(?: is| are| am|'m|’m|'re|’re)|im)\s+(?:\w+\s+){0,2}?(?:checking|looking into|verifying|investigating|working on|working to|arranging|escalating)`, 'i'),
  /\b(?:allow|give) (?:me|us) (?:some|a little|a few|\d)/i,
  /\b(?:refund|amount|money|replacement)\b[^.!?\n]{0,60}\bwill be\b/i,
  /\bi will \w+ (?:the|you) tracking\b/i,
  /\b(?:get|getting|come|revert) back to you\b/i,
];
// "If you …, we will …" and "Please submit …, and we will …" leave the next step with the customer.
const THEIRS = /\b(?:if|once you|when you|after you)\b|\bplease (?:submit|send|share|provide|reply|visit|create|initiate)\b.*\b(?:and|so) we\b/i;
/** Does this message leave the next step with us? */
function promises(text) {
  return String(text || '').split(/(?<=[.!?])\s+|\n+/).some((s) => !THEIRS.test(s) && PROMISES.some((re) => re.test(s)));
}

const REFUND_DONE = new Set(['COMPLETED', 'PROCESSED']);
const RETURN_DONE = new Set(['refunded', 'wallet_issued', 'completed', 'cancelled']);

/** What is still owed to this customer, or ''. */
function owed({ order, ret, now }) {
  if (ret && !['rejected', 'cancelled'].includes(String(ret.status || '').toLowerCase()) && !RETURN_DONE.has(String(ret.refund_status || '').toLowerCase())) return 'their return is not finished';
  if (!order) return '';
  const status = String(order.status || '').toLowerCase();
  const state = String(order.refund_state || '').toUpperCase();
  if (['refund_pending', 'refund_failed'].includes(status) || (state && !REFUND_DONE.has(state))) return 'a refund is not finished';
  const paid = !!String(order.razorpay_payment_id || '').trim();
  const stage = (AI.orderSummary(order, now) || {}).stage;
  if (stage === 'booked' || stage === 'not_shipped') return 'the courier has not picked the order up yet';
  const back = status === 'cancelled' || stage === 'rto';
  if (paid && back && !REFUND_DONE.has(state)) return 'a paid order came back or was cancelled with no refund on it';
  return '';
}

const fmtDay = (t) => new Date(t).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long' });
const closeText = (repliedAt) => `We replied to you on ${fmtDay(repliedAt)} and have not heard back, so we have closed this ticket. If you still need help, reply on your ticket page within 7 days and it opens again.`;

/** 9 am to 9 pm in India: customers are not messaged at night. */
function dayTime(now) {
  const h = new Date(now + 5.5 * HOUR).getUTCHours();
  return h >= 9 && h < 21;
}

/** Our last answer, if it is still the last word: { last, repliedAt, from } or { why }. from = our latest act on it. */
function answered({ ticket, events }) {
  if (!ticket || ticket.status === 'closed') return { why: 'closed' };
  const mine = (events || []).filter((e) => e.actor === 'staff');
  const said = mine.filter((e) => e.kind === 'message' && !e.internal);
  if (!said.length) return { why: 'not answered yet' };
  const last = said.reduce((a, b) => (ms(b.created_at) >= ms(a.created_at) ? b : a));
  const repliedAt = ms(last.created_at);
  const customerAt = Math.max(ms(ticket.last_customer_at || ticket.created_at), ...(events || []).filter((e) => e.actor === 'customer').map((e) => ms(e.created_at)));
  if (customerAt > repliedAt) return { why: 'waiting on us' };
  // Reopening it, a note or a status change by the team starts the 48 hours again.
  return { last, repliedAt, from: Math.max(...mine.map((e) => ms(e.created_at))) };
}
const oursToDo = ({ last, order, ret, now }) => owed({ order, ret, now }) || (promises(last.body) ? 'our last reply says we will come back to them' : '');

/**
 * events = every event of the ticket.
 * → { ok, quiet, text, repliedAt } or { ok:false, why, held? } (held = silent long enough, but the next step is ours)
 */
function judge({ ticket, events, order, ret, now }) {
  const a = answered({ ticket, events });
  if (a.why) return { ok: false, why: a.why };
  const dueAt = a.from + SILENT_HOURS * HOUR;
  if (now < dueAt) return { ok: false, why: 'less than 48 hours' };
  const why = oursToDo({ last: a.last, order, ret, now });
  if (why) return { ok: false, held: true, why, repliedAt: a.repliedAt };
  return { ok: true, quiet: dueAt < RULE_START, text: closeText(a.repliedAt), repliedAt: a.repliedAt };
}

/** We have answered and the next step is the customer's: no "this is taking longer" notice is due. */
function waitingOnCustomer({ ticket, events, order, ret, now }) {
  const a = answered({ ticket, events });
  return !a.why && !oursToDo({ last: a.last, order, ret, now });
}

const PER_RUN = 30;

/**
 * Close what is due. deps.mailFrom(email, sinceMs) → { snippet } | null reads the
 * support mailbox; if it cannot be read, tickets with an email address wait.
 */
async function closeSilent(deps, { tickets, replies, orders, now, dryRun, limit = PER_RUN }) {
  const A = require('./support-ticket-actions');
  const out = { silent_closed: [], silent_quiet: [], would_close_silent: [], silent_held: [], email_replies: [], silent_failed: [] };
  const old = (tickets || []).filter((t) => t.status !== 'closed' && replies.get(t.id) && now - ms(replies.get(t.id)) >= SILENT_HOURS * HOUR
    && ms(t.last_customer_at || t.created_at) <= ms(replies.get(t.id)))
    .sort((a, b) => ms(replies.get(a.id)) - ms(replies.get(b.id)));
  if (!old.length) return out;

  const rets = new Map();
  const ids = [...new Set(old.map((t) => t.order_id).filter((x) => x && !/^ENQ-/.test(x)))];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await deps.db.from('return_requests').select('order_display_id,status,refund_status').in('order_display_id', ids.slice(i, i + 100));
    if (error) throw new Error(`returns: ${error.message}`);
    for (const r of data || []) rets.set(r.order_display_id, r);
  }

  let left = limit;
  const one = async (t) => {
    try {
      const j = judge({ ticket: t, events: await A.loadEvents(deps, t.id), order: orders.get(t.order_id) || null, ret: rets.get(t.order_id) || null, now });
      if (!j.ok && !j.held) return;
      if (j.ok && !j.quiet && !dryRun && !dayTime(now)) return;
      if (t.customer_email) {
        const mail = await deps.mailFrom(t.customer_email, j.repliedAt);
        if (mail) {
          out.email_replies.push(t.ticket_no);
          // The team already has the email itself (support-mail-forward), so nobody is mailed about it again.
          if (!dryRun) await A.customerReply({ ...deps, sendEmail: async () => {} }, { ticket_no: t.ticket_no, contact: t.customer_email, message: `Replied by email: ${mail.snippet || '(see the support mailbox)'}` });
          return;
        }
      }
      if (j.held) { out.silent_held.push({ ticket: t.ticket_no, why: j.why }); return; }
      if (left <= 0) return;
      left -= 1;
      if (dryRun) { out.would_close_silent.push({ ticket: t.ticket_no, quiet: j.quiet }); return; }
      const res = await A.staffClose(deps, { id: t.id, resolution: j.text, quiet: j.quiet, noReply: true });
      if (res.status !== 200) { out.silent_failed.push({ ticket: t.ticket_no, error: res.body && res.body.error }); return; }
      (j.quiet ? out.silent_quiet : out.silent_closed).push(t.ticket_no);
    } catch (e) { out.silent_failed.push({ ticket: t.ticket_no, error: e.message }); }
  };
  for (let i = 0; i < old.length && left > 0; i += 6) await Promise.all(old.slice(i, i + 6).map(one));
  return out;
}

module.exports = { SILENT_HOURS, RULE_START, promises, owed, judge, waitingOnCustomer, closeText, dayTime, closeSilent };

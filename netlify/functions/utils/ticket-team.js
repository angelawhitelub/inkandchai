'use strict';

/**
 * Who answered and who resolved each support ticket (owner, 23 Dec 2026: "i want
 * record the no of tickets the employee resolves").
 *
 * support_ticket_events has no column for the person, so the name is its own
 * private row written together with the reply / close / reopen it belongs to:
 *   actor staff, kind status, internal true, body "👤 close · someone@example.com"
 * A staff note is kind "note", so nobody can type a row like this by hand, and
 * internal rows never reach the customer or the AI drafts.
 * Automatic replies and closes carry no name and are counted for nobody.
 */

const MARK = '👤 ';
const LINE = /^👤 (reply|close|reopen|note|status) · (\S+)$/u;
const IST = 5.5 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;

/** The person behind an admin request: a staff email, "owner", or null for our own jobs. */
function personOf(payload) {
  const sub = String((payload && payload.sub) || '');
  if (sub.startsWith('system:')) return null;
  if (payload && payload.role && payload.role !== 'owner') return sub.replace(/^email:/, '').trim().toLowerCase() || null;
  return 'owner';
}

const line = (action, by) => `${MARK}${action} · ${by}`;

function parse(e) {
  if (!e || e.actor !== 'staff' || e.kind !== 'status' || !e.internal) return null;
  const m = LINE.exec(String(e.body || ''));
  return m ? { action: m[1], by: m[2] } : null;
}

/** For the ticket screen: put each name on the event it belongs to. */
function foldNames(events) {
  const out = [];
  for (const e of events || []) {
    const who = parse(e);
    if (!who) { out.push({ ...e }); continue; }
    const mine = out.slice().reverse().find((x) => x.actor === 'staff' && !x.by);
    if (mine) mine.by = who.by;
  }
  return out;
}

/** [from, to) in ms for a period named in Indian time. */
function periodRange(period, now) {
  const local = new Date(now + IST);
  const today = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - IST;
  const month = (back) => Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - back, 1) - IST;
  switch (period) {
    case 'yesterday': return [today - DAY, today];
    case '7d': return [today - 6 * DAY, today + DAY];
    case 'month': return [month(0), today + DAY];
    case 'last_month': return [month(1), month(0)];
    default: return [today, today + DAY];
  }
}

const dayOf = (at) => new Date(Date.parse(at) + IST).toISOString().slice(0, 10);

/**
 * One row per person. "resolved" counts a ticket once, for the person whose
 * close still stands; a ticket the customer or we reopened is "came_back".
 */
function summarise(rows, tickets) {
  const byId = new Map((tickets || []).map((t) => [t.id, t]));
  const people = new Map();
  for (const e of rows || []) {
    const who = parse(e);
    if (!who || !['reply', 'close'].includes(who.action)) continue;
    if (!people.has(who.by)) people.set(who.by, { by: who.by, replies: 0, answered: new Set(), done: new Map(), back: new Set(), days: new Map() });
    const p = people.get(who.by);
    const day = dayOf(e.created_at);
    if (!p.days.has(day)) p.days.set(day, { day, resolved: 0, replies: 0 });
    if (who.action === 'reply') { p.replies += 1; p.answered.add(e.ticket_id); p.days.get(day).replies += 1; continue; }
    const t = byId.get(e.ticket_id);
    // The close that still stands is the one the ticket's own closed_at belongs to.
    const stands = t && t.status === 'closed' && t.closed_at && Math.abs(Date.parse(t.closed_at) - Date.parse(e.created_at)) < 60000;
    if (!stands) { p.back.add(e.ticket_id); continue; }
    if (p.done.has(t.id)) continue;
    p.done.set(t.id, { id: t.id, ticket_no: t.ticket_no, order_id: t.order_id, category: t.category, closed_at: t.closed_at, resolution: String(t.resolution || '').slice(0, 160) });
    p.days.get(day).resolved += 1;
  }
  return [...people.values()].map((p) => ({
    by: p.by,
    resolved: p.done.size,
    came_back: [...p.back].filter((id) => !p.done.has(id)).length,
    replies: p.replies,
    tickets_answered: p.answered.size,
    days: [...p.days.values()].sort((a, b) => b.day.localeCompare(a.day)),
    tickets: [...p.done.values()].sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at)),
  })).sort((a, b) => (a.by === 'owner') - (b.by === 'owner') || b.resolved - a.resolved || b.replies - a.replies);
}

/** Read the period from the database and add it up. */
async function teamRecord(db, period, now) {
  const [from, to] = periodRange(period, now);
  const rows = [];
  for (let at = 0; ; at += 1000) {
    const { data, error } = await db.from('support_ticket_events').select('ticket_id,actor,kind,internal,body,created_at')
      .eq('actor', 'staff').eq('kind', 'status').eq('internal', true).like('body', `${MARK}%`)
      .gte('created_at', new Date(from).toISOString()).lt('created_at', new Date(to).toISOString())
      .order('created_at', { ascending: true }).range(at, at + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const ids = [...new Set(rows.filter((r) => (parse(r) || {}).action === 'close').map((r) => r.ticket_id))];
  const tickets = [];
  for (let i = 0; i < ids.length; i += 150) {
    const { data, error } = await db.from('support_tickets').select('id,ticket_no,order_id,category,status,closed_at,resolution').in('id', ids.slice(i, i + 150));
    if (error) throw new Error(error.message);
    tickets.push(...(data || []));
  }
  return { period, from: new Date(from).toISOString(), to: new Date(to).toISOString(), people: summarise(rows, tickets) };
}

module.exports = { MARK, personOf, line, parse, foldNames, periodRange, summarise, teamRecord };

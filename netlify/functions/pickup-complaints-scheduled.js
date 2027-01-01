/**
 * Scheduled: pickup-complaints-scheduled -- at :10 and :40 of every hour (jobs.toml)
 *
 * Reads new WhatsApp/Instagram chats, support tickets and emails to support@
 * for customers who say their order is not picked up, late or not received, and
 * marks the orders that no courier has picked up (utils/pickup-complaints).
 * Marked orders go to the top of Not Picked Up, first in the warehouse pick app
 * and the 9 PM booking run, and into the 4 PM label email
 * (complaint-labels-scheduled). Writes one KV document; sends nothing.
 *
 * Owner over HTTP:
 *   GET            what the next run would mark (saves nothing)
 *   GET  ?days=30  the same, reading that many days back
 *   POST {days}    run now and save
 *   {fresh:true} or ?fresh=1  read everything anew instead of adding to the saved
 *                  marks: after a change of the reading rules. Marks set by hand stay.
 *   POST {heard: [{ phone, at, text }, { email, at, subject, text }]}  what
 *                  customers wrote to the shop's own WhatsApp number, which the
 *                  website cannot read, and to support@ for when it is signed out
 *                  of that mailbox; a daily job on the shop's computer hands both
 *                  in. Add dry_run:true to only look.
 *   replies:true or ?replies=1  also answers with who should get the owner's
 *                  "picked up today or tomorrow" reply on the shop's own number
 *                  (utils/team-replies); that job sends it in WhatsApp Web
 *   POST {replied: [{ phone, orders }]}  who got it, so nobody is told twice
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { listNotPicked, REPORT_DAYS } = require('./utils/not-picked-up-list');
const C = require('./utils/pickup-complaints');
const T = require('./utils/team-replies');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

async function run({ dryRun, days, fresh, heard, replies }, deps = {}) {
  const now = deps.now || Date.now();
  const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { orders, rows } = await (deps.listNotPicked || listNotPicked)(db, { minHours: 0, days: REPORT_DAYS, now });
  const kv = deps.kv || C.store();
  let team;
  let handedIn;
  if (heard) {
    const saved = await C.readJSON(kv, 'heard');
    const { list, added } = C.addHeard(saved.list, heard, orders, now, { team: C.mailDeps(db).team });
    const any = (k) => heard.some((m) => m && m[k]);
    team = { read_at: any('phone') ? now : saved.read_at, mail_at: any('email') ? now : saved.mail_at, list };
    handedIn = { messages: heard.length, new_and_kept: added };
    if (!dryRun) await kv.setJSON('heard', team);
  }
  const { marks, read, errors, team_read_at, mail_read_at } = await C.scan({ db, kv, orders, now, mail: deps.mail, heard: team }, { dryRun, days, fresh });
  const waiting = new Set(orders.map((o) => o.razorpay_order_id));
  const list = Object.entries(C.joinMarks({ marks })).filter(([id]) => waiting.has(id));
  let reply;
  if (replies) {
    const said = (team || await C.readJSON(kv, 'heard')).list;
    reply = await T.due({ heard: said, raw: heard, orders, rows, now, marks: C.joinMarks({ marks, cancels: true }), replied: await C.readJSON(kv, 'replied') }, deps);
  }
  return {
    dry_run: !!dryRun, not_picked_up: orders.length, read, errors, team_read_at, mail_read_at, ...(handedIn ? { heard: handedIn } : {}),
    marked: list.length, about_pickup: list.filter(([, m]) => m.kind === 'pickup').length, asked_to_cancel: list.filter(([, m]) => m.cancel).length,
    ...(reply ? { replies: reply } : {}),
    orders: list.sort((a, b) => b[1].last_at - a[1].last_at).map(([order_id, m]) => ({ order_id, ...m })),
  };
}

/** The reply was sent to these: remembered, so nobody is told twice. */
async function told(list, deps = {}) {
  const kv = deps.kv || C.store();
  const [saved, heard] = await Promise.all([C.readJSON(kv, 'replied'), C.readJSON(kv, 'heard')]);
  const next = T.remember(saved, list, heard.list, deps.now);
  await kv.setJSON('replied', next);
  return { saved: Object.keys(next).filter((id) => !saved[id]).length, told_in_all: Object.keys(next).length };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { body = {}; }
  const q = event.queryStringParameters || {};
  const asked = Number(body.days || q.days) || 0;
  const fresh = !fromCron && (body.fresh === true || q.fresh === '1');
  try {
    if (!fromCron && event.httpMethod === 'POST' && Array.isArray(body.replied)) return json(200, await told(body.replied));
    const heard = !fromCron && event.httpMethod === 'POST' && Array.isArray(body.heard) ? body.heard : undefined;
    const replies = !fromCron && (body.replies === true || q.replies === '1');
    const r = await run({ heard, replies, dryRun: !fromCron && (event.httpMethod !== 'POST' || body.dry_run === true), days: asked ? Math.min(60, Math.max(1, asked)) : undefined, fresh });
    console.log(`[pickup-complaints] read ${JSON.stringify(r.read)}, ${r.marked} orders marked${Object.keys(r.errors).length ? `, ${JSON.stringify(r.errors)}` : ''}`);
    return json(200, r);
  } catch (e) {
    console.error('[pickup-complaints]', e);
    return json(500, { error: e.message });
  }
};

exports._test = { run, told };

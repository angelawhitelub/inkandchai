/**
 * Scheduled: xb-late-report-scheduled -- 11:00 IST, Monday to Saturday (jobs.toml)
 *
 * Emails our XpressBees account manager the parcels that are late, stuck or
 * lost, with an Excel sheet, and a copy to the owner (utils/xb-late). Owner
 * asked for it on 26 Dec 2026. Reads orders and tracking only; changes no
 * order and books nothing. No parcels on the list: no email.
 *
 * Worker secrets (the repo is public, so no address is written here):
 *   XB_LATE_REPORT_TO     the account manager. Empty = the job is off.
 *   XB_LATE_REPORT_OWNER  the owner: replies go here, and so does the copy.
 *
 * KV store "xb-late": "state" { day, seen: { awb: first day reported } } --
 * one email a day, and "first reported" for parcels we wrote about before.
 *
 * Owner (admin key) POST:
 *   {}                    preview: numbers only, nothing is sent
 *   { action: "test" }    sends the email to the owner only, remembers nothing
 *   { action: "record" }  remembers today's list as reported (sent by hand)
 *   { action: "send" }    sends it now, also a second time on the same day
 */
'use strict';

const { requireAdmin } = require('./utils/admin-auth');
const L = require('./utils/xb-late');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const EMAIL = /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/;
const address = (v) => { const s = String(v || '').trim(); return EMAIL.test(s) ? s : ''; };
/** "first.last@…" -> "First" */
const firstName = (email) => { const s = String(email).split('@')[0].split(/[._\-\d]/)[0]; return s.length > 1 ? s[0].toUpperCase() + s.slice(1).toLowerCase() : ''; };

function liveDeps() {
  const { createClient } = require('@supabase/supabase-js');
  return {
    db: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY),
    track: (awb) => require('./utils/xpressbees').track(awb),
    store: require('@netlify/blobs').getStore('xb-late'),
    sendEmail: require('./utils/email').sendEmail,
    now: Date.now(),
  };
}

async function run(deps, { action, to, owner }) {
  const { now, store } = deps;
  const today = L.istDay(now);
  const state = (await store.get('state', { type: 'json' }).catch(() => null)) || {};
  if (action === 'cron' && new Date(`${today}T00:00:00Z`).getUTCDay() === 0) return { skipped: 'Sunday' };
  if (action === 'cron' && state.day === today) return { skipped: 'already sent today' };
  const got = await L.collect(deps, now);
  const rows = L.withFirst(got.rows, state.seen || {});
  const numbers = { checked: got.checked, failed: got.failed, not_checked: got.skipped, listed: rows.length, by_problem: Object.fromEntries(L.GROUPS.map((g) => [g.key, rows.filter((r) => r.group === g.key).length])), reported_before: rows.filter((r) => r.first).length };
  // XpressBees down: a half-empty list would read as "all fine".
  if (got.failed > Math.max(20, got.checked / 4)) return { ...numbers, skipped: 'too many tracking lookups failed' };
  if (action === 'preview') return { ...numbers, preview: true, on: !!to };
  const save = () => store.setJSON('state', { day: today, seen: L.remember(rows, today) });
  if (action === 'record') { await save(); return { ...numbers, recorded: true }; }
  if (!rows.length) return { ...numbers, skipped: 'nothing late' };

  const mail = {
    subject: L.subject(rows, now),
    html: L.emailHtml({ rows, now, name: firstName(to) }),
    replyTo: owner || undefined,
    attachments: [{ filename: `xpressbees-late-${today}.xlsx`, content: L.sheet(rows), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
  };
  if (action === 'test') {
    const r = await deps.sendEmail({ ...mail, to: owner, subject: `TEST, sent only to you: ${mail.subject}` });
    return { ...numbers, test: true, ok: !!r?.ok };
  }
  const r = await deps.sendEmail({ ...mail, to });
  if (!r?.ok) return { ...numbers, ok: false, error: 'the email was not accepted by any mail provider' };
  await save();
  const copy = owner && owner !== to ? await deps.sendEmail({ ...mail, to: owner, subject: `Copy: ${mail.subject}` }) : null;
  return { ...numbers, sent: true, ok: true, copy: !!copy?.ok };
}

async function handle(event = {}, injected) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  const to = address(process.env.XB_LATE_REPORT_TO);
  const owner = address(process.env.XB_LATE_REPORT_OWNER);
  let action = 'cron';
  if (!fromCron) {
    let body = {};
    try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
    action = body.action === undefined ? 'preview' : body.action;
    if (!['preview', 'test', 'record', 'send'].includes(action)) return json(400, { error: 'Unknown action' });
  }
  if (!to && (action === 'cron' || action === 'send')) return json(200, { skipped: 'XB_LATE_REPORT_TO is not set' });
  if (!owner && action === 'test') return json(400, { error: 'XB_LATE_REPORT_OWNER is not set' });
  try {
    const out = await run(injected || liveDeps(), { action, to, owner });
    console.log(`[xb-late] ${action} ${JSON.stringify(out)}`);
    return json(out.ok === false ? 502 : 200, out);
  } catch (e) {
    console.error('[xb-late]', e);
    return json(500, { error: e.message });
  }
}

// The Worker calls handler(event, context): never take that context for test deps.
exports.handler = (event) => handle(event);
exports._test = { handle, run, firstName, address };

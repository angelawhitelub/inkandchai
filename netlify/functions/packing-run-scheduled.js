/**
 * Scheduled: packing-run-scheduled -- 21:37 IST, and 21:52 IST in case the list has
 * not gone out by then (jobs.toml).
 *
 * Starts the nightly packing list, the workflow daily.yml in a private GitHub
 * repository. GitHub's own schedule began it 2 to 22 hours late on every evening
 * from 19 Nov to 31 Dec 2026, so that schedule is now only the backup.
 *
 * Starting it twice is safe: runs wait for each other, and mode "send" sends once
 * per evening. The workflow notes that in a cache entry, sent-<day>, which this job
 * reads too.
 *
 * Off until the secret PACKING_RUN_GITHUB_TOKEN is set (scripts/set-packing-token.sh).
 * If GitHub still refuses at 21:52, the owner gets an email.
 *
 * Over HTTP (owner) it only reports. It never starts anything there.
 */
'use strict';

const { requireAdmin } = require('./utils/admin-auth');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const ACTIONS = 'https://api.github.com/repos/angelawhitelub/inkandchai-daily-packing/actions';
const WORKFLOW = '/workflows/daily.yml';
const HOUR = 3600e3;
const LAST_TRY = 21 * 60 + 50;   // IST minutes: from here on there is no later try tonight

// The evening a moment belongs to: noon to noon IST, the same rule as the workflow.
const evening = (ms) => new Date(ms + 5.5 * HOUR - 12 * HOUR).toISOString().slice(0, 10);
const istMinutes = (ms) => Math.floor((ms + 5.5 * HOUR) / 60e3) % 1440;

async function github(path, body) {
  const res = await fetch(ACTIONS + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${process.env.PACKING_RUN_GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'packing-run',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20e3),
  });
  const data = await res.json().catch(() => ({}));   // a start can be answered with an empty body
  if (!res.ok) throw Object.assign(new Error(`GitHub ${res.status}: ${data.message || 'no reason given'}`), { status: res.status });
  return data;
}

const alreadySent = async (gh, day) => (await gh(`/caches?key=sent-${day}&ref=refs/heads/main`)).total_count > 0;

async function start(gh, pause) {
  for (const wait of [10e3, 30e3, 0]) {
    try {
      await gh(`${WORKFLOW}/dispatches`, { ref: 'main', inputs: { mode: 'send' } });
      return;
    } catch (e) {
      const passing = !e.status || e.status === 429 || e.status >= 500;
      if (!passing || !wait) throw e;
      await pause(wait);
    }
  }
}

function emailOwner(e) {
  const to = process.env.STORE_OWNER_EMAIL || process.env.ADMIN_EMAIL;
  if (!to) return null;
  const why = [401, 403, 404].includes(e.status)
    ? 'The GitHub token has expired or was changed. To make and save a new one, run scripts/set-packing-token.sh in the website folder; it shows each step.'
    : 'If this happens once, GitHub was probably down for a while and there is nothing to do. If it happens again tomorrow, the job needs a look.';
  return require('./utils/email').sendEmail({
    to,
    subject: '⚠ Tonight\'s packing list was not started at 9:37 PM',
    html: `<p>The website could not start tonight's packing list (${String(e.message).replace(/[<>&]/g, ' ')}).</p><p>${why}</p><p>GitHub's own schedule still sends the list, but hours late. To send it now: GitHub → inkandchai-daily-packing → Actions → Daily packing run → Run workflow → send.</p>`,
  });
}

async function run({ gh = github, now = Date.now(), pause = (ms) => new Promise((r) => { setTimeout(r, ms); }), tellOwner = emailOwner } = {}) {
  const day = evening(now);
  // If GitHub does not say, start it anyway: the workflow looks for itself.
  if (await alreadySent(gh, day).catch(() => false)) return { ok: true, day, sent: true };
  try {
    await start(gh, pause);
    return { ok: true, day, started: true };
  } catch (e) {
    const last = istMinutes(now) >= LAST_TRY;
    if (last) await tellOwner(e);
    return { ok: false, day, error: e.message, told_owner: last };
  }
}

/** For the owner: does GitHub accept the token, has tonight's list gone out, the last runs. */
async function look({ gh = github, now = Date.now() } = {}) {
  const day = evening(now);
  const { workflow_runs: runs } = await gh(`${WORKFLOW}/runs?per_page=6`);
  return { ok: true, on: true, day, sent: await alreadySent(gh, day), runs: runs.map((r) => ({ created_at: r.created_at, by: r.event, status: r.status, result: r.conclusion })) };
}

exports.handler = async (event = {}) => {
  const fromCron = !event.rawUrl;   // only a request from outside has one
  if (!fromCron) {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
    const block = requireAdmin(event, CORS);
    if (block) return block;
  }
  if (!process.env.PACKING_RUN_GITHUB_TOKEN) return json(200, { ok: true, on: false, note: 'PACKING_RUN_GITHUB_TOKEN is not set' });
  try {
    const out = fromCron ? await run() : await look();
    if (fromCron) console.log('[packing-run]', JSON.stringify(out));
    return json(out.ok ? 200 : 502, out);
  } catch (e) {
    console.error('[packing-run]', e.message);
    return json(502, { ok: false, error: e.message });
  }
};

exports._test = { run, look, github, evening };

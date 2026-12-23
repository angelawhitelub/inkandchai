/**
 * Scheduled: support-mail-forward-scheduled   (every 5 minutes)
 *
 * Reads new mail in the support@ mailbox (the Gmail access connected in Admin
 * Access) and passes each customer email, with its photos, to the care team.
 * Rules and the email itself: utils/support-mail-forward.
 *
 * Off until the secret SUPPORT_MAIL_FORWARD_TO holds an address. It never
 * writes to a customer and never changes anything in the mailbox except the
 * copy in Sent. Over HTTP (owner) it is always a preview: ?hours=48.
 */
'use strict';

const { requireAdmin } = require('./utils/admin-auth');
const G = require('./utils/gmail');
const F = require('./utils/support-mail-forward');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const HOUR = 3600e3;
const FIRST_LOOK = 24 * HOUR;    // when it is first switched on
const OVERLAP = HOUR;            // look back this far again; seen messages are skipped
const MAX_SEND = 25;             // a run
const MAX_TRIES = 8;             // then the owner is told and it is left
const SEEN_TTL = 14 * 24 * 3600;
const UPLOAD = 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media';

async function connect() {
  const i = await G.getIntegration();
  if (!i || !i.enabled || !i.refresh_token_encrypted) throw new Error('Gmail is not connected for support@ (Admin > More > Admin Access)');
  return { token: await G.accessToken(G.decrypt(i.refresh_token_encrypted)), support: String(i.email || 'support@inkandchai.in').toLowerCase() };
}

async function sendRaw(token, bytes) {
  const res = await fetch(UPLOAD, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'message/rfc822' }, body: bytes });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.id) throw new Error(`Gmail send ${res.status}: ${(d.error && d.error.message) || 'refused'}`);
  return d.id;
}

const realDeps = () => ({
  connect, sendRaw, gmail: G.gmailFetch, now: () => Date.now(), env: process.env,
  hasOrder: async (email) => {
    const { data, error } = await G.supabase().from('orders').select('id').ilike('customer_email', email.replace(/[\\%_]/g, '\\$&')).limit(1);
    if (error) throw error;
    return !!(data && data.length);
  },
  store: require('@netlify/blobs').getStore('support-mail-forward'),
  tellOwner: (subject, html) => {
    const to = process.env.STORE_OWNER_EMAIL || process.env.ADMIN_EMAIL;
    return to ? require('./utils/email').sendEmail({ to, subject, html }) : null;
  },
});

async function listSince(deps, token, sinceMs) {
  const ids = [];
  let pageToken;
  for (let page = 0; page < 5; page += 1) {
    const q = new URLSearchParams({ q: `-in:sent -in:drafts after:${Math.floor(sinceMs / 1000)}`, maxResults: '100' });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await deps.gmail(`/messages?${q}`, token);
    ids.push(...(r.messages || []).map((m) => m.id));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return ids.reverse();   // oldest first
}

const metaPath = (id) => `/messages/${id}?format=metadata&${F.HEADERS.map((h) => `metadataHeaders=${h}`).join('&')}`;

async function run(deps, { dryRun = false, hours } = {}) {
  const to = F.forwardTo(deps.env);
  if (!to.length && !dryRun) return { ok: true, off: true };
  const now = deps.now();
  const state = (await deps.store.get('state', { type: 'json' })) || {};
  const { token, support } = await deps.connect();
  const since = dryRun ? now - Math.min(Math.max(Number(hours) || 48, 1), 720) * HOUR : (state.checked ? state.checked - OVERLAP
    // Never worked yet: from a day ago, or a day before it first failed to connect.
    : Math.min(now, state.down_since || now) - FIRST_LOOK);
  const ids = await listSince(deps, token, since);
  const out = { ok: true, on: to.length > 0, support, looked_at: ids.length, forwarded: 0, left: 0, failed: 0, preview: [] };

  // The owner's own emails to the shop are not customer mail either.
  const team = [...to, deps.env.STORE_OWNER_EMAIL, deps.env.ADMIN_EMAIL].map((e) => String(e || '').trim().toLowerCase()).filter(Boolean);
  const judge = async (h) => {
    const v = F.isCustomerMail(h, { support, team });
    return v.ask && await deps.hasOrder(F.addressOf(h.from)) ? { ok: true, why: 'business address with an order' } : v;
  };
  const look = async (id) => {
    if (!dryRun && await deps.store.get(`m/${id}`)) return null;
    const m = await deps.gmail(metaPath(id), token);
    const h = F.headerMap(m.payload && m.payload.headers);
    return { id, h, size: Number(m.sizeEstimate) || 0, at: Number(m.internalDate) || now, verdict: await judge(h) };
  };

  const tries = state.tries || {};
  let oldestOpen = 0;
  let lastError = '';
  const seen = (id, what) => deps.store.setJSON(`m/${id}`, what, { ttl: SEEN_TTL });
  for (let i = 0; i < ids.length; i += 8) {
    const batch = await Promise.all(ids.slice(i, i + 8).map((id) => look(id).catch((e) => (e.status === 404 ? null : { id, at: since, error: e }))));
    for (const m of batch) {
      if (!m) continue;
      if (dryRun) {
        out.preview.push(m.error ? { error: m.error.message } : { ok: m.verdict.ok, why: m.verdict.why, from: F.addressOf(m.h.from).replace(/^(.{2})[^@]*/, '$1…'), at: new Date(m.at).toISOString(), kb: Math.round(m.size / 1024) });
        continue;
      }
      if (!m.error && !m.verdict.ok) { await seen(m.id, 'skip'); continue; }
      if (out.forwarded >= MAX_SEND) { out.left += 1; oldestOpen = Math.min(oldestOpen || m.at, m.at); continue; }
      try {
        if (m.error) throw m.error;
        const big = m.size > F.MAX_BYTES;
        const full = big ? null : await deps.gmail(`/messages/${m.id}?format=raw`, token);
        await deps.sendRaw(token, F.buildForward({
          raw: full && Buffer.from(full.raw, 'base64url'), headers: m.h, to, support,
          note: big ? 'This email has files too large to pass on. Ask the owner to open it in the support mailbox.' : '',
        }));
        await seen(m.id, 'sent');
        delete tries[m.id];
        out.forwarded += 1;
      } catch (e) {
        out.failed += 1;
        lastError = e.message;
        tries[m.id] = (tries[m.id] || 0) + 1;
        console.error(`[support-mail-forward] ${m.id} try ${tries[m.id]}: ${e.message}`);
        if (tries[m.id] < MAX_TRIES) { oldestOpen = Math.min(oldestOpen || m.at, m.at); continue; }
        delete tries[m.id];
        await seen(m.id, 'gave up');
        await deps.tellOwner('⚠ A customer email could not be passed to your team', '<p>One email in the support mailbox could not be forwarded after several tries. Please check the support inbox yourself.</p>');
      }
    }
  }
  // Nothing at all went through: that is Gmail refusing us, not a bad email.
  // Count no tries, keep the place, and let the handler tell the owner once.
  if (out.failed > 1 && !out.forwarded) throw new Error(`Gmail refuses to send: ${lastError}`);
  if (!dryRun) await deps.store.setJSON('state', { ...state, checked: oldestOpen ? Math.min(now, oldestOpen) : now, tries, down_since: null, told: null });
  return out;
}

/** The mailbox could not be read at all: tell the owner once a day, not every 5 minutes. */
async function reportDown(deps, err) {
  const state = (await deps.store.get('state', { type: 'json' })) || {};
  const now = deps.now();
  const down = state.down_since || now;
  const tell = now - down >= HOUR && (!state.told || now - state.told >= 24 * HOUR);
  await deps.store.setJSON('state', { ...state, down_since: down, told: tell ? now : state.told || null });
  if (tell) await deps.tellOwner('⚠ Customer emails are not being passed to your team', `<p>The site cannot read the support mailbox: ${String(err.message).replace(/[<>&]/g, ' ')}</p><p>Open Admin &gt; More &gt; Admin Access and connect Gmail again. Emails that arrive meanwhile are passed on once it works.</p>`);
}

exports.handler = async (event = {}) => {
  const fromCron = !event.rawUrl;
  if (!fromCron) {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
    const blocked = requireAdmin(event, CORS);
    if (blocked) return blocked;
  }
  const deps = realDeps();
  try {
    const out = await run(deps, { dryRun: !fromCron, hours: (event.queryStringParameters || {}).hours });
    if (fromCron && !out.off) console.log(`[support-mail-forward] looked=${out.looked_at} forwarded=${out.forwarded} failed=${out.failed} left=${out.left}`);
    return json(200, out);
  } catch (e) {
    console.error('[support-mail-forward]', e.message);
    if (fromCron && F.forwardTo().length) await reportDown(deps, e).catch((x) => console.error('[support-mail-forward] report', x.message));
    return json(500, { ok: false, error: e.message });
  }
};

exports._run = run;
exports._reportDown = reportDown;

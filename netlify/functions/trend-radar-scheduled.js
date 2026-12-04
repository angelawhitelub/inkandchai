/**
 * Scheduled + admin function: trend-radar-scheduled
 *
 * Daily at 08:15 IST (jobs.toml, its own cron slot). Owner, 5 Dec 2026: find
 * books that are about to sell because of the news (Warren Buffett's death ->
 * his books), and books in our own catalogue that are about to break out.
 *
 *   1. utils/trend-radar: Wikipedia spikes from India + worldwide, the news
 *      headline behind each, and one AI call naming the books they can sell.
 *   2. Each book against our catalogue:
 *        we sell it        -> "push now" list
 *        we do not         -> Amazon.in edition, drafted into the 📈 Bestsellers
 *                             review queue (source trend_spike). Never published.
 *   3. utils/breakout-model: our own last 40 days of orders scored by the model
 *      trained on our order history; books in the news are lifted.
 *   4. The result is kept in KV (catalog:trend-radar) for admin, and the owner
 *      gets one email when there is news worth acting on.
 *
 * Admin: GET  -> the last result.
 *        POST { dry_run? } -> run now (dry run: no drafts, no email, not saved).
 * The cron path is the event without rawUrl.
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const agent = require('./utils/bestseller-agent');
const scout = require('./utils/title-scout');
const radar = require('./utils/trend-radar');
const BM = require('./utils/breakout-model');
const MODEL = require('./utils/breakout-model.json');
const { loadCatalogue, startRun, finishRun } = require('./bestseller-agent-scheduled');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const DOC_KEY = 'trend-radar';
const STATE_KEY = 'trend-radar-state';      // books already searched, so a story is not re-searched every day
const RETRY_DAYS = 10;
const IST = 5.5 * 3600e3;

/** Last `days` of orders as model rows (book lines only). */
async function recentOrders(supabase, { days = 40, now = Date.now() } = {}) {
  const since = new Date(now - days * 86400e3).toISOString();
  const { isReplacementOrder } = require('./utils/missing-books');
  const rows = [];
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await supabase.from('orders')
      .select('created_at,status,source,cart_items,razorpay_order_id')
      .gte('created_at', since)
      .order('created_at', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`orders: ${error.message}`);
    for (const o of data || []) {
      rows.push({
        at: o.created_at,
        status: o.status,
        replacement: isReplacementOrder(o),
        items: (Array.isArray(o.cart_items) ? o.cart_items : []).map((i) => ({ slug: i && (i.slug || i.handle), author: i && i.author, qty: i && (i.quantity || i.qty) })),
      });
    }
    if (!data || data.length < 1000) break;
  }
  return rows;
}

/** A book the AI named, against our catalogue: { state: 'listed'|'switched_off'|null, slug?, title? }. */
function inCatalogue(index, book) {
  const hit = agent.matchCatalogue(index, { title: book.title, author: book.author });
  if (hit.kind === 'exact' && hit.match) return { state: 'listed', slug: hit.match.slug, title: hit.match.title };
  const loose = scout.listedAs(index, book);
  if (!loose) return { state: null };
  const e = index.list.find((x) => x.title === loose.title);
  return { state: loose.state, slug: e ? e.slug : null, title: loose.title };
}

async function run({ supabase, store, dryRun, fromCron, fetchImpl = fetch, now = Date.now(), sendEmail, limits = radar.LIMITS }) {
  const errors = [];
  // 1. Spikes, headlines, books.
  const found = await radar.findSpikes({ fetchImpl, now, limits });
  await radar.pool(found.spikes.slice(0, 20), 3, async (s) => { s.headline = await radar.headline(s.name, { fetchImpl, now }); });
  let topics = [];
  try {
    topics = await radar.booksForSpikes(found.spikes, {
      apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_TREND_MODEL || 'gpt-4.1-mini', fetchImpl,
    });
  } catch (e) { errors.push(`AI: ${e.message}`); }

  // 2. Each book against the catalogue; unknown ones to Amazon.in for an edition.
  const catalogue = await loadCatalogue(supabase);
  const index = agent.buildCatalogueIndex(catalogue);
  const state = (await store.get(STATE_KEY, { type: 'json' }).catch(() => null)) || { books: {} };
  state.books = state.books || {};
  const fresh = (at) => at && now - Date.parse(at) < RETRY_DAYS * 86400e3;
  const push = []; const switchedOff = []; const seeds = []; const notFound = [];
  let searched = 0;
  for (const t of topics) {
    for (const b of t.books) {
      const have = inCatalogue(index, b);
      const line = { topic: t.name, why: t.why, ratio: Math.max(t.ratio, t.peak_ratio), book: b.title, author: b.author, angle: b.angle };
      if (have.state === 'listed') { push.push({ ...line, slug: have.slug, listing: have.title }); continue; }
      if (have.state === 'switched_off') { switchedOff.push({ ...line, slug: have.slug, listing: have.title }); continue; }
      const key = scout.keyOf ? scout.keyOf(b.title, b.author) : `${b.title}|${b.author}`.toLowerCase();
      if (fresh(state.books[key])) continue;
      if (searched >= limits.books) continue;
      searched += 1;
      state.books[key] = new Date(now).toISOString();
      try {
        const hit = scout.pickSearchHit(await scout.searchAmazon([b.title, b.author].filter(Boolean).join(' '), { fetchImpl }), b);
        if (!hit) { notFound.push(line); continue; }
        seeds.push({
          asin: hit.asin, title: hit.title, author: hit.author, bestRank: null, lists: [], seed: true,
          list: { id: 'trend', name: `In the news: ${t.name}`.slice(0, 80), category: 'Books' },
          source: 'trend_spike',
          demand: radar.trendDemand(t, b, found.day),
        });
      } catch (e) {
        errors.push(`Amazon "${b.title}": ${e.message}`);
        delete state.books[key];
        if (/blocked/.test(e.message)) break;
      }
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  for (const [k, at] of Object.entries(state.books)) if (!fresh(at)) delete state.books[k];

  let drafted = { drafted: 0, drafts: [] };
  if (seeds.length) {
    drafted = await agent.runAgent({
      supabase, catalogue, fetchImpl,
      openaiKey: dryRun ? null : process.env.OPENAI_API_KEY,
      openaiModel: process.env.OPENAI_BESTSELLER_MODEL || 'gpt-4.1-mini',
    }, { limit: seeds.length, dryRun, kind: 'new-releases', seeds, noLists: true, refreshKnown: false });
    errors.push(...(drafted.errors || []));
  }

  // 3. Breakout model over our own recent orders, news lifting what it touches.
  const trend = new Map();
  for (const p of push) if (p.slug) trend.set(String(p.slug).toLowerCase(), Math.min(1, p.ratio / 50));
  for (const t of topics) trend.set(`author:${BM.normAuthor(t.name)}`, radar.pushFor(t));
  let breakouts = [];
  try {
    const S = BM.buildSeries(await recentOrders(supabase, { now }));
    const today = BM.istDay(now);
    const titles = new Map(catalogue.map((c) => [String(c.slug || '').toLowerCase(), c]));
    breakouts = BM.scoreAll(MODEL, S, today, { trend, limit: 40 })
      .filter((b) => titles.has(b.slug) && !(titles.get(b.slug).inactive))
      .slice(0, 25)
      .map((b) => ({ ...b, p: +b.p.toFixed(3), rank: +b.rank.toFixed(3), title: titles.get(b.slug).title }));
  } catch (e) { errors.push(`breakout model: ${e.message}`); }

  const doc = {
    at: new Date(now).toISOString(),
    day: found.day,
    looked_at: found.looked_at,
    spikes: found.spikes.map((s) => ({ name: s.name, ratio: Math.max(s.ratio, s.peak_ratio), views: s.views, india_views: s.india_views, where: s.where, headline: s.headline ? s.headline.title : null, strength: s.strength })),
    topics: topics.map((t) => ({ name: t.name, why: t.why, ratio: Math.max(t.ratio, t.peak_ratio), books: t.books })),
    push, switched_off: switchedOff, not_found: notFound,
    drafted: (drafted.drafts || []).map((d) => ({ title: d.title, author: d.author, list: d.list, price: d.price, mrp: d.mrp })),
    drafted_count: drafted.drafted || 0,
    breakouts,
    model: { trained_at: MODEL.trained_at, history: MODEL.history, definition: MODEL.definition, test: MODEL.test },
    errors,
  };
  if (!dryRun) {
    await store.setJSON(STATE_KEY, state).catch((e) => errors.push(`state: ${e.message}`));
    await store.setJSON(DOC_KEY, doc).catch((e) => errors.push(`save: ${e.message}`));
    if (fromCron) doc.email = await sendDigest({ doc, now, sendEmail, store });
  }
  return doc;
}

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function digestHtml(doc) {
  const li = (s) => `<li style="margin:0 0 6px;">${s}</li>`;
  const topicLines = doc.topics.map((t) => li(`<strong>${esc(t.name)}</strong> — ${esc(t.why)} <span style="color:#8a7a62">(${t.ratio}× usual Wikipedia readers)</span>`)).join('');
  const pushLines = doc.push.map((p) => li(`<a href="https://inkandchai.in/product/${encodeURIComponent(p.slug || '')}/">${esc(p.listing || p.book)}</a> — ${esc(p.topic)}. Check stock, think about an ad or the homepage.`)).join('');
  const offLines = doc.switched_off.map((p) => li(`${esc(p.listing)} — ${esc(p.topic)}. <strong>Our listing is switched off.</strong>`)).join('');
  const draftLines = doc.drafted.map((d) => li(`${esc(d.title)}${d.author ? ` — ${esc(d.author)}` : ''}`)).join('');
  const brk = doc.breakouts.slice(0, 10).map((b) => li(`<a href="https://inkandchai.in/product/${encodeURIComponent(b.slug)}/">${esc(b.title)}</a> — ${b.u7} copies this week${b.why.length ? `; ${esc(b.why.join(', '))}` : ''}`)).join('');
  return `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.5;color:#222;max-width:640px;">
<p>What India is suddenly reading about (Wikipedia, ${esc(doc.day)}), and the books it can sell.</p>
${topicLines ? `<h3 style="margin:16px 0 6px;">🔥 In the news</h3><ul style="padding-left:18px;">${topicLines}</ul>` : ''}
${pushLines ? `<h3 style="margin:16px 0 6px;">📣 We sell these — push them now</h3><ul style="padding-left:18px;">${pushLines}</ul>` : ''}
${offLines ? `<h3 style="margin:16px 0 6px;">⚠️ Asked for by the news, but switched off</h3><ul style="padding-left:18px;">${offLines}</ul>` : ''}
${draftLines ? `<h3 style="margin:16px 0 6px;">📝 Drafted for you to review</h3><ul style="padding-left:18px;">${draftLines}</ul><p><a href="https://inkandchai.in/admin/#bestsellers">Review in admin → 📈 Bestsellers</a></p>` : ''}
${brk ? `<h3 style="margin:16px 0 6px;">📈 Our books most likely to take off in the next 2 weeks</h3><ul style="padding-left:18px;">${brk}</ul>` : ''}
<p style="color:#8a7a62;font-size:12px;">Nothing is published or advertised without you.</p></div>`;
}

async function sendDigest({ doc, now, sendEmail, store }) {
  const to = process.env.TREND_RADAR_EMAIL || process.env.TITLE_SCOUT_EMAIL || process.env.STORE_OWNER_EMAIL;
  if (!to) return 'no recipient';
  if (!doc.push.length && !doc.drafted.length && !doc.switched_off.length) return 'nothing to act on';
  const day = new Date(now + IST).toISOString().slice(0, 10);
  const last = await store.get('trend-radar-digest', { type: 'json' }).catch(() => null);
  if (last && last.day === day) return 'already sent today';
  await store.setJSON('trend-radar-digest', { day }).catch(() => {});
  const lead = doc.topics[0] ? doc.topics[0].name : 'the news';
  const send = sendEmail || require('./utils/email').sendEmail;
  const r = await send({
    to,
    subject: `🔥 Trend radar: ${lead}${doc.topics.length > 1 ? ` + ${doc.topics.length - 1} more` : ''} · ${doc.push.length} to push · ${doc.drafted.length} drafted`,
    html: digestHtml(doc),
  }).catch((e) => ({ ok: false, error: e.message }));
  return r && r.ok === false ? `failed: ${r.error || 'email refused'}` : 'sent';
}

exports.handler = async (event = {}) => {
  const fromCron = !event.rawUrl;
  const { getStore } = require('@netlify/blobs');
  const store = getStore('catalog');
  if (!fromCron) {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
    const blocked = requireAdmin(event, CORS);
    if (blocked) return blocked;
    if (event.httpMethod === 'GET') {
      const doc = await store.get(DOC_KEY, { type: 'json' }).catch(() => null);
      return json(200, doc || { empty: true, model: { trained_at: MODEL.trained_at, history: MODEL.history, definition: MODEL.definition, test: MODEL.test } });
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'GET or POST' });
  }
  let body = {};
  if (!fromCron) { try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); } }
  const dryRun = !fromCron && !!body.dry_run;
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const trigger = fromCron ? 'trend-cron' : 'trend-admin';
  const runId = dryRun ? null : await startRun(supabase, trigger).catch(() => null);
  try {
    const out = await run({ supabase, store, dryRun, fromCron });
    if (!dryRun) await finishRun(supabase, runId, trigger, { drafted: out.drafted_count, topics: out.topics.length, push: out.push.length, errors: out.errors }).catch(() => {});
    console.log(`[trend-radar] ${trigger} day=${out.day} spikes=${out.spikes.length} topics=${out.topics.length} push=${out.push.length} drafted=${out.drafted_count} breakouts=${out.breakouts.length} email=${out.email || '-'}`);
    return json(200, { ok: true, dry_run: dryRun, ...out });
  } catch (e) {
    console.error('[trend-radar]', e);
    if (!dryRun) await finishRun(supabase, runId, trigger, { error: e.message, errors: [e.message] }).catch(() => {});
    return json(500, { error: e.message });
  }
};

exports._test = { run, inCatalogue, digestHtml, recentOrders };

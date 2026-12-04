'use strict';
/**
 * Trend radar (owner, 5 Dec 2026): "due to certain political, social issues a
 * book suddenly rises to bestsellers, for example Warren Buffett's death
 * triggered sales of books related to him. Build a program that finds such
 * books."
 *
 * 1. SPIKES. What India is suddenly reading about: Wikipedia's most-read
 *    articles from India (en + hi) and worldwide (en), for the latest day
 *    Wikimedia has published (it trails by about a day). Each is compared with
 *    its own usual level (median of the 4 weeks before); a person or topic
 *    read many times more than usual is a spike. Warren Buffett: ~5,000 a day,
 *    1.9 million on 2 Dec 2026 (380x).
 * 2. WHY. The newest Google News (India) headline for each spike.
 * 3. BOOKS. One AI call picks the spikes that can sell books (a death, an
 *    award, a scandal, a film or series based on a book, a spiritual leader in
 *    the news; not a cricket score) and names real books Indian readers would
 *    buy: by the person, about them, the book behind the film.
 * 4. MATCH. Each book is checked against our catalogue:
 *      we sell it            -> "push now" (stock, ads, homepage)
 *      listing switched off  -> told to the owner
 *      we do not sell it     -> found on Amazon.in and drafted into the
 *                               📈 Bestsellers review queue (source trend_spike)
 *    Nothing is published or advertised without the owner.
 *
 * Wikimedia and Google News are free and keyless; we send a descriptive
 * User-Agent and stay well under their limits.
 */

const UA = 'InkChaiTrendRadar/1.0 (inkandchai.in book trends)';
const WM = 'https://wikimedia.org/api/rest_v1/metrics/pageviews';

const LIMITS = {
  india: 150,          // top India articles looked at
  history: 40,         // history (per-article) lookups per run, biggest first
  global: 60,          // top worldwide English articles looked at
  spikes: 30,          // spikes sent on for headlines + AI
  books: 12,           // Amazon searches per run for books we do not sell
};
const MIN_RATIO = 4;                 // read at least 4x its usual level
const MIN_VIEWS = { india: 2500, global: 40000 };

// Never a book signal: site furniture and lists.
const SKIP = /^(Main_Page|Special:|File:|Wikipedia:|Portal:|Help:|Category:|Template:|Talk:|User:|List_of_|Lists_of_|Deaths_in_|\d{4}_in_|.*_\(disambiguation\))/;
const SKIP_EXACT = new Set(['.xxx', 'XXX', 'Sex', 'YouTube', 'ChatGPT', 'Google', 'Instagram', 'Facebook', 'WhatsApp', 'India', 'Cleopatra']);

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
const slashDay = (d) => `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`;
const nice = (article) => decodeURIComponent(String(article)).replace(/_/g, ' ');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** GET JSON; 404 = null. Wikimedia answers 429 when asked too fast: wait and retry twice. */
async function getJson(url, fetchImpl, { waits = [1500, 5000] } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (res.status === 404) return null;
    if (res.status === 429 && attempt < waits.length) { await sleep(waits[attempt]); continue; }
    if (!res.ok) throw new Error(`${new URL(url).hostname} HTTP ${res.status}`);
    return res.json();
  }
}

/** The newest day Wikimedia has published for India, trying yesterday then back 3 days. */
async function latestDay({ fetchImpl = fetch, now = Date.now() } = {}) {
  for (let back = 1; back <= 4; back++) {
    const d = new Date(now - back * 86400e3);
    const doc = await getJson(`${WM}/top-per-country/IN/all-access/${slashDay(d)}`, fetchImpl).catch(() => null);
    if (doc && doc.items && doc.items[0]) return { day: d, india: doc.items[0].articles || [] };
  }
  return null;
}

/** Candidate articles for one day: India's top (en/hi) and the worldwide English top. */
async function topArticles({ day, india, fetchImpl = fetch, limits = LIMITS }) {
  const seen = new Map();
  const add = (project, article, views, where) => {
    if (!article || SKIP.test(article) || SKIP_EXACT.has(article)) return;
    if (project !== 'en.wikipedia' && project !== 'hi.wikipedia') return;
    const key = `${project}|${article}`;
    const cur = seen.get(key);
    if (cur) { cur.where.add(where); cur[where] = views; return; }
    seen.set(key, { project, article, where: new Set([where]), [where]: views });
  };
  (india || []).slice(0, limits.india + 20).forEach((a) => add(a.project, a.article, a.views_ceil || a.views, 'india'));
  const g = await getJson(`${WM}/top/en.wikipedia/all-access/${slashDay(day)}`, fetchImpl).catch(() => null);
  ((g && g.items && g.items[0] && g.items[0].articles) || []).slice(0, limits.global + 20)
    .forEach((a) => add('en.wikipedia', a.article, a.views, 'global'));
  // Only articles big enough to count are worth a history request.
  const big = [...seen.values()].filter((c) => (c.india || 0) >= MIN_VIEWS.india || (c.global || 0) >= MIN_VIEWS.global);
  // Steady favourites are not news: an article already that popular 7 and 14
  // days ago is dropped here, so only the new ones cost a history request.
  const earlier = new Map();
  for (const back of [7, 14]) {
    const d = new Date(day.getTime() - back * 86400e3);
    const [ind, glo] = await Promise.all([
      getJson(`${WM}/top-per-country/IN/all-access/${slashDay(d)}`, fetchImpl).catch(() => null),
      getJson(`${WM}/top/en.wikipedia/all-access/${slashDay(d)}`, fetchImpl).catch(() => null),
    ]);
    const take = (list, where) => (list || []).forEach((a) => {
      const k = `${a.project || 'en.wikipedia'}|${a.article}|${where}`;
      earlier.set(k, Math.max(earlier.get(k) || 0, a.views_ceil || a.views || 0));
    });
    take(ind && ind.items && ind.items[0] && ind.items[0].articles, 'india');
    take(glo && glo.items && glo.items[0] && glo.items[0].articles, 'global');
  }
  const size = (c) => Math.max((c.india || 0) * 8, c.global || 0);   // India views count 8x: it is our market
  return big.filter((c) => {
    const was = Math.max(earlier.get(`${c.project}|${c.article}|india`) || 0, earlier.get(`${c.project}|${c.article}|global`) || 0);
    const now = Math.max(c.india || 0, c.global || 0);
    return was < now * 0.4;
  }).sort((a, b) => size(b) - size(a)).slice(0, limits.history);
}

/** Usual level vs the day: median of days -31..-3 against the day itself. */
function spikeFrom(series, dayKey) {
  const items = (series || []).map((i) => ({ t: String(i.timestamp).slice(0, 8), v: Number(i.views) || 0 }));
  const today = items.find((i) => i.t === dayKey);
  if (!today) return null;
  const before = items.filter((i) => i.t < dayKey).slice(0, -2).map((i) => i.v).sort((a, b) => a - b);
  const median = before.length ? before[Math.floor(before.length / 2)] : 0;
  const last3 = items.filter((i) => i.t <= dayKey).slice(-3).map((i) => i.v);
  const peak = Math.max(...items.filter((i) => i.t <= dayKey).slice(-4).map((i) => i.v), today.v);
  return {
    views: today.v,
    usual: median,
    ratio: +(today.v / Math.max(50, median)).toFixed(1),
    peak_ratio: +(peak / Math.max(50, median)).toFixed(1),
    avg3: Math.round(last3.reduce((a, b) => a + b, 0) / Math.max(1, last3.length)),
    is_new: before.length < 10,      // article (or the interest) did not exist a month ago
  };
}

/** Run `fn` over `list` with at most `n` at a time. */
async function pool(list, n, fn) {
  const out = new Array(list.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length) { const k = i++; out[k] = await fn(list[k], k); }
  }));
  return out;
}

/** The spikes: articles read many times more than usual, strongest first. */
async function findSpikes({ fetchImpl = fetch, now = Date.now(), limits = LIMITS, gapMs = 250, waitsMs = [1500, 5000] } = {}) {
  const latest = await latestDay({ fetchImpl, now });
  if (!latest) throw new Error('Wikimedia has no recent India data');
  const { day } = latest;
  const cands = await topArticles({ day, india: latest.india, fetchImpl, limits });
  const end = ymd(day);
  const start = ymd(new Date(day.getTime() - 33 * 86400e3));
  let failed = 0;
  const scored = await pool(cands, 1, async (c) => {
    const url = `${WM}/per-article/${c.project}/all-access/user/${encodeURIComponent(c.article)}/daily/${start}/${end}`;
    const doc = await getJson(url, fetchImpl, { waits: waitsMs }).catch(() => { failed += 1; return null; });
    if (gapMs) await sleep(gapMs);
    const s = doc && spikeFrom(doc.items, end);
    return s ? { ...c, ...s } : null;
  });
  const spikes = scored.filter(Boolean).filter((s) => {
    const big = (s.india || 0) >= MIN_VIEWS.india || (s.global || 0) >= MIN_VIEWS.global;
    return big && (s.ratio >= MIN_RATIO || s.peak_ratio >= MIN_RATIO * 1.5 || s.is_new);
  }).map((s) => ({
    name: nice(s.article),
    article: s.article,
    project: s.project,
    where: [...s.where],
    india_views: s.india || 0,
    views: s.views,
    usual: s.usual,
    ratio: s.ratio,
    peak_ratio: s.peak_ratio,
    is_new: s.is_new,
    strength: +(Math.log10(Math.max(10, s.views)) * Math.log2(1 + Math.min(500, Math.max(s.ratio, s.peak_ratio)))).toFixed(2),
  })).sort((a, b) => b.strength - a.strength);
  return { day: day.toISOString().slice(0, 10), looked_at: cands.length, failed, spikes: spikes.slice(0, limits.spikes) };
}

/** The newest Google News (India) headline for a name, within the last 5 days. */
async function headline(name, { fetchImpl = fetch, now = Date.now() } = {}) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`"${name}"`)}&hl=en-IN&gl=IN&ceid=IN:en`;
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) return null;
    const xml = await res.text();
    const items = [...xml.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>[\s\S]*?<\/item>/g)]
      .map((m) => ({ title: decodeXml(m[1]), at: Date.parse(m[2]) }))
      .filter((i) => Number.isFinite(i.at) && now - i.at < 5 * 86400e3)
      .sort((a, b) => b.at - a.at);
    return items[0] ? { title: items[0].title.slice(0, 200), at: new Date(items[0].at).toISOString() } : null;
  } catch { return null; }
}
const decodeXml = (s) => String(s).replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();

const BOOKS_PROMPT = `You help an Indian online bookshop (Ink & Chai: English, Hindi and Urdu-in-Roman books) react to the news.
You get topics that Indians suddenly read about on Wikipedia, each with how many times more than usual and the newest news headline.
For each topic decide if the news can make people BUY BOOKS in India in the next two weeks, and name the books.

Book-worthy: a death or anniversary of a writer, investor, leader, scientist, artist or spiritual figure; an award (Nobel, Booker, Jnanpith); a scandal or political event with well-known books about it; a film or series based on a book or on a real person with a biography; a religious or spiritual leader or text in the news; a big historical event or anniversary.
Not book-worthy: cricket and sports matches, box-office numbers of films not based on books, TV reality shows, gadgets, crimes with no books, pornographic or adult topics.

Rules for books:
- Only REAL, published books that exist today. Never invent a title. If you are not sure a book exists, leave it out.
- Prefer books an Indian reader can buy in India (Indian editions, Hindi translations if popular).
- Books BY the person first (if they wrote any), then the best-known biography, then books about the event, then the novel the film is based on.
- At most 3 books per topic. An empty list is fine.

Answer JSON only: {"topics":[{"name":"<topic as given>","book_worthy":true|false,"why":"<max 15 words, the news in plain words>","books":[{"title":"...","author":"...","angle":"by|about|basis|related"}]}]}`;

/** One AI call over the spikes. Returns the topics that can sell books. */
async function booksForSpikes(spikes, { apiKey, model = 'gpt-4.1-mini', fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
  if (!spikes.length) return [];
  const lines = spikes.map((s, i) => `${i + 1}. ${s.name} — read ${s.ratio}x more than usual (${s.views.toLocaleString('en-IN')} views${s.india_views ? `, ${s.india_views.toLocaleString('en-IN')} from India` : ''})${s.headline ? `; headline: "${s.headline.title}"` : '; no headline found'}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetchImpl('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: BOOKS_PROMPT }, { role: 'user', content: lines.join('\n') }],
        response_format: { type: 'json_object' },
        temperature: 0.2,
        max_tokens: 2500,
      }),
      signal: controller.signal,
    });
    const ai = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${ai.error?.message || 'request failed'}`);
    const out = JSON.parse(ai.choices?.[0]?.message?.content || '{}');
    const byName = new Map(spikes.map((s) => [s.name.toLowerCase(), s]));
    return (Array.isArray(out.topics) ? out.topics : [])
      .filter((t) => t && t.book_worthy && byName.has(String(t.name || '').toLowerCase()))
      .map((t) => ({
        ...byName.get(String(t.name).toLowerCase()),
        why: String(t.why || '').slice(0, 140),
        books: (Array.isArray(t.books) ? t.books : []).slice(0, 3)
          .map((b) => ({ title: String(b.title || '').trim().slice(0, 160), author: String(b.author || '').trim().slice(0, 100), angle: String(b.angle || '') }))
          .filter((b) => b.title),
      }));
  } finally { clearTimeout(timer); }
}

/** 0..1: how hard the news is pushing (for scores and the breakout list). */
const pushFor = (topic) => Math.max(0.2, Math.min(1, topic.strength / 20));

/** The draft's `demand` blob for a trend book, and the line shown on its card. */
function trendDemand(topic, book, day) {
  return {
    trend: {
      topic: topic.name, why: topic.why, ratio: Math.max(topic.ratio, topic.peak_ratio), views: topic.views,
      india_views: topic.india_views, day, headline: topic.headline ? topic.headline.title : null, angle: book.angle, strength: topic.strength,
    },
  };
}

module.exports = {
  UA, LIMITS, MIN_RATIO, MIN_VIEWS, BOOKS_PROMPT,
  latestDay, topArticles, spikeFrom, findSpikes, headline, booksForSpikes, pushFor, trendDemand, pool,
};

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const R = require('./trend-radar');
const BM = require('./breakout-model');

const series = (base, last) => {
  const items = [];
  for (let d = 1; d <= 30; d++) items.push({ timestamp: `202611${String(d).padStart(2, '0')}00`, views: base });
  items.push({ timestamp: '2026120100', views: last[0] }, { timestamp: '2026120200', views: last[1] });
  return items;
};

test('a spike is the day against its usual level (Buffett: 5,000 -> 1.9 million)', () => {
  const s = R.spikeFrom(series(5000, [339423, 1903088]), '20261202');
  assert.strictEqual(s.usual, 5000);
  assert.ok(s.ratio > 300, `ratio ${s.ratio}`);
  assert.strictEqual(R.spikeFrom(series(5000, [5100, 5200]), '20261202').ratio, 1);
  assert.strictEqual(R.spikeFrom(series(5000, [1, 2]), '20261203'), null);   // day not published yet
});

test('the AI answer keeps only book-worthy topics it was asked about, max 3 books', async () => {
  const spikes = [
    { name: 'Warren Buffett', ratio: 380, peak_ratio: 380, views: 1903088, india_views: 63300, strength: 40 },
    { name: 'Rinku Singh (cricketer)', ratio: 9, peak_ratio: 9, views: 11000, india_views: 11000, strength: 10 },
  ];
  let sent = null;
  const fetchImpl = async (url, init) => {
    sent = JSON.parse(init.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ topics: [
      { name: 'Warren Buffett', book_worthy: true, why: 'Died at 96', books: [{ title: 'The Snowball', author: 'Alice Schroeder', angle: 'about' }, { title: 'A', author: 'x' }, { title: 'B' }, { title: 'C' }] },
      { name: 'Rinku Singh (cricketer)', book_worthy: false, books: [] },
      { name: 'Made Up Topic', book_worthy: true, books: [{ title: 'Z' }] },
    ] }) } }] }) };
  };
  const out = await R.booksForSpikes(spikes, { apiKey: 'k', fetchImpl });
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].name, 'Warren Buffett');
  assert.strictEqual(out[0].books.length, 3);
  assert.strictEqual(out[0].books[0].title, 'The Snowball');
  assert.match(sent.messages[0].content, /Never invent a title/);
  await assert.rejects(R.booksForSpikes(spikes, { apiKey: '' }), /OPENAI_API_KEY/);
});

test('the draft carries the news, and the review score rewards it', () => {
  const topic = { name: 'Warren Buffett', why: 'Died at 96', ratio: 83, peak_ratio: 380, views: 468121, india_views: 63300, strength: 40, headline: { title: 'Buffett dies' } };
  const dem = R.trendDemand(topic, { title: 'The Snowball', angle: 'about' }, '2026-12-03');
  assert.strictEqual(dem.trend.ratio, 380);
  const { scoreCandidate } = require('./title-scout');
  const r = scoreCandidate({ source: 'trend_spike', image_url: 'x', price_inr: 300, mrp_inr: 500, demand: { trend: { ...dem.trend, day: new Date().toISOString().slice(0, 10) } } });
  assert.ok(r.score >= 40, `score ${r.score}`);
  assert.match(r.reasons[0], /in the news: Warren Buffett/);
  const old = scoreCandidate({ source: 'trend_spike', image_url: 'x', price_inr: 300, mrp_inr: 500, demand: { trend: { ...dem.trend, day: '2020-01-01' } } });
  assert.strictEqual(old.score, 0);   // a story from long ago no longer counts
});

test('breakout model: features, label and a shipped model that scores', () => {
  const day = (n) => new Date(Date.UTC(2026, 10, 1) + n * 86400e3 - 5.5 * 3600e3 + 3600e3).toISOString();
  const rows = [];
  for (let n = 0; n < 40; n++) rows.push({ at: day(n), status: 'delivered', items: [{ slug: 'steady', author: 'A', qty: 1 }] });
  for (let n = 30; n < 40; n++) for (let k = 0; k < n - 28; k++) rows.push({ at: day(n), status: 'delivered', items: [{ slug: 'rising', author: 'B', qty: 1 }] });
  rows.push({ at: day(39), status: 'cancelled', items: [{ slug: 'rising', qty: 40 }] });   // cancelled is not demand
  const S = BM.buildSeries(rows);
  const t = BM.istDay(Date.parse(day(40)));
  assert.strictEqual(BM.sumRange(S.days.get('steady'), t - 7, t), 7);
  assert.strictEqual(BM.features(S, 'rising', t, { aIdx: BM.authorIndex(S) }).length, BM.FEATURE_NAMES.length);
  assert.strictEqual(BM.brokeOut(S, 'rising', t - 14), 1);
  assert.strictEqual(BM.brokeOut(S, 'steady', t - 14), 0);
  const model = require('./breakout-model.json');
  assert.deepStrictEqual(model.features, BM.FEATURE_NAMES);
  const top = BM.scoreAll(model, S, t, { limit: 2 });
  assert.strictEqual(top[0].slug, 'rising');
  const lifted = BM.scoreAll(model, S, t, { limit: 2, trend: new Map([['author:a', 1]]) });
  assert.strictEqual(lifted[0].slug, 'steady');
  assert.match(lifted[0].why[0], /in the news/);
  // A book already selling 4+ a day is not "upcoming" and stays off the list.
  for (let n = 12; n < 40; n++) for (let k = 0; k < 5; k++) rows.push({ at: day(n), status: 'delivered', items: [{ slug: 'big', author: 'C', qty: 1 }] });
  const S2 = BM.buildSeries(rows);
  assert.ok(!BM.scoreAll(model, S2, t, { limit: 10 }).some((b) => b.slug === 'big'));
  assert.ok(BM.scoreAll(model, S2, t, { limit: 10, maxU28: Infinity }).some((b) => b.slug === 'big'));
});

test('the job is registered everywhere a cron needs to be', () => {
  const root = path.resolve(__dirname, '../../..');
  assert.match(fs.readFileSync(path.join(root, 'jobs.toml'), 'utf8'), /\[functions\."trend-radar-scheduled"\]\s+schedule = "45 2 \* \* \*"/);
  assert.match(fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8'), /"45 2 \* \* \*",\s+# trend-radar-scheduled/);
  assert.match(fs.readFileSync(path.join(root, 'worker/scheduled-jobs.mjs'), 'utf8'), /'trend-radar-scheduled'/);
});

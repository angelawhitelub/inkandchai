#!/usr/bin/env node
'use strict';
/**
 * Train the breakout model (netlify/functions/utils/breakout-model.js).
 *
 *   node tools/breakout/train.js <orders.jsonl> [--out netlify/functions/utils/breakout-model.json]
 *
 * orders.jsonl: one order per line, { at, st, rep, items: [{ slug, a, q }] }
 * (book lines only; no customer details are needed or read).
 *
 * Builds a snapshot every 2 days, learns on the older snapshots and checks on
 * the newest weeks it never saw, against two simple rules a person would use
 * ("most copies this week", "fastest growing this week"). Writes the model
 * with its test scores, so the admin can show how good it really is.
 */

const fs = require('fs');
const path = require('path');
const M = require('../../netlify/functions/utils/breakout-model');

const args = process.argv.slice(2);
const file = args[0];
const outIdx = args.indexOf('--out');
const out = outIdx > 0 ? args[outIdx + 1] : path.resolve(__dirname, '../../netlify/functions/utils/breakout-model.json');
if (!file) { console.error('usage: train.js <orders.jsonl> [--out file]'); process.exit(1); }

const raw = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
// Orders before late June 2026 saved the title but not the slug: take the slug
// later orders used for the same title.
const titleKey = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9\u0900-\u097f]+/g, ' ').trim();
const slugByTitle = new Map();
for (const o of raw) for (const i of o.items || []) if (i.slug && i.t && !slugByTitle.has(titleKey(i.t))) slugByTitle.set(titleKey(i.t), i.slug);
let filled = 0;
const rows = raw.map((o) => ({
  at: o.at, status: o.st, replacement: !!o.rep,
  items: (o.items || []).map((i) => {
    let slug = i.slug;
    if (!slug && i.t && slugByTitle.has(titleKey(i.t))) { slug = slugByTitle.get(titleKey(i.t)); filled += 1; }
    return { slug, author: i.a, qty: i.q };
  }),
}));
console.log(`slugs filled from titles: ${filled}`);
const S = M.buildSeries(rows);
const aIdx = M.authorIndex(S);
const allDays = [...S.first.values()];
const firstDay = Math.min(...allDays);
const lastDay = Math.max(...[...S.days.values()].flatMap((m) => [...m.keys()]));
// Need 28 days of history before a snapshot and HORIZON days after it.
const start = firstDay + 28;
const end = lastDay - M.HORIZON;   // the last snapshot whose next 14 days are all known
const TEST_DAYS = 42;
const cut = end - TEST_DAYS;

const snaps = [];
for (let t = start; t <= end; t += 2) {
  const slugs = M.activeSlugs(S, t);
  const X = []; const y = []; const meta = [];
  for (const slug of slugs) {
    X.push(M.features(S, slug, t, { aIdx }));
    y.push(M.brokeOut(S, slug, t));
    meta.push(slug);
  }
  snaps.push({ t, X, y, meta });
}
const trainS = snaps.filter((s) => s.t < cut - M.HORIZON);     // gap so no label overlaps the test window
const testS = snaps.filter((s) => s.t >= cut);
const flat = (ss) => ({ X: ss.flatMap((s) => s.X), y: ss.flatMap((s) => s.y) });
const tr = flat(trainS);
console.log(`history ${M.dayIso(firstDay)} .. ${M.dayIso(lastDay)}; train snapshots ${trainS.length} (${tr.X.length} rows, ${tr.y.reduce((a, b) => a + b, 0)} breakouts); test snapshots ${testS.length}`);

const model = M.train(tr.X, tr.y);
const gbm = M.trainGbm(tr.X, tr.y);

/** Of the top K books each day, how many really broke out (precision), and how many breakouts were caught (recall). */
function evaluate(scoreFn, K = 20, keep = () => true) {
  let hits = 0, picked = 0, found = 0, total = 0;
  for (const s of testS) {
    const ranked = s.X.map((x, i) => ({ i, sc: scoreFn(x) })).filter((r) => keep(s.X[r.i])).sort((a, b) => b.sc - a.sc).slice(0, K);
    const pos = s.y.filter((v, i) => keep(s.X[i])).reduce((a, b) => a + b, 0);
    const h = ranked.filter((r) => s.y[r.i]).length;
    hits += h; picked += ranked.length; found += h; total += pos;
  }
  return { precision_at_k: +(hits / Math.max(1, picked)).toFixed(3), recall_at_k: +(found / Math.max(1, total)).toFixed(3), k: K };
}
const idx = (name) => M.FEATURE_NAMES.indexOf(name);
const results = {
  logistic: evaluate((x) => M.predict(model, x).p),
  gbm: evaluate((x) => M.predict(gbm, x).p),
  rule_most_copies_this_week: evaluate((x) => x[idx('u7')] + 1e-3 * x[idx('u3')]),
  rule_fastest_growing: evaluate((x) => x[idx('week_vs_month')] + 0.01 * x[idx('u7')]),
};
// "Upcoming" only: books not already selling 4+ a day (they cannot double).
const small = (x) => Math.expm1(x[idx('u28')]) < M.UPCOMING_MAX_U28;
results.upcoming_only = {
  logistic: evaluate((x) => M.predict(model, x).p, 20, small),
  gbm: evaluate((x) => M.predict(gbm, x).p, 20, small),
  rule_most_copies_this_week: evaluate((x) => x[idx('u7')] + 1e-3 * x[idx('u3')], 20, small),
  rule_fastest_growing: evaluate((x) => x[idx('week_vs_month')] + 0.01 * x[idx('u7')], 20, small),
};
const base = testS.flatMap((s) => s.y);
results.breakout_rate = +(base.reduce((a, b) => a + b, 0) / Math.max(1, base.length)).toFixed(4);
results.test_window = `${M.dayIso(cut)} .. ${M.dayIso(end)}`;
results.top20_per_day_breakouts = +(testS.reduce((a, s) => a + s.y.reduce((p, q) => p + q, 0), 0) / Math.max(1, testS.length)).toFixed(1);
console.log(JSON.stringify(results, null, 2));

// Ship the model trained on everything we know (the test only measured it).
const all = flat(snaps.filter((s) => s.t <= end));
const final = M.train(all.X, all.y);
const doc = {
  trained_at: new Date().toISOString(),
  history: `${M.dayIso(firstDay)} .. ${M.dayIso(lastDay)}`,
  rows: all.X.length,
  breakouts: all.y.reduce((a, b) => a + b, 0),
  definition: `next ${M.HORIZON} days >= ${M.MIN_UNITS} copies and >= 2x the previous ${M.HORIZON} days + 4`,
  test: results,
  ...final,
  weights: final.weights.map((w) => +w.toFixed(5)),
  mean: final.mean.map((v) => +v.toFixed(5)),
  std: final.std.map((v) => +v.toFixed(5)),
  bias: +final.bias.toFixed(5),
};
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
console.log('weights:', M.FEATURE_NAMES.map((f, j) => `${f}=${doc.weights[j]}`).join(' '));
console.log(`wrote ${out}`);

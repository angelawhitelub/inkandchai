'use strict';
/**
 * Breakout model (owner, 5 Dec 2026: "find potential upcoming books which
 * could be bestsellers … based on ml").
 *
 * Predicts, for each book that sold at least once in the last 28 days, the
 * chance that it BREAKS OUT in the next 14 days:
 *   next-14-day units >= MIN_UNITS  and  >= 2 x the previous 14 days + 4.
 * So a book that is already a steady bestseller is not a "breakout"; one that
 * is starting to climb is.
 *
 * Model: logistic regression on our own orders (no outside libraries, so the
 * nightly job scores in the Worker). Trained offline by tools/breakout/train.js
 * on daily snapshots of the order history, checked on the most recent weeks it
 * never saw; the weights live in breakout-model.json. Every score comes with
 * the features that pushed it up, so the admin can see WHY a book is flagged.
 *
 * The same feature code is used to train and to score, so they cannot drift.
 */

const DAY = 86400e3;
const IST = 5.5 * 3600e3;
const MIN_UNITS = 12;          // a breakout is at least this many copies in 14 days
const HORIZON = 14;
// Already a bestseller (4+ copies a day over 4 weeks): not "upcoming", left out of the list.
const UPCOMING_MAX_U28 = 120;

// Orders that are not demand: free replacements and clones, and cancelled orders
// (duplicates, test and fake orders are cancelled).
const SKIP_STATUS = new Set(['cancelled', 'payment_failed', 'failed', 'pending']);

const istDay = (ms) => Math.floor((ms + IST) / DAY);              // day number in IST
const dayIso = (d) => new Date(d * DAY).toISOString().slice(0, 10);

const FEATURES = [
  ['u1', 'copies yesterday'],
  ['u3', 'copies in the last 3 days'],
  ['u7', 'copies in the last 7 days'],
  ['u28', 'copies in the last 28 days'],
  ['week_vs_month', 'this week vs the 3 weeks before'],
  ['days3_vs_week', 'last 3 days vs the rest of the week'],
  ['buyers7', 'separate orders in the last 7 days'],
  ['age', 'days since its first sale'],
  ['is_new', 'first sale in the last 14 days'],
  ['author28', "author's other books, last 28 days"],
  ['author_trend', "author's other books, this week vs before"],
  ['bulk', 'one big order makes up most of the week'],
];
const FEATURE_NAMES = FEATURES.map((f) => f[0]);

const l1p = (n) => Math.log1p(Math.max(0, n));
const ratio = (a, b) => Math.log((a + 1) / (b + 1));

/**
 * Daily units per book from order rows.
 * rows: [{ at, status, replacement?, items: [{ slug, author, qty }] }]
 * Returns { days: Map slug -> Map day -> units, orders: Map slug -> Map day -> orders,
 *           maxOrder: Map slug -> Map day -> biggest single order, author: Map slug -> name, first: Map slug -> day }
 */
function buildSeries(rows) {
  const days = new Map(); const orders = new Map(); const maxOrder = new Map();
  const author = new Map(); const first = new Map();
  const bump = (m, slug, d, v, max = false) => {
    let s = m.get(slug); if (!s) { s = new Map(); m.set(slug, s); }
    s.set(d, max ? Math.max(s.get(d) || 0, v) : (s.get(d) || 0) + v);
  };
  for (const o of rows || []) {
    if (!o || o.replacement || SKIP_STATUS.has(String(o.status || ''))) continue;
    const t = Date.parse(o.at);
    if (!Number.isFinite(t)) continue;
    const d = istDay(t);
    for (const it of o.items || []) {
      const slug = String(it.slug || '').trim().toLowerCase();
      if (!slug) continue;
      const q = Math.max(1, Math.min(50, Number(it.qty) || 1));
      bump(days, slug, d, q);
      bump(orders, slug, d, 1);
      bump(maxOrder, slug, d, q, true);
      if (it.author && !author.has(slug)) author.set(slug, normAuthor(it.author));
      if (!first.has(slug) || d < first.get(slug)) first.set(slug, d);
    }
  }
  return { days, orders, maxOrder, author, first };
}

function normAuthor(a) {
  return String(a || '').split(/,|&| and /i)[0].toLowerCase().replace(/[^a-zऀ-ॿ ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Units of one book in [from, to) (day numbers). */
function sumRange(series, from, to) {
  if (!series) return 0;
  let n = 0;
  for (const [d, v] of series) if (d >= from && d < to) n += v;
  return n;
}
function maxRange(series, from, to) {
  if (!series) return 0;
  let n = 0;
  for (const [d, v] of series) if (d >= from && d < to && v > n) n = v;
  return n;
}

/** Author -> list of slugs, so "the author's other books" is quick. */
function authorIndex(S) {
  const idx = new Map();
  for (const [slug, a] of S.author) {
    if (!a) continue;
    if (!idx.has(a)) idx.set(a, []);
    idx.get(a).push(slug);
  }
  return idx;
}

/**
 * The feature vector for one book on day t (everything strictly before t).
 */
function features(S, slug, t, { aIdx } = {}) {
  const s = S.days.get(slug);
  const u1 = sumRange(s, t - 1, t), u3 = sumRange(s, t - 3, t), u7 = sumRange(s, t - 7, t), u28 = sumRange(s, t - 28, t);
  const b7 = sumRange(S.orders.get(slug), t - 7, t);
  const first = S.first.has(slug) ? S.first.get(slug) : t;
  const age = Math.max(0, t - first);
  let a7 = 0, a28 = 0;
  const a = S.author.get(slug);
  if (a && aIdx && aIdx.has(a)) {
    for (const other of aIdx.get(a)) {
      if (other === slug) continue;
      const os = S.days.get(other);
      a7 += sumRange(os, t - 7, t);
      a28 += sumRange(os, t - 28, t);
    }
  }
  const big = maxRange(S.maxOrder.get(slug), t - 7, t);
  return [
    l1p(u1), l1p(u3), l1p(u7), l1p(u28),
    ratio(u7, (u28 - u7) / 3),
    ratio(u3, ((u7 - u3) * 3) / 4),
    l1p(b7),
    l1p(Math.min(age, 200)),
    age <= 14 ? 1 : 0,
    l1p(a28),
    ratio(a7, (a28 - a7) / 3),
    u7 > 0 && big / u7 >= 0.5 && big >= 5 ? 1 : 0,
  ];
}

/** The label: did it break out over the next HORIZON days? */
function brokeOut(S, slug, t) {
  const s = S.days.get(slug);
  const next = sumRange(s, t, t + HORIZON);
  const prev = sumRange(s, t - HORIZON, t);
  return next >= MIN_UNITS && next >= 2 * prev + 4 ? 1 : 0;
}

/** Books worth scoring on day t: sold at least once in the 28 days before. */
function activeSlugs(S, t) {
  const out = [];
  for (const [slug, s] of S.days) if (sumRange(s, t - 28, t) > 0) out.push(slug);
  return out;
}

// ── logistic regression ─────────────────────────────────────────────────────

const sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

/**
 * Fit with full-batch gradient descent, standardised inputs, L2, and the rare
 * positives weighted up so the model does not just say "no" to everything.
 */
function train(X, y, { epochs = 1500, lr = 0.2, l2 = 0.002, posWeight = null } = {}) {
  const n = X.length, k = X[0].length;
  const mean = new Array(k).fill(0), std = new Array(k).fill(0);
  for (const r of X) r.forEach((v, j) => { mean[j] += v / n; });
  for (const r of X) r.forEach((v, j) => { std[j] += ((v - mean[j]) ** 2) / n; });
  for (let j = 0; j < k; j++) std[j] = Math.sqrt(std[j]) || 1;
  const Z = X.map((r) => r.map((v, j) => (v - mean[j]) / std[j]));
  const pos = y.reduce((a, b) => a + b, 0);
  const wPos = posWeight || Math.max(1, (n - pos) / Math.max(1, pos));
  const w = new Array(k).fill(0);
  let b = Math.log((pos + 1) / (n - pos + 1));
  for (let e = 0; e < epochs; e++) {
    const gw = new Array(k).fill(0); let gb = 0, wsum = 0;
    for (let i = 0; i < n; i++) {
      let z = b; const zi = Z[i];
      for (let j = 0; j < k; j++) z += w[j] * zi[j];
      const wt = y[i] ? wPos : 1;
      const err = (sigmoid(z) - y[i]) * wt;
      for (let j = 0; j < k; j++) gw[j] += err * zi[j];
      gb += err; wsum += wt;
    }
    for (let j = 0; j < k; j++) w[j] -= lr * (gw[j] / wsum + l2 * w[j]);
    b -= lr * (gb / wsum);
  }
  return { features: FEATURE_NAMES, mean, std, weights: w, bias: b };
}


// ── gradient-boosted trees (small, no libraries) ───────────────────────────
// Depth-limited regression trees on the logistic gradient, with quantile bins
// so a split is one of ~24 thresholds per feature. Catches combinations a
// straight-line model cannot ("new AND speeding up AND the author sells").

function quantileBins(X, j, bins = 24) {
  const v = X.map((r) => r[j]).sort((a, b) => a - b);
  const cuts = [];
  for (let b = 1; b < bins; b++) {
    const c = v[Math.floor((b * v.length) / bins)];
    if (!cuts.length || c > cuts[cuts.length - 1]) cuts.push(c);
  }
  return cuts;
}

function buildTree(X, g, h, idx, cuts, depth, { minLeaf = 20, lambda = 1 } = {}) {
  let G = 0, H = 0;
  for (const i of idx) { G += g[i]; H += h[i]; }
  const leaf = { v: -G / (H + lambda) };
  if (depth === 0 || idx.length < 2 * minLeaf) return leaf;
  const base = (G * G) / (H + lambda);
  let best = null;
  for (let j = 0; j < cuts.length; j++) {
    const cj = cuts[j];
    if (!cj.length) continue;
    const gs = new Array(cj.length + 1).fill(0), hs = new Array(cj.length + 1).fill(0), ns = new Array(cj.length + 1).fill(0);
    for (const i of idx) {
      const x = X[i][j];
      let lo = 0, hi = cj.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (x <= cj[m]) hi = m; else lo = m + 1; }
      gs[lo] += g[i]; hs[lo] += h[i]; ns[lo] += 1;
    }
    let gl = 0, hl = 0, nl = 0;
    for (let b = 0; b < cj.length; b++) {
      gl += gs[b]; hl += hs[b]; nl += ns[b];
      const nr = idx.length - nl;
      if (nl < minLeaf || nr < minLeaf) continue;
      const gr = G - gl, hr = H - hl;
      const gain = (gl * gl) / (hl + lambda) + (gr * gr) / (hr + lambda) - base;
      if (!best || gain > best.gain) best = { gain, j, cut: cj[b] };
    }
  }
  if (!best || best.gain <= 1e-6) return leaf;
  const L = [], R = [];
  for (const i of idx) (X[i][best.j] <= best.cut ? L : R).push(i);
  return { f: best.j, c: best.cut, l: buildTree(X, g, h, L, cuts, depth - 1, { minLeaf, lambda }), r: buildTree(X, g, h, R, cuts, depth - 1, { minLeaf, lambda }) };
}

const treeValue = (t, x) => { while (t.f !== undefined) t = x[t.f] <= t.c ? t.l : t.r; return t.v; };

function trainGbm(X, y, { trees = 150, depth = 3, rate = 0.08, minLeaf = 25, posWeight = null } = {}) {
  const n = X.length, k = X[0].length;
  const cuts = Array.from({ length: k }, (_, j) => quantileBins(X, j));
  const pos = y.reduce((a, b) => a + b, 0);
  const wPos = posWeight || Math.min(20, Math.max(1, (n - pos) / Math.max(1, pos)) / 3);
  const bias = Math.log((pos + 1) / (n - pos + 1));
  const F = new Array(n).fill(bias);
  const all = Array.from({ length: n }, (_, i) => i);
  const out = [];
  for (let m = 0; m < trees; m++) {
    const g = new Array(n), h = new Array(n);
    for (let i = 0; i < n; i++) {
      const p = sigmoid(F[i]); const w = y[i] ? wPos : 1;
      g[i] = (p - y[i]) * w; h[i] = Math.max(1e-6, p * (1 - p)) * w;
    }
    const t = buildTree(X, g, h, all, cuts, depth, { minLeaf });
    scaleTree(t, rate);
    out.push(t);
    for (let i = 0; i < n; i++) F[i] += treeValue(t, X[i]);
  }
  return { kind: 'gbm', features: FEATURE_NAMES, bias, trees: out };
}
function scaleTree(t, r) { if (t.f === undefined) t.v = +(t.v * r).toFixed(5); else { scaleTree(t.l, r); scaleTree(t.r, r); } }

/** Which features a tree path used on the way to a high score: the "why". */
function gbmWhy(model, x) {
  const credit = new Map();
  for (const t of model.trees) {
    let node = t;
    while (node.f !== undefined) {
      const next = x[node.f] <= node.c ? node.l : node.r;
      const gain = leafMean(next) - leafMean(node);
      credit.set(node.f, (credit.get(node.f) || 0) + gain);
      node = next;
    }
  }
  return [...credit.entries()].filter(([, v]) => v > 0.05).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([j]) => (FEATURES[j] || [model.features[j], model.features[j]])[1]);
}
function leafMean(t) { return t.f === undefined ? t.v : (leafMean(t.l) + leafMean(t.r)) / 2; }

/** Probability (0..1, relative: positives were weighted up) and the top reasons. */
function predict(model, x) {
  if (model.kind === 'gbm') {
    let f = model.bias;
    for (const t of model.trees) f += treeValue(t, x);
    return { p: sigmoid(f), why: gbmWhy(model, x) };
  }
  let z = model.bias;
  const parts = [];
  x.forEach((v, j) => {
    const c = model.weights[j] * ((v - model.mean[j]) / model.std[j]);
    z += c;
    parts.push({ feature: model.features[j], effect: c });
  });
  const why = parts.filter((p) => p.effect > 0.15).sort((a, b) => b.effect - a.effect).slice(0, 3)
    .map((p) => (FEATURES.find((f) => f[0] === p.feature) || [p.feature, p.feature])[1]);
  return { p: sigmoid(z), why };
}

/**
 * Score every active book on day t. Returns the top `limit`, best first:
 * [{ slug, p, why, u7, u28, author }].
 */
function scoreAll(model, S, t, { trend = new Map(), limit = 30, exclude = new Set(), maxU28 = UPCOMING_MAX_U28 } = {}) {
  const aIdx = authorIndex(S);
  const out = [];
  for (const slug of activeSlugs(S, t)) {
    if (exclude.has(slug)) continue;
    // Already a bestseller: we know about it, it is not "upcoming".
    if (sumRange(S.days.get(slug), t - 28, t) >= maxU28) continue;
    const a = S.author.get(slug);
    const r = predict(model, features(S, slug, t, { aIdx }));
    // Outside news (trend radar) is not in the learned weights: we have no
    // history of it yet. It lifts a book's place in the list instead.
    const boost = Math.max(trend.get(slug) || 0, (a && trend.get(`author:${a}`)) || 0);
    const why = boost > 0 ? ['in the news now (trend radar)', ...r.why].slice(0, 3) : r.why;
    out.push({ slug, p: r.p, rank: Math.min(1, r.p + 0.5 * boost), why, u7: sumRange(S.days.get(slug), t - 7, t), u28: sumRange(S.days.get(slug), t - 28, t), author: a || '' });
  }
  return out.sort((a, b) => b.rank - a.rank).slice(0, limit);
}

module.exports = {
  MIN_UNITS, HORIZON, UPCOMING_MAX_U28, FEATURES, FEATURE_NAMES, SKIP_STATUS,
  istDay, dayIso, normAuthor, buildSeries, authorIndex, features, brokeOut, activeSlugs,
  sumRange, train, trainGbm, predict, scoreAll, sigmoid,
};

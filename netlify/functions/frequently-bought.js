const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
  // Fires on every product page. Recommendations are derived from the static
  // catalogue + rarely-changing custom_products, so cache at Netlify's edge
  // (durable) for 1h with a 24h SWR window — keeps Supabase out of the hot path.
  'Cache-Control': 'public, max-age=300',
  'Netlify-CDN-Cache-Control': 'public, durable, s-maxage=3600, stale-while-revalidate=86400',
};

// ---------------------------------------------------------------------------
// Real purchase signals, built at deploy time by scripts/build-fbt-signals.js
// from a year of kept orders. `pairs` is how often two books went out in the
// same parcel; `bestsellers` is units actually sold. Read once per cold start.
//
// Everything below degrades cleanly when the file is missing or empty -- a
// deploy where Supabase was unreachable still serves similarity-only results.
// ---------------------------------------------------------------------------
const fbtSignals = require('./utils/fbt-signals');

function shapeSignals(raw) {
  const rank = new Map();
  (raw.bestsellers || []).forEach(([slug, sold], i) => rank.set(slug, { sold, rank: i }));
  return { pairs: raw.pairs || {}, rank, generatedAt: raw.generated_at || null };
}

// Live signals from KV (built hourly from real orders by lifetime-sales-scheduled,
// utils/fbt-signals.js); the bundled file only when KV has nothing.
let _live = null;
let _liveRaw = null;
async function loadLiveSignals() {
  try {
    const raw = await fbtSignals.readSignals();
    if (raw && raw.pairs) {
      if (raw !== _liveRaw) { _liveRaw = raw; _live = shapeSignals(raw); }
      return _live;
    }
  } catch (err) {
    console.warn('fbt-signals KV unavailable:', err.message);
  }
  return loadSignals();
}

let _signals = null;
function loadSignals() {
  if (_signals) return _signals;
  const candidates = [
    path.join(process.cwd(), 'data', 'fbt-signals.json'),
    path.join(__dirname, '..', '..', 'data', 'fbt-signals.json'),
    path.join('/var/task', 'data', 'fbt-signals.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const raw = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      const rank = new Map();
      (raw.bestsellers || []).forEach(([slug, sold], i) => rank.set(slug, { sold, rank: i }));
      _signals = { pairs: raw.pairs || {}, rank, generatedAt: raw.generated_at || null };
      return _signals;
    } catch (err) {
      console.warn('fbt-signals unreadable at', candidate, err.message);
    }
  }
  _signals = { pairs: {}, rank: new Map(), generatedAt: null };
  return _signals;
}

// How many times these two were actually bought together, across every alias
// either product answers to (a book can be reachable by more than one slug).
function coBuyCount(signals, base, candidate) {
  const baseKeys = [base.slug, ...(base.aliases || [])];
  const candKeys = new Set([candidate.slug, ...(candidate.aliases || [])]);
  let best = 0;
  for (const key of baseKeys) {
    for (const [partner, count] of signals.pairs[key] || []) {
      if (candKeys.has(partner) && count > best) best = count;
    }
  }
  return best;
}

// Units sold, best across aliases.
function unitsSold(signals, product) {
  let best = 0;
  for (const key of [product.slug, ...(product.aliases || [])]) {
    const hit = signals.rank.get(key);
    if (hit && hit.sold > best) best = hit.sold;
  }
  return best;
}

// The catalogue holds the same book under more than one slug (a re-import
// mints a new shopify_id, and combos get hand-picked slugs). Scoring treats
// those as separate products, so a strong recommendation would fill the whole
// panel with one title -- "The Art of Not Overthinking" four times over.
// Collapse on what a customer would call the same book: title + author.
function dedupeKey(product) {
  const norm = (v) => String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f]+/g, ' ')
    .trim();
  return norm(product.title) + '|' + norm(product.author);
}

// Keep the first (highest-scoring) product for each distinct book.
function takeDistinct(rows, limit, pick = (row) => row) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = dedupeKey(pick(row));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

function findCataloguePath() {
  const candidates = [
    path.join(process.cwd(), 'data', 'ALL_BOOKS.json'),
    path.join(__dirname, '..', '..', 'data', 'ALL_BOOKS.json'),
    path.join('/var/task', 'data', 'ALL_BOOKS.json'),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error(`Catalogue file not found. Checked: ${candidates.join(', ')}`);
  return found;
}

// Kept in sync with generate_site.py make_slug()

// Slug rule lives in utils/pricing.js — the ONLY copy. Local re-implementations
// here dropped the `.toLowerCase()` on the shopify_id suffix (and carried only a
// subset of the special-case slugs), so this file wrote/read product_overrides
// under e.g. "...-NG-HI" while the storefront looks for "...-ng-hi". 13 override
// rows — 12 of them price overrides — were silently doing nothing as a result.
const { makeSlug } = require('./utils/pricing');
const { catalogueCategory } = require('./utils/catalogue-category');

function slugFromUrl(url) {
  try {
    const u = new URL(String(url || ''), 'https://inkandchai.in');
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'product' && parts[1]) return parts[1].toLowerCase();
    const id = u.searchParams.get('id');
    return id ? id.toLowerCase() : '';
  } catch {
    return '';
  }
}

function moneyText(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? `₹ ${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}` : '';
}

function priceNumber(value) {
  if (typeof value === 'number') return value;
  return Number(String(value || '').replace(/[^0-9.]/g, '')) || 0;
}

function tokenize(value) {
  const stop = new Set(['the', 'and', 'with', 'for', 'book', 'books', 'edition', 'paperback', 'by', 'of', 'a', 'an']);
  return new Set(String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !stop.has(word)));
}

function deterministicHash(value) {
  return String(value || '').split('').reduce((acc, char) => ((acc * 31) + char.charCodeAt(0)) >>> 0, 7);
}

function normalizeRawBook(book) {
  const slug = makeSlug(book.title, book.shopify_id) || slugFromUrl(book.url);
  const urlSlug = slugFromUrl(book.url);
  const price = priceNumber(book.price_inr);
  return {
    slug,
    aliases: Array.from(new Set([slug, urlSlug].filter(Boolean).map((value) => value.toLowerCase()))),
    id: `/product/${slug}/`,
    url: `/product/${slug}/`,
    title: book.title || '',
    author: book.author || '',
    category: catalogueCategory(book) || 'Books',
    tags: book.tags || '',
    description: book.description || '',
    price,
    priceText: moneyText(price),
    originalPrice: priceNumber(book.original_price_inr),
    originalPriceText: moneyText(book.original_price_inr),
    img: book.image_url || '',
  };
}

function normalizeCustomProduct(product) {
  const slug = String(product.slug || '').toLowerCase();
  const price = priceNumber(product.price_inr);
  return {
    slug,
    aliases: [slug],
    id: `/product/${slug}/`,
    url: `/product/${slug}/`,
    title: product.title || '',
    author: product.author || '',
    category: product.category || 'Books',
    tags: product.tags || '',
    description: product.description || '',
    price,
    priceText: moneyText(price),
    originalPrice: priceNumber(product.original_price_inr),
    originalPriceText: moneyText(product.original_price_inr),
    // Supabase-hosted covers → Netlify /spimg proxy (Cached Egress guard).
    img: require('./utils/supabase-img').proxifySupabaseImage(product.image_url || ''),
  };
}

// The product list is the same for every slug, so it is built once per
// isolate and reused for PRODUCTS_TTL_MS. Before this, every request -- one per
// product page and cart view, in every Cloudflare colo the edge cache missed in
// -- re-read the catalogue file and ran the custom_products query (107k calls,
// ~37% of all database time, 29 Sep 2026). An in-flight load is shared so a
// burst on a cold isolate costs one query, not one each.
const PRODUCTS_TTL_MS = 10 * 60 * 1000;
let _products = null;
let _productsAt = 0;
let _productsLoading = null;

async function loadProducts() {
  if (_products && Date.now() - _productsAt < PRODUCTS_TTL_MS) return _products;
  if (!_productsLoading) {
    _productsLoading = buildProducts()
      .then((list) => { _products = list; _productsAt = Date.now(); return list; })
      .finally(() => { _productsLoading = null; });
  }
  return _productsLoading;
}

const CUSTOM_COLS = 'slug,title,author,category,description,price_inr,original_price_inr,image_url,tags,is_active';

function supabaseClient() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return null;
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
}

// Custom books that real orders talk about: everything in the bestseller list
// and every co-purchase partner. Only the newest 100 custom books used to be
// candidates, so an admin-added book that sells (or is bought alongside
// another) could never be recommended -- and ~25k of the ~30k books are custom.
function signalSlugs(signals) {
  const out = new Set();
  for (const slug of signals.rank.keys()) out.add(slug);
  for (const [slug, partners] of Object.entries(signals.pairs || {})) {
    out.add(slug);
    for (const [partner] of partners || []) out.add(partner);
  }
  return out;
}

async function buildProducts() {
  const raw = JSON.parse(fs.readFileSync(findCataloguePath(), 'utf8'));
  const products = raw.map(normalizeRawBook).filter((p) => p.slug && p.title && p.price > 0 && p.img);
  const seen = new Set();
  for (const p of products) for (const k of [p.slug, ...(p.aliases || [])]) seen.add(k);
  const add = (row) => {
    const product = normalizeCustomProduct(row);
    if (product.slug && product.title && product.price > 0 && product.img && !seen.has(product.slug)) {
      products.unshift(product);
      seen.add(product.slug);
    }
  };

  const supabase = supabaseClient();
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('custom_products')
        .select(CUSTOM_COLS)
        .eq('is_active', true)
        .order('updated_at', { ascending: false })
        .limit(100);
      if (!error) (data || []).forEach(add);
    } catch (err) {
      console.warn('custom_products unavailable for frequently-bought:', err.message);
    }
    try {
      const wanted = [...signalSlugs(await loadLiveSignals())].filter((slug) => !seen.has(slug));
      for (let i = 0; i < wanted.length && i < 3000; i += 150) {
        const { data, error } = await supabase
          .from('custom_products')
          .select(CUSTOM_COLS)
          .eq('is_active', true)
          .in('slug', wanted.slice(i, i + 150));
        if (error) break;
        (data || []).forEach(add);
      }
    } catch (err) {
      console.warn('signal books unavailable for frequently-bought:', err.message);
    }
  }

  return products;
}

// A product page for a custom book outside the loaded list. Before this the
// book was "unknown" and its panel showed bestsellers (or, while sales data was
// empty, a hash-shuffled three) that had nothing to do with it.
const _baseCache = new Map();
async function findCustomBase(slug) {
  if (!/^[a-z0-9][a-z0-9-]{1,200}$/.test(slug)) return null;
  const hit = _baseCache.get(slug);
  if (hit && Date.now() - hit.at < PRODUCTS_TTL_MS) return hit.product;
  const supabase = supabaseClient();
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('custom_products')
    .select(CUSTOM_COLS)
    .ilike('slug', slug)
    .eq('is_active', true)
    .limit(1);
  if (error) throw new Error(error.message);
  const product = data && data[0] ? normalizeCustomProduct(data[0]) : null;
  const usable = product && product.title && product.price > 0 ? product : null;
  if (_baseCache.size > 2000) _baseCache.clear();
  _baseCache.set(slug, { product: usable, at: Date.now() });
  return usable;
}

function scoreCandidate(base, candidate, signals) {
  if (!base || !candidate || base.slug === candidate.slug) return -Infinity;
  let score = 0;

  // Evidence first. A real co-purchase outranks every similarity heuristic
  // below it, because it is the only one that is a fact rather than a guess:
  // two customers doing the same thing already beats a shared category, and
  // Vol 1 -> Vol 2 (117 co-buys) has to come top of its page every time.
  // Logarithmic, so a 117 does not need 117x the weight of a 2 to win.
  const together = signals ? coBuyCount(signals, base, candidate) : 0;
  if (together > 0) score += 400 + Math.round(Math.log2(together) * 120);

  // Then popularity. This is what pushes the long tail -- a book with no
  // co-purchase history recommends the thing in its category that people
  // actually buy, instead of whichever title happens to share a word.
  const sold = signals ? unitsSold(signals, candidate) : 0;

  const baseCat = String(base.category || '').toLowerCase();
  const candCat = String(candidate.category || '').toLowerCase();
  const baseAuthor = String(base.author || '').toLowerCase();
  const candAuthor = String(candidate.author || '').toLowerCase();

  if (baseCat && candCat && baseCat === candCat) score += 70;
  if (baseCat && candCat && (baseCat.includes('hindi') && candCat.includes('hindi'))) score += 18;
  if (baseCat && candCat && (baseCat.includes('romance') && candCat.includes('romance'))) score += 16;
  if (baseCat && candCat && (baseCat.includes('self') && candCat.includes('self'))) score += 16;
  if (baseAuthor && candAuthor && baseAuthor === candAuthor) score += 55;

  const baseWords = tokenize(`${base.title} ${base.tags} ${base.description}`);
  const candWords = tokenize(`${candidate.title} ${candidate.tags} ${candidate.description}`);
  let overlap = 0;
  for (const word of baseWords) if (candWords.has(word)) overlap++;
  score += Math.min(overlap * 8, 48);

  // Popularity only lifts a book that is related to this one (same category or
  // author, or a real word in common). Uncapped, a bestseller beat every
  // relevance signal combined (190 vs 70 + 55 + 48), so a book on Adivasi
  // history recommended a stock-market guide and a Sherlock Holmes.
  const related = together > 0
    || (baseCat && candCat && baseCat === candCat)
    || (baseAuthor && candAuthor && baseAuthor === candAuthor)
    || overlap >= 2;
  if (sold > 0) score += Math.min(Math.round(Math.log2(sold + 1) * 22), related ? 190 : 20);

  const diff = Math.abs((base.price || 0) - (candidate.price || 0));
  if (diff <= 75) score += 14;
  else if (diff <= 175) score += 8;
  else if (diff <= 350) score += 3;

  const promoWords = /combo|set|series|bestseller|trending|hindi|self help|romance/i;
  if (promoWords.test(candidate.title) || promoWords.test(candidate.category)) score += 7;
  score += deterministicHash(`${base.slug}:${candidate.slug}`) % 11;
  return score;
}

// ── "You may also like" (mode=related) ─────────────────────────────────────
// Product pages show this shelf under the frequently-bought-together panel.
// Logic in utils/related-books.js; this part finds candidates and caches.
const related = require('./utils/related-books');

let _index = null;
let _indexFor = null;
function indexFor(products) {
  if (_indexFor !== products) { _index = related.buildIndex(products); _indexFor = products; }
  return _index;
}

// Admin-added books by the same author or in the same series. The shared pool
// holds only ~3k of the ~30k custom books, so without this a Harry Potter page
// could not see the Harry Potters that were added in admin.
async function targetedCandidates(base, index) {
  const supabase = supabaseClient();
  if (!supabase) return [];
  const out = [];
  const jobs = [];
  const author = related.realAuthor(base.author) ? String(base.author).trim() : '';
  if (author && author.length >= 4) {
    jobs.push(supabase.from('custom_products').select(CUSTOM_COLS).eq('is_active', true)
      .ilike('author', author.replace(/[%_,()]/g, ' ')).limit(40));
  }
  const words = related.seriesWords(base, index).filter((w) => /^[a-z0-9]+$/.test(w)).slice(0, 2);
  if (words.length === 2) {
    jobs.push(supabase.from('custom_products').select(CUSTOM_COLS).eq('is_active', true)
      .ilike('title', `%${words[0]}%`).ilike('title', `%${words[1]}%`).limit(40));
  }
  const results = await Promise.allSettled(jobs);
  for (const r of results) {
    if (r.status !== 'fulfilled' || r.value.error) continue;
    for (const row of r.value.data || []) out.push(normalizeCustomProduct(row));
  }
  return out;
}

// AI similarity vectors (ai-related-scheduled keeps them in KV). ~9 MB, read
// once per isolate and kept for an hour; missing or unreadable means the shelf
// simply ranks without AI.
const aiRelated = require('./utils/ai-related');
const AI_TTL_MS = 60 * 60 * 1000;
let _ai = null;
let _aiAt = 0;
let _aiLoading = null;
async function loadAiIndex() {
  if (_aiAt && Date.now() - _aiAt < AI_TTL_MS) return _ai;
  if (!_aiLoading) {
    _aiLoading = (async () => {
      try {
        const store = require('@netlify/blobs').getStore(aiRelated.STORE);
        const [meta, vec] = await Promise.all([
          store.get(aiRelated.META_KEY, { type: 'json' }),
          store.get(aiRelated.VEC_KEY),
        ]);
        _ai = meta && vec ? aiRelated.buildIndex(meta, aiRelated.fromBase64(vec)) : null;
      } catch (err) {
        console.warn('ai-related index unavailable:', err.message);
        _ai = null;
      }
      _aiAt = Date.now();
      return _ai;
    })().finally(() => { _aiLoading = null; });
  }
  return _aiLoading;
}

async function customBySlugs(slugs) {
  const supabase = supabaseClient();
  if (!supabase || !slugs.length) return [];
  const { data, error } = await supabase.from('custom_products').select(CUSTOM_COLS)
    .eq('is_active', true).in('slug', slugs.slice(0, 150));
  return error ? [] : (data || []).map(normalizeCustomProduct);
}

const _relatedCache = new Map();
async function relatedFor(base, products, signals, { limit, exclude, fill = false }) {
  const key = `${base.slug}|${limit}|${fill ? 'f' : ''}|${[...exclude].sort().join(',')}`;
  const hit = _relatedCache.get(key);
  if (hit && Date.now() - hit.at < PRODUCTS_TTL_MS) return hit.body;

  const index = indexFor(products);
  const known = new Set(products.map((p) => p.slug));
  const [targeted, aiIndex] = await Promise.all([
    targetedCandidates(base, index).catch(() => []),
    loadAiIndex(),
  ]);
  const extra = targeted.filter((p) => p.slug && !known.has(p.slug));

  // The books nearest in meaning, from all ~35k -- admin-added ones outside
  // the shared pool are fetched by slug.
  const near = aiRelated.neighbours(aiIndex, [base.slug, ...(base.aliases || [])], 80, 0.3);
  const nearBy = new Map(near.map((row, rank) => [row.slug, { sim: row.sim, rank }]));
  const have = new Set([...known, ...extra.map((p) => p.slug)]);
  const missing = near.map((row) => row.slug).filter((slug) => !have.has(slug));
  if (missing.length) extra.push(...await customBySlugs(missing).catch(() => []));

  // The frequently-bought-together panel already shows its top three; the
  // shelf under it should not repeat them.
  const fbtTop = takeDistinct(products
    .filter((p) => p.slug !== base.slug && dedupeKey(p) !== dedupeKey(base))
    .map((product) => ({ product, score: scoreCandidate(base, product, signals) }))
    .filter((row) => Number.isFinite(row.score))
    .sort((a, b) => b.score - a.score), 3, (row) => row.product).map((row) => row.product.slug);
  const sponsoredGroup = sponsoredGroupFor(base);
  const skip = new Set([...exclude, ...fbtTop, ...(sponsoredGroup ? sponsoredGroup.slugs : [])]);

  const rows = related.rankRelated(base, extra.concat(products), {
    index,
    exclude: skip,
    limit,
    fill,
    coBuy: (cand) => coBuyCount(signals, base, cand),
    unitsSold: (cand) => unitsSold(signals, cand),
    hash: (cand) => deterministicHash(`${base.slug}:${cand.slug}`),
    ai: (cand) => nearBy.get(cand.slug) || null,
    aiBonus: aiRelated.aiBonus,
  });

  const body = {
    current: related.slim(base),
    recommendations: rows.map((row) => related.slim(row.product, row.why)),
    // Judged on the related books only, so fill-up books never change it.
    heading: related.shelfHeading(base, rows.some((r) => r.related) ? rows.filter((r) => r.related) : rows),
    basis: 'related',
    ai: aiIndex ? { books: aiIndex.n, updated_at: aiIndex.updatedAt, matched: near.length > 0 } : null,
  };
  if (_relatedCache.size > 3000) _relatedCache.clear();
  _relatedCache.set(key, { at: Date.now(), body });
  return body;
}

// ── Sponsored bundles (owner, 16 Nov 2026) ──────────────────────────────────
// Books promoted on each other's product pages: on any book in a group, the
// frequently-bought-together panel shows the OTHER books of that group instead
// of the computed picks. Priced by the till itself (utils/pricing: admin price,
// weekly swing), so the panel never shows a price checkout will not charge, and
// a sold-out or taken-down book is left out (the panel then tops up with the
// usual picks). Add a group here to sponsor another set.
// Owner removed the AI Engineering + DDIA + System Design Interview group on
// 18 Nov 2026 (two of its books are hidden from search). Add a group here to
// promote a set again: { slugs: [...], title, sub }.
const SPONSORED_GROUPS = [];

function sponsoredGroupFor(base, groups = SPONSORED_GROUPS) {
  const keys = new Set([base.slug, ...(base.aliases || [])].map((v) => String(v || '').toLowerCase()));
  return groups.find((g) => g.slugs.some((slug) => keys.has(slug))) || null;
}

async function sponsoredFor(base, products, deps = {}) {
  const group = sponsoredGroupFor(base, deps.groups);
  if (!group) return null;
  const keys = new Set([base.slug, ...(base.aliases || [])].map((v) => String(v || '').toLowerCase()));
  const want = group.slugs.filter((slug) => !keys.has(slug) && !(deps.removed && deps.removed.has(slug)));
  const bySlug = new Map(products.filter((p) => want.includes(p.slug)).map((p) => [p.slug, p]));
  const missing = want.filter((slug) => !bySlug.has(slug));
  if (missing.length) {
    for (const p of await (deps.customBySlugs || customBySlugs)(missing).catch(() => [])) bySlug.set(p.slug, p);
  }
  let priced = new Map();
  try {
    const supabase = deps.supabase !== undefined ? deps.supabase : supabaseClient();
    const resolve = deps.resolveCartPrices || require('./utils/pricing').resolveCartPrices;
    const out = await resolve(want.filter((slug) => bySlug.has(slug)).map((slug) => ({ slug, qty: 1 })), supabase);
    priced = new Map((out.cart || []).map((item) => [String(item.slug).toLowerCase(), item]));
  } catch (err) {
    console.warn('sponsored pricing failed:', err.message);
    return null;   // never show a price the till has not confirmed
  }
  const picks = [];
  for (const slug of want) {
    const product = bySlug.get(slug);
    const till = priced.get(slug);
    if (!product || !till || till._sold_out || till._removed || !(Number(till.price) > 0)) continue;
    picks.push({ ...product, price: Number(till.price), priceText: moneyText(till.price), sponsored: true });
  }
  return picks.length ? { group, picks } : null;
}

// Taken-down pages, plus books the owner hid from search or browsing (owner,
// 18 Nov 2026: hidden books "should not be shown anywhere"). The same Set comes
// back while neither list changes, so liveProducts keeps its cached array.
let _removedOf = null, _removed = null;
async function removedSlugs() {
  let deleted = new Set(), hidden = new Set();
  try { deleted = await require('./utils/deleted-products').deletedSlugSet(); } catch {}
  try { hidden = await require('./utils/search-hidden').notListedSlugSet(); } catch {}
  if (!hidden.size) return deleted;
  if (!_removedOf || _removedOf[0] !== deleted || _removedOf[1] !== hidden) {
    _removed = new Set([...deleted, ...hidden]);
    _removedOf = [deleted, hidden];
  }
  return _removed;
}
// Same array while neither list changes, so the related-shelf index (built per
// products array) is not rebuilt on every request.
let _shownFor = null, _shownRemoved = null, _shown = null;
function liveProducts(all, removed) {
  if (!removed.size) return all;
  if (_shownFor !== all || _shownRemoved !== removed) {
    _shown = all.filter((p) => !isRemoved(p, removed));
    _shownFor = all; _shownRemoved = removed;
  }
  return _shown;
}
function isRemoved(p, removed) {
  return [p && p.slug, ...((p && p.aliases) || [])].some((s) => s && removed.has(String(s).toLowerCase()));
}

exports._test = { isRemoved, relatedFor, targetedCandidates, sponsoredFor, sponsoredGroupFor, SPONSORED_GROUPS };

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, headers: HEADERS, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  try {
    const slug = String(event.queryStringParameters?.slug || '')
      .split('/')
      .filter(Boolean)[0]
      .toLowerCase();
    const allProducts = await loadProducts();
    // Taken-down pages (admin / copyright, utils/deleted-products) are never
    // recommended: the Worker refuses them, so a card would lead nowhere.
    const removed = await removedSlugs();
    const products = liveProducts(allProducts, removed);
    let base = allProducts.find((p) => p.slug === slug || (p.aliases || []).includes(slug)) || null;
    if (!base) base = await findCustomBase(slug).catch((err) => {
      console.warn('frequently-bought base lookup failed:', err.message);
      return null;
    });
    if (!base) {
      // Slug not found — return popular books as fallback instead of 404
      // This prevents "Top resources not found" noise in analytics
      // Unknown slug. Show what actually sells rather than a hash-shuffled
      // three -- this is the response a brand-new or mistyped product gets.
      const signals = await loadLiveSignals();
      const fallback = products
        .filter((p) => p.img && p.price > 0)
        .map((product) => ({ product, sold: unitsSold(signals, product) }))
        .sort((a, b) => b.sold - a.sold
          || deterministicHash(slug + a.product.slug) - deterministicHash(slug + b.product.slug));
      const fallbackTop = takeDistinct(fallback, 3, (row) => row.product).map((row) => row.product);
      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify({ current: null, recommendations: fallbackTop, basis: 'bestsellers' }),
      };
    }

    const signals = await loadLiveSignals();
    const exclude = new Set(String(event.queryStringParameters?.exclude || '')
      .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean));

    if (event.queryStringParameters?.mode === 'related') {
      const relLimit = Math.min(Math.max(Number(event.queryStringParameters?.limit) || 12, 1), 24);
      const fill = event.queryStringParameters?.fill === '1';
      const body = await relatedFor(base, products, signals, { limit: relLimit, exclude, fill });
      const shown = removed.size ? { ...body, recommendations: body.recommendations.filter((p) => !isRemoved(p, removed)) } : body;
      return { statusCode: 200, headers: HEADERS, body: JSON.stringify(shown) };
    }

    const limit = Math.min(Math.max(Number(event.queryStringParameters?.limit) || 3, 1), 6);

    const ranked = products
      .filter((p) => p.slug !== base.slug && !exclude.has(p.slug) && dedupeKey(p) !== dedupeKey(base))
      .map((product) => ({ product, score: scoreCandidate(base, product, signals) }))
      .filter((row) => Number.isFinite(row.score))
      .sort((a, b) => b.score - a.score);

    const sponsored = await sponsoredFor(base, products, { removed }).catch((err) => {
      console.warn('sponsored picks failed:', err.message);
      return null;
    });
    if (sponsored) {
      // Only the sponsored set: the bundle is "this book + the others in its group".
      const fill = [];
      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify({
          current: base,
          recommendations: [...sponsored.picks, ...fill],
          basis: 'sponsored',
          panel_title: sponsored.group.title,
          panel_sub: sponsored.group.sub,
          signals_generated_at: signals.generatedAt,
        }),
      };
    }

    const recommendations = takeDistinct(ranked, limit, (row) => row.product).map((row) => row.product);

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        current: base,
        recommendations,
        // Lets the storefront say "frequently bought together" honestly when the
        // data backs it, and something softer when it is only a similar book.
        basis: ranked.length && coBuyCount(signals, base, ranked[0].product) > 0 ? 'co_purchase' : 'similar',
        signals_generated_at: signals.generatedAt,
      }),
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: err.message || 'Unable to load recommendations' }),
    };
  }
};

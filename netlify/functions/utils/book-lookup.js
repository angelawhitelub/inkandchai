/**
 * Fuzzy book lookup for the WhatsApp bot.
 *
 * Given a free-text title from a customer message ("Heartstopper Vol 6",
 * "atomic habits"), returns the best matching book from the catalogue with
 * its title, price, and source ("static" | "custom" | null).
 *
 * Match strategy (deterministic, no external deps):
 *   1. Case-fold + strip punctuation
 *   2. Token overlap score = |query ∩ title| / |query|
 *   3. Boost if all query tokens appear in title (contiguous or not)
 *   4. Prefer the shorter title on ties (more specific match)
 *
 * ALL_BOOKS.json is 6MB — loaded once per cold start into a compact index.
 */

const { weeklyPrice } = require('./weekly-price');
const path = require('path');
const fs   = require('fs');
const { createClient } = require('@supabase/supabase-js');
const { findCandidates } = require('./search-candidates');

// Pages taken down in the admin (delete-product → KV catalog:deleted-products,
// the set the Worker answers 410 from). The bot must not sell what the site
// no longer shows. Loaded lazily and fail-open: a KV hiccup must not stop the
// bot pricing books, and plain Node tests have no @netlify/blobs.
async function removedSlugs(deps) {
  try {
    const get = deps.deletedSlugSet || require('./deleted-products').deletedSlugSet;
    const set = await get();
    return set instanceof Set ? set : new Set(set || []);
  } catch (e) {
    return new Set();
  }
}

const STOP_WORDS = new Set([
  'the','a','an','of','and','or','in','on','to','for','by','is','it','my',
  'i','me','with','book','books','novel','edition','vol','volume','part',
]);

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(s) {
  return normalize(s).split(' ').filter(t => t && !STOP_WORDS.has(t));
}

// ── Static catalogue (ALL_BOOKS.json), loaded once ─────────────────────────
let _static = null;
function getStaticCatalogue() {
  if (_static) return _static;
  try {
    const filePath = path.join(__dirname, '../../../data/ALL_BOOKS.json');
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    _static = raw.map(b => ({
      title:  b.title || '',
      author: b.author || '',
      price:  parseFloat(b.price_inr || 0) || 0,
      image:  b.image_url || '',
      slug:   (String(b.url || '').match(/\/product\/([^/?#]+)/) || [])[1] || '',
      source: 'static',
      _titleTokens: tokens(`${b.title} ${b.author}`),
    })).filter(b => b.title && b.price > 0);
    console.log(`[book-lookup] loaded ${_static.length} static books`);
  } catch (e) {
    console.error('[book-lookup] static load failed:', e.message);
    _static = [];
  }
  return _static;
}

// ── Custom products (Supabase), searched per title ─────────────────────────
// This used to load `.limit(2000)` rows with no order and match against those.
// custom_products holds 26,000+ active rows, so most listed books were never
// seen: on 4 Nov 2026 the bot told a customer "Without Fear or Favour" (live at
// Rs 549) was not listed. Ask the database for this title instead, using the
// same candidate query as the site's search.
async function findCustomProducts(rawTitle) {
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    return await findCandidates(supabase, rawTitle);
  } catch (e) {
    console.error('[book-lookup] custom search failed:', e.message);
    return [];
  }
}

function customRowToBook(b) {
  return {
    title:  b.title || '',
    author: b.author || '',
    price:  parseFloat(b.price_inr || 0) || 0,
    image:  b.image_url || '',
    slug:   b.slug || '',
    source: 'custom',
    _titleTokens: tokens(`${b.title} ${b.author}`),
  };
}

const CUSTOM_MIN_COVERAGE = 0.75;
const SET_WORDS = new Set(['combo', 'set', 'bundle', 'collection', 'boxset', 'pack']);

/** Share of the customer's words found in this book's title and author. */
function titleCoverage(queryTokens, book) {
  const titleTokens = new Set(book._titleTokens);
  return queryTokens.filter((q) => titleTokens.has(q)).length / queryTokens.length;
}

function scoreMatch(queryTokens, book) {
  if (!queryTokens.length) return 0;
  const titleTokens = new Set(book._titleTokens);
  let hits = 0;
  for (const q of queryTokens) if (titleTokens.has(q)) hits++;
  let score = hits / queryTokens.length;
  // Big boost if every query token is in the title — this is the "confident match" case
  if (hits === queryTokens.length) score += 1;
  // Small tiebreaker: prefer shorter titles (more specific match to what the customer typed)
  score += 1 / (book._titleTokens.length + 5);
  return score;
}

/**
 * Find the best matching book for a free-text title.
 * @returns {Promise<{title,author,image,price,slug,source}|null>}
 */
async function lookupBook(rawTitle, deps = {}) {
  const qTokens = tokens(rawTitle);
  if (!qTokens.length) return null;

  const staticBooks = deps.staticBooks || getStaticCatalogue();
  const customRows = await (deps.findCustomProducts || findCustomProducts)(rawTitle);
  // The search reaches the whole imported catalogue, where a shared word or two
  // is common ("Mind Without Fear" for "Without Fear or Favour"). Quoting that
  // book's price would be wrong, so these rows must match most of the title.
  const customBooks = (customRows || []).map(customRowToBook)
    .filter((b) => b.title && b.price > 0 && titleCoverage(qTokens, b) >= CUSTOM_MIN_COVERAGE);
  const all = [...staticBooks, ...customBooks];
  const removed = await removedSlugs(deps);
  const isRemoved = (b) => !!b.slug && removed.has(String(b.slug).toLowerCase());

  // Best live book, and best of everything. A removed page never gets priced;
  // if it is the closest match the caller is told it was removed, so the bot
  // can say "not available" instead of quoting it or guessing a price.
  // A combo / set request is never one single book: "Peer-e-Kamil & Aab-e-Hayat
  // Combo" was priced as the ₹279 Urdu Peer-e-Kamil (8 Dec 2026). Unmatched is
  // better: it is flagged for a person instead of quietly charging one book.
  const wantsSet = qTokens.some((t) => SET_WORDS.has(t));
  let best = null, bestScore = 0, bestAny = null, bestAnyScore = 0;
  for (const b of all) {
    if (wantsSet && !b._titleTokens.some((t) => SET_WORDS.has(t))) continue;
    const s = scoreMatch(qTokens, b);
    if (s > bestAnyScore) { bestAnyScore = s; bestAny = b; }
    if (!isRemoved(b) && s > bestScore) { bestScore = s; best = b; }
  }
  // Threshold: at least half the query tokens must have matched. Otherwise
  // "some random book" would grab a low-quality match and mislead pricing.
  const minAcceptable = 0.5;
  if (bestAny && isRemoved(bestAny) && bestAnyScore >= minAcceptable && bestAnyScore > bestScore) {
    return { removed: true, title: bestAny.title, author: bestAny.author, slug: bestAny.slug, source: bestAny.source };
  }
  if (!best || bestScore < minAcceptable) return null;
  // The weekly price swing (utils/weekly-price): the bot quotes and drafts
  // orders at the same price the website shows this week.
  return { title: best.title, author: best.author, image: best.image, price: weeklyPrice(best.slug, best.price), slug: best.slug, source: best.source };
}

// Split a books string into titles on STRUCTURAL separators only — commas,
// semicolons, newlines and bullets. Deliberately NOT " and "/"&"/"+"/"/",
// which occur inside real titles (Pride and Prejudice, wealth & happiness, C++),
// and not "|": customers paste Amazon titles ("System Design Interview Vol 1 &
// Vol 2 Combo Set by Alex Xu | An Insider's Guide … | Complete 2 Books
// Collection" became four cart lines, three priced at the ₹349 guess).
// Also strip a leading list marker ("1. ", "2) ", "- ", "• ") the LLM sometimes
// prepends when it enumerates many books.
function splitBookTitles(raw) {
  return String(raw || '')
    .split(/[,;\n•·]+/)
    .map(s => s.replace(/^\s*(?:\d{1,2}[.)]|[-*])\s+/, '').trim())
    .filter(Boolean);
}

// How many copies one title line asks for. 1 Nov 2026: "Who Moved My Cheese
// ×60" was priced, pushed and stored as ONE copy at ₹139. Only explicit
// markers count — "×2", "x 2", "2x", "* 2", "(2 copies)", "- 3 pcs",
// "qty 3", "2 x …", "3 copies of …" — never a bare number, which is part
// of titles ("Vol 2", "Catch-22", "1984").
const QTY_TAIL = /\s*(?:[x×*]\s*(\d{1,4})|(\d{1,4})\s*[x×]|\(\s*(?:qty\s*[:=]?\s*(\d{1,4})|(\d{1,4})\s*(?:copies|copy|pcs|pieces|nos?))\s*\)|[-–:]?\s*(\d{1,4})\s*(?:copies|copy|pcs|pieces|nos)\.?|[-–(]?\s*qty\s*[:=]?\s*(\d{1,4})\)?)\s*$/i;
const QTY_HEAD = /^\s*(\d{1,4})\s*(?:[x×*]|copies of|copy of|pcs of|nos?\.? of)\s+/i;
function parseQuantity(line) {
  const text = String(line || '').trim();
  let m = text.match(QTY_HEAD);
  if (m) return { title: text.slice(m[0].length).trim(), qty: Math.max(1, Number(m[1]) || 1) };
  m = text.match(QTY_TAIL);
  if (m && m.index > 0) {
    const n = Number(m.slice(1).find(Boolean));
    return { title: text.slice(0, m.index).trim(), qty: Math.max(1, n || 1) };
  }
  return { title: text, qty: 1 };
}

/**
 * Price a customer's comma-separated book list.
 * Missing matches use the fallback per-book price so a payment link can still
 * be generated — the owner sees an "unmatched book" note in their alert.
 * Items line up one-to-one with splitBookTitles(rawBooksList).
 *
 * @param {string} rawBooksList  e.g. "Heartstopper Vol 6, Atomic Habits ×2"
 * @param {number} [fallbackRs]  Per-book fallback price when no match. Default ₹349.
 * @returns {Promise<{
 *   items: Array<{query, title, qty, unitPrice, price, matchedTitle, slug?, matched}>,
 *   subtotalRs, shippingRs, totalRs, totalPaise, copies,
 *   unmatched: string[]
 * }>}  item.price is the line total (unitPrice × qty).
 */
async function priceBooksList(rawBooksList, fallbackRs = 349, deps = {}) {
  const lookup = deps.lookupBook || lookupBook;
  const items = [];
  const unmatched = [];
  const removed = [];
  for (const q of splitBookTitles(rawBooksList)) {
    const { title, qty } = parseQuantity(q);
    let hit = await lookup(title);
    // A taken-down page: never priced. Also counted as unmatched, so every
    // existing "no price" safeguard (no amount, held for a person) applies.
    if (hit && hit.removed) {
      removed.push(hit.title || title);
      hit = null;
    }
    const unitPrice = hit ? hit.price : fallbackRs;
    items.push(hit
      ? { query: q, title, qty, unitPrice, price: unitPrice * qty, matchedTitle: hit.title, matchedAuthor: hit.author || '', slug: hit.slug, matched: true }
      : { query: q, title, qty, unitPrice, price: unitPrice * qty, matchedTitle: title, matched: false });
    if (!hit) unmatched.push(title);
  }
  // Per-book "most copies per order" (utils/qty-limits): carried on the item
  // so a confirmed order over it is held for the owner (bot-order-request).
  if (items.some((i) => i.slug)) {
    let limits = {};
    try { limits = await (deps.limitMap || require('./qty-limits').limitMap)(); } catch { limits = {}; }
    for (const i of items) {
      const max = i.slug ? limits[String(i.slug).toLowerCase()] : undefined;
      if (Number(max) >= 1) i.maxQty = Number(max);
    }
  }
  const subtotalRs = items.reduce((s, i) => s + i.price, 0);
  // Free shipping from ₹499 — the website's COD rule; bot-order-request lifts
  // it for a prepaid order above ₹200 (utils/free-delivery).
  const shippingRs = subtotalRs >= 499 ? 0 : 40;
  const totalRs    = subtotalRs + shippingRs;
  return {
    items,
    subtotalRs,
    shippingRs,
    totalRs,
    totalPaise: Math.round(totalRs * 100),
    copies: items.reduce((s, i) => s + i.qty, 0),
    unmatched,
    removed,
  };
}

// ── Order covers ──────────────────────────────────────────────────────────
// A cover goes to the customer and the packing team, so it has to be this book.
// lookupBook is too loose for that: half the words is enough for a price guess,
// and "You Can Heal Your Body (Hindi)" came back as the English "You Can Heal
// Your Life". Here the main titles must hold the same words and the language
// must agree; no cover is better than the wrong one.
const COVER_LANGUAGES = new Set([
  'hindi', 'urdu', 'marathi', 'bengali', 'bangla', 'tamil', 'telugu', 'gujarati',
  'kannada', 'malayalam', 'punjabi', 'odia', 'assamese', 'sanskrit',
]);
const COVER_LOOKUP_TIMEOUT_MS = 3000;

/** The words of a title without its subtitle, author, tags or language. */
function coverIdentity(title) {
  const raw = String(title || '');
  const languages = [...new Set(normalize(raw).split(' ').filter((w) => COVER_LANGUAGES.has(w)))].sort();
  const main = raw
    .replace(/[([][^)\]]*[)\]]/g, ' ')
    .replace(/#\S+/g, ' ')
    .split(/\s*[:|—–]\s*|\s+-\s+|\s+by\s+/i)[0];
  const words = [...new Set(tokens(main).filter((w) => !COVER_LANGUAGES.has(w)))].sort();
  return words.length ? `${words.join(' ')}|${languages.join(' ')}` : '';
}

function isRealCover(url) {
  return !!url && !/cover-coming-soon|ChatGPT_Image/i.test(url);
}

/** The cover of exactly this book, or '' when the catalogue has no such book. */
async function findBookCover(rawTitle, deps = {}) {
  const wanted = coverIdentity(rawTitle);
  if (!wanted) return '';
  const customRows = await (deps.findCustomProducts || findCustomProducts)(rawTitle);
  const custom = (customRows || []).map((b) => ({ title: b.title, image: b.image_url }));
  const candidates = [...custom, ...(deps.staticBooks || getStaticCatalogue())];
  const hit = candidates.find((b) => isRealCover(b.image) && coverIdentity(b.title) === wanted);
  return hit ? hit.image : '';
}

// Adds the book's cover to each cart line. Best-effort, and bounded: a slow or
// failed lookup leaves the line without a cover and never holds up an order.
// Deliberately not the slug, which would start counting these lines in stock
// and bestseller figures.
async function withCovers(cart, deps = {}) {
  const find = deps.findBookCover || findBookCover;
  const timeoutMs = deps.timeoutMs || COVER_LOOKUP_TIMEOUT_MS;
  return Promise.all((cart || []).map(async (line) => {
    let timer;
    try {
      const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(''), timeoutMs); });
      const img = await Promise.race([find(line.title), expired]);
      return img ? { ...line, img } : line;
    } catch { return line; } finally { clearTimeout(timer); }
  }));
}

module.exports = { lookupBook, priceBooksList, splitBookTitles, parseQuantity, findBookCover, withCovers };

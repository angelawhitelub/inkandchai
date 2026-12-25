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
    // One entry per product, with the page address checkout uses. 2,700 books had
    // no address here, so an order for one could not be linked to its product.
    const { makeSlug } = require('./pricing');
    const seen = new Set();
    _static = raw.filter((b) => {
      const id = String(b.shopify_id || '');
      if (!id) return true;
      return seen.has(id) ? false : seen.add(id);
    }).map(b => ({
      title:  b.title || '',
      author: b.author || '',
      price:  parseFloat(b.price_inr || 0) || 0,
      image:  b.image_url || '',
      slug:   b.shopify_id ? makeSlug(b.title, b.shopify_id) : (String(b.url || '').match(/\/product\/([^/?#]+)/) || [])[1] || '',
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
    // The name alone as well: "Peer-e-Kamil by Umera Ahmed" missed the listing
    // that spells the author "Ahmad", and the other edition was priced.
    const core = mainWords(rawTitle).join(' ');
    const [rows, more] = await Promise.all([findCandidates(supabase, rawTitle),
      core && core !== normalize(rawTitle) ? findCandidates(supabase, core).catch(() => []) : []]);
    const have = new Set(rows.map((b) => b.slug));
    return [...rows, ...more.filter((b) => !have.has(b.slug))];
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

// ── Which listing is this? ─────────────────────────────────────────────────
// "Aabe Hayat" was priced as the ₹299 Urdu-script edition for a customer who
// had just bought the first book in Roman English (₹549), and the order kept
// the typed words with no product behind them (25 Dec 2026). A name now has to
// fit a listing in full; when it fits editions in different languages the
// customer is asked, and the order carries the listing itself.
const EDITION_WORDS = new Set(['roman', 'hinglish', 'english', 'hindi', 'urdu', 'marathi', 'bengali', 'bangla', 'tamil', 'telugu',
  'gujarati', 'kannada', 'malayalam', 'punjabi', 'odia', 'assamese', 'sanskrit', 'translation', 'translated', 'version',
  'paperback', 'hardcover', 'hardback', 'novel', 'edition', 'language', 'original']);
const LANGUAGES = ['hindi', 'urdu', 'marathi', 'bengali', 'bangla', 'tamil', 'telugu', 'gujarati', 'kannada', 'malayalam', 'punjabi', 'odia', 'assamese', 'sanskrit'];

/** 'roman', 'hindi', 'urdu', ... or '' (English, or not said). */
function editionOf(text) {
  const raw = String(text || '');
  const s = ` ${normalize(raw)} `;
  if (/ (roman|hinglish) /.test(s)) return 'roman';
  const lang = LANGUAGES.find((l) => s.includes(` ${l} `));
  if (lang) return lang === 'bangla' ? 'bengali' : lang;
  if (/[\u0600-\u06ff]/.test(raw)) return 'urdu';
  if (/[\u0900-\u097f]/.test(raw)) return 'hindi';
  return '';
}

/** A whole name with case, spacing and punctuation taken out, in any script. */
const nameKey = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const { near } = require('../../../public/js/book-search');

const coreTokens = (text) => tokens(text).filter((t) => !EDITION_WORDS.has(t) && !SET_WORDS.has(t));
/** A name without its brackets, tags, subtitle and author. */
const mainPart = (text) => String(text || '').replace(/[([][^)\]]*[)\]]/g, ' ').replace(/#\S+/g, ' ')
  .split(/\s*[:|—–]\s*|\s+-\s+|\s+by\s+/i).map((x) => x.trim()).find(Boolean) || '';
/** Its words with the language / edition / set words out; "Aab-E-Hayat Novel in Roman Urdu" -> aab e hayat. */
const mainWords = (text) => normalize(mainPart(text)).split(' ').filter((t) => t && !EDITION_WORDS.has(t) && !SET_WORDS.has(t) && !['in', 'the', 'a', 'an'].includes(t));
const letters = (list) => list.join('');

/** The same letters, give or take one typo (two in a long name). Numbers must agree. */
function sameLetters(a, b) {
  if (a === b) return true;
  const min = Math.min(a.length, b.length), max = min >= 12 ? 2 : min >= 7 ? 1 : 0;
  if (Math.abs(a.length - b.length) > max || !max || a.replace(/\D/g, '') !== b.replace(/\D/g, '')) return false;
  let row = Array.from({ length: b.length + 1 }, (_, k) => k);
  for (let x = 1; x <= a.length; x++) {
    const next = [x];
    for (let y = 1; y <= b.length; y++) next[y] = Math.min(next[y - 1] + 1, row[y] + 1, row[y - 1] + (a[x - 1] === b[y - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length] <= max;
}

const wordIn = (q, list) => list.includes(q) || (q.length >= 5 && list.some((t) => near(q, t)));

/**
 * How the typed name fits a listing, leaving out language and edition:
 * 2 = it is this book's whole name, 1 = every word is in it but the listing
 * says more ("The Secret" / "The Secret Path"), 0 = another book.
 */
function nameFit(raw, book) {
  const typedMain = mainWords(raw), titleMain = mainWords(book.title);
  if (!typedMain.length) return 0;
  // "Aabe Hayat", "Amar bail", "Cant hurt me": spaced or spelt differently.
  if (titleMain.length && letters(typedMain).length >= 4 && sameLetters(letters(typedMain), letters(titleMain))) return 2;
  const has = book._titleTokens || tokens(`${book.title} ${book.author}`);
  const typed = coreTokens(raw), main = coreTokens(mainPart(raw));
  const inTitle = coreTokens(mainPart(book.title));
  const whole = inTitle.length > 0 && inTitle.every((q) => wordIn(q, typed));
  const every = (list, test) => list.length > 0 && list.every(test);
  if (every(typed, (q) => has.includes(q)) || (main.length >= 2 && every(main, (q) => has.includes(q)))) return whole ? 2 : 1;
  // Misspelt words count only towards a whole name: "Namal" is not "Naval ...".
  return whole && main.length >= 2 && every(main, (q) => wordIn(q, has)) ? 2 : 0;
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
 * `sure`: the whole name fits this listing. `choices`: listings to ask the
 * customer about first (another language, or only a near match).
 * The price is the one checkout charges now; `soldOut` = nothing left to sell.
 * @returns {Promise<{title,author,image,price,slug,source,sure,choices?,soldOut?}|null>}
 */
async function lookupBook(rawTitle, deps = {}) {
  const hit = await matchBook(rawTitle, deps);
  if (!hit || hit.removed) return hit;
  const live = await livePrices([hit, ...(hit.choices || [])], deps);
  const now = (b) => { const l = live[String(b.slug).toLowerCase()]; return l ? { ...b, price: l.price, ...(l.soldOut ? { soldOut: true } : {}) } : b; };
  const out = now(hit);
  if (hit.choices) {
    const all = hit.choices.map(now);
    const left = all.filter((c) => !c.soldOut);
    if (left.length) return { ...out, ...left[0], soldOut: undefined, choices: left };
    out.soldOut = true;
    delete out.choices;
  }
  return out;
}

/** What checkout charges for these pages now (admin price edits, sold out). {} when it cannot be read. */
async function livePrices(books, deps) {
  try {
    const lines = [...new Set(books.map((b) => b.slug).filter(Boolean))].map((slug) => ({ slug, qty: 1 }));
    if (!lines.length) return {};
    if (deps.livePrices) return await deps.livePrices(lines);
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return {};
    const { resolveCartPrices } = require('./pricing');
    const { cart } = await resolveCartPrices(lines, createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY));
    return Object.fromEntries(cart.filter((i) => Number(i.price) > 0).map((i) => [String(i.slug).toLowerCase(), { price: Number(i.price), soldOut: !!i._sold_out }]));
  } catch (e) {
    console.error('[book-lookup] live prices:', e.message);
    return {};
  }
}

async function matchBook(rawTitle, deps = {}) {
  const qTokens = tokens(rawTitle);
  if (!qTokens.length) return null;

  const staticBooks = deps.staticBooks || getStaticCatalogue();
  const customRows = await (deps.findCustomProducts || findCustomProducts)(rawTitle);
  // The search reaches the whole imported catalogue, where a shared word or two
  // is common ("Mind Without Fear" for "Without Fear or Favour"). Quoting that
  // book's price would be wrong, so these rows must match most of the title.
  const customBooks = (customRows || []).map(customRowToBook)
    .filter((b) => b.title && b.price > 0 && (titleCoverage(qTokens, b) >= CUSTOM_MIN_COVERAGE || nameFit(rawTitle, b) > 0));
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
  // A listing as the customer and the order read it, at this week's price
  // (utils/weekly-price): the bot quotes and drafts what the website shows.
  const show = (b, extra) => ({ title: b.title, author: b.author, image: b.image, price: weeklyPrice(b.slug, b.price), slug: b.slug, source: b.source, ...extra });
  const top = (list) => list.reduce((a, b) => (a && scoreMatch(qTokens, a) >= scoreMatch(qTokens, b) ? a : b), null);
  const live = all.filter((b) => !isRemoved(b));
  const exact = live.find((b) => nameKey(b.title) === nameKey(rawTitle));
  if (exact) return show(exact, { sure: true });

  // Every live listing the name fits: a single book unless a set was asked for,
  // and the book of exactly that name before longer ones that contain it.
  const isSet = (b) => b._titleTokens.some((t) => SET_WORDS.has(t)) || / \+ /.test(b.title);
  const fits = live.filter((b) => !wantsSet || isSet(b)).map((b) => ({ b, fit: nameFit(rawTitle, b) })).filter((x) => x.fit);
  const singles = fits.filter((x) => !isSet(x.b));
  let pool = !wantsSet && singles.length ? singles : fits;
  const want = editionOf(rawTitle);
  const whole = pool.filter((x) => x.fit === 2);
  const asked = (x) => !!want && editionOf(x.b.title) === want;
  // "Sapiens in Hindi": the Hindi listing has a longer name than plain "Sapiens".
  if (!whole.some(asked) && pool.some(asked)) { pool = pool.filter(asked); whole.length = 0; }
  else if (whole.length) pool = whole;
  pool = pool.map((x) => x.b);
  if (pool.length) {
    const same = pool.filter((b) => editionOf(b.title) === want);
    const editions = [...new Set(pool.map((b) => editionOf(b.title)))];
    const ours = same.length ? same : !want && editions.length === 1 ? pool : [];
    if (ours.length && (whole.length || new Set(ours.map((b) => letters(mainWords(b.title)))).size === 1)) return show(top(ours), { sure: true });
    // Asked for no language and there is no plain edition, or for one we do not
    // list; or the name is only part of several longer ones.
    const choices = ours.length
      ? [...ours].sort((a, b) => a.title.length - b.title.length).slice(0, 4)
      : editions.map((e) => top(pool.filter((b) => editionOf(b.title) === e))).slice(0, 4);
    return show(top(ours.length ? ours : pool), { sure: false, choices: choices.map((b) => show(b)) });
  }
  if (!best || bestScore < minAcceptable) return null;
  // Only a near match. Half of the name itself has to be there, not just
  // "Roman", "Hindi" or "set" ("Namal (Roman English) set" got a finance set).
  const core = coreTokens(rawTitle);
  if (!core.length || core.filter((q) => best._titleTokens.includes(q)).length / core.length < 0.5) return null;
  return show(best, { sure: false, choices: [show(best)] });
}

/** Live listings close to a typed name, best first: suggestions for a person to pick from. */
async function similarBooks(rawTitle, limit = 8, deps = {}) {
  const qTokens = tokens(rawTitle);
  if (!qTokens.length) return [];
  const rows = await (deps.findCustomProducts || findCustomProducts)(rawTitle);
  const removed = await removedSlugs(deps);
  const want = editionOf(rawTitle);
  const seen = new Set();
  return [...(rows || []).map(customRowToBook), ...(deps.staticBooks || getStaticCatalogue())]
    .filter((b) => b.title && b.slug && b.price > 0 && !removed.has(String(b.slug).toLowerCase()) && !seen.has(b.slug) && seen.add(b.slug))
    .map((b) => ({ b, fit: nameFit(rawTitle, b), cover: titleCoverage(qTokens, b) }))
    .filter((x) => x.fit || x.cover >= 0.6)
    .map((x) => ({ b: x.b, score: x.fit * 2 + x.cover + (want && editionOf(x.b.title) === want ? 1.5 : 0) }))
    .sort((a, b) => b.score - a.score || a.b.title.length - b.b.title.length)
    .slice(0, limit)
    .map(({ b }) => ({ slug: b.slug, title: b.title, author: b.author || '', price: weeklyPrice(b.slug, b.price), img: b.image || '', source: b.source }));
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
  const asked = splitBookTitles(rawBooksList).map((q) => ({ q, ...parseQuantity(q) }));
  const hits = await Promise.all(asked.map((a) => lookup(a.title)));
  for (const [n, { q, title, qty }] of asked.entries()) {
    let hit = hits[n];
    // A taken-down page: never priced. Also counted as unmatched, so every
    // existing "no price" safeguard (no amount, held for a person) applies.
    if (hit && hit.removed) {
      removed.push(hit.title || title);
      hit = null;
    }
    const unitPrice = hit ? hit.price : fallbackRs;
    items.push(hit
      ? { query: q, title, qty, unitPrice, price: unitPrice * qty, matchedTitle: hit.title, matchedAuthor: hit.author || '', slug: hit.slug, matched: true,
        image: hit.image || '', sure: hit.sure !== false, ...(hit.soldOut ? { soldOut: true } : {}), ...(hit.choices && hit.choices.length ? { choices: hit.choices } : {}) }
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
    soldOut: items.filter((i) => i.soldOut).map((i) => i.matchedTitle),
  };
}

/** A listing's name without commas or line breaks, which separate books in a list. */
const plainName = (title) => String(title || '').replace(/\s*[,;\n•·]+\s*/g, ' ').replace(/\s+/g, ' ').trim();

/** The product fields of an order line, for a title that surely is this listing; else null. */
function listingFields(item) {
  if (!item || !item.matched || !item.slug || item.sure !== true || item.choices) return null;
  const page = `/product/${item.slug}/`;
  return { id: page, url: page, slug: item.slug, title: item.matchedTitle, author: item.matchedAuthor || '',
    ...(isRealCover(item.image) ? { img: item.image } : {}) };
}

/**
 * The customer's list with every surely matched title replaced by the
 * listing's own name ("Aabe Hayat Roman" -> "Aab-E-Hayat Novel in Roman Urdu
 * ..."), so the request, the payment link and the order all name the real
 * product. A name that would not read back as one title stays as typed.
 */
function listedBooks(raw, pricing) {
  const items = (pricing && pricing.items) || [];
  const typed = splitBookTitles(raw);
  if (!typed.length || items.length !== typed.length) return raw;
  return typed.map((q, i) => {
    const it = items[i];
    if (!listingFields(it)) return q;
    const name = plainName(it.matchedTitle);
    const back = parseQuantity(name);
    if (!name || back.qty !== 1 || back.title !== name || splitBookTitles(name).join() !== name) return q;
    return it.qty > 1 ? `${name} ×${it.qty}` : name;
  }).join(', ');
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
// Only the cover: the product itself is linked by listingFields, for a title
// that surely is that listing.
async function withCovers(cart, deps = {}) {
  const find = deps.findBookCover || findBookCover;
  const timeoutMs = deps.timeoutMs || COVER_LOOKUP_TIMEOUT_MS;
  return Promise.all((cart || []).map(async (line) => {
    if (line.img) return line;
    let timer;
    try {
      const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(''), timeoutMs); });
      const img = await Promise.race([find(line.title), expired]);
      return img ? { ...line, img } : line;
    } catch { return line; } finally { clearTimeout(timer); }
  }));
}

module.exports = { _staticForTest: () => getStaticCatalogue(), lookupBook, similarBooks, priceBooksList, listedBooks, listingFields, plainName, isRealCover, splitBookTitles, parseQuantity, findBookCover, withCovers };

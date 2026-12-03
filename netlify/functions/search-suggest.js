/**
 * Netlify Function: search-suggest
 * GET /.netlify/functions/search-suggest?q=atomic&limit=8
 *
 * Amazon-style autocomplete: given a query, return the top matching books
 * across BOTH the static catalogue (data/ALL_BOOKS.json, in-memory — zero
 * Supabase egress) AND custom_products (crossword / bookstohome / admin
 * listings). Debounced on the client + durably edge-cached here so repeated
 * prefixes don't keep hitting Supabase.
 *
 * Response: { results: [{ title, author, price, mrp, img, url }] }
 */

const path = require('path');
const { catalogueCategory } = require('./utils/catalogue-category');
const fs   = require('fs');
const { createClient } = require('@supabase/supabase-js');
const { makeSlug } = require('./utils/pricing');
const search = require('../../public/js/book-search');
const { findCandidates } = require('./utils/search-candidates');
const discovery = require('./utils/search-discovery');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

const { proxifySupabaseImage } = require('./utils/supabase-img');
const { deletedSlugSet } = require('./utils/deleted-products');
const { unsearchableSlugSet, notListedSlugSet } = require('./utils/search-hidden');

function absImg(u) {
  const s = String(u || '');
  if (!s) return '';
  if (s.startsWith('data:')) return s;
  // Supabase-hosted covers go through the Netlify /spimg proxy so suggestion
  // thumbnails don't burn Supabase Cached Egress per keystroke/pageview.
  if (s.startsWith('http')) return proxifySupabaseImage(s);
  return 'https://inkandchai.in' + (s.startsWith('/') ? s : '/' + s);
}
const norm = search.normalize;

// ── Static catalogue index (built once per cold start) ───────────────────────
let _catalog = null;
function getCatalog() {
  if (_catalog) return _catalog;
  const candidates = [
    path.join(__dirname, '..', '..', 'data', 'ALL_BOOKS.json'),
    path.join(process.cwd(), 'data', 'ALL_BOOKS.json'),
    path.join('/var/task', 'data', 'ALL_BOOKS.json'),
  ];
  let raw = null;
  for (const p of candidates) {
    try { raw = JSON.parse(fs.readFileSync(p, 'utf8')); break; } catch (e) { /* next */ }
  }
  _catalog = [];
  for (const b of (raw || [])) {
    const price = parseFloat(b.price_inr || 0) || 0;
    if (!b.title || price <= 0) continue;
    const slug = makeSlug(b.title || '', b.shopify_id || '').toLowerCase();
    if (!slug) continue;
    _catalog.push({
      slug, category: String(catalogueCategory(b)), isbn: String(b.isbn || ''),
      title: String(b.title).slice(0, 200),
      author: String(b.author || ''),
      price,
      mrp: parseFloat(b.original_price_inr || 0) || 0,
      img: absImg(b.image_url),
      url: `/product/${slug}/`,
      _hay: norm(`${b.title} ${b.author || ''}`),
    });
  }
  return _catalog;
}


exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'GET') return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: 'GET only' }) };

  const q = search.canonical(String((event.queryStringParameters || {}).q || '').slice(0,120));
  const limit = Math.min(12, Math.max(1, parseInt((event.queryStringParameters || {}).limit || '8', 10) || 8));
  const prefs = discovery.preferences(event.queryStringParameters || {});
  const personal = prefs.viewed.length || prefs.interests.length;

  const headers = {
    ...CORS,
    'Cache-Control': 'public, max-age=300',
    // Durable edge cache — a given query hits Supabase at most ~once/hour.
    'Netlify-CDN-Cache-Control': 'public, durable, s-maxage=3600, stale-while-revalidate=86400',
    // Purged the moment an admin save changes this (utils/purge-cache.js).
    'Netlify-Cache-Tag': 'products',
  };

  if (personal) { headers['Cache-Control'] = 'private, no-store'; headers['Netlify-CDN-Cache-Control'] = 'private, no-store'; }
  try {
    // Everything below used to run one after another: the hidden/deleted
    // lists, then discovery, then the custom_products search, ~0.9 s per
    // uncached keystroke (4 Dec 2026). They do not depend on each other, so the
    // database search starts at once and runs alongside the rest.
    const t0 = Date.now(), lap = {};
    const typed = q.length >= 2;
    const supabase = typed && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY
      ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY) : null;
    const customRows = supabase
      ? findCandidates(supabase, q).then(rows => { lap.db = Date.now() - t0; return { rows }; }, e => ({ error: e }))
      : Promise.resolve({ rows: [] });
    // Deleted books, plus the ones the owner hid from search (utils/search-hidden).
    const [gone, notListed] = await Promise.all([
      deletedSlugSet().then(unsearchableSlugSet),
      notListedSlugSet(),
    ]);
    lap.lists = Date.now() - t0;
    // Suggestions must answer even when discovery cannot: its lookups are
    // bounded, and this bounds the whole thing again.
    // "For you" and bestseller picks are browsing; a typed search is not.
    const notPicked = new Set([...gone, ...notListed]);
    const fallback = () => discovery.choose(getCatalog(), [], prefs, notPicked);
    const picks = await discovery.withTimeout(discovery.discover(getCatalog(), prefs, notPicked).catch(fallback), 6000, null) || fallback();
    lap.discover = Date.now() - t0;
    const clean = r => ({title:r.title,author:r.author,price:r.price,mrp:r.mrp>r.price?r.mrp:0,img:r.img,url:r.url});
    const sections = Object.fromEntries(Object.entries(picks).map(([k,v])=>[k,v.map(clean)]));
    if(q.length < 2)return {statusCode:200,headers,body:JSON.stringify({results:[],matched_count:null,...sections})};
    // 1) Static catalogue (in-memory, no egress)
    const scored = [];
    let complete = true;
    for (const b of getCatalog()) {
      const s = search.score(b, q);
      if (s > 0) scored.push({ ...b, _score: s });
    }

    // 2) custom_products (Supabase) — title match, capped
    if (supabase) {
      try {
        {
          const found = await customRows;
          if (found.error) throw found.error;
          const data = found.rows;
          for (const r of (data || [])) {
            const price = parseFloat(r.price_inr || 0) || 0;
            if (!r.title || price <= 0) continue;
            const hay = norm(`${r.title} ${r.author || ''}`);
            scored.push({
              title: String(r.title).slice(0, 200),
              author: String(r.author || ''),
              price,
              mrp: parseFloat(r.original_price_inr || 0) || 0,
              img: absImg(r.image_url),
              url: `/product/${r.slug}/`,
              _score: search.score(r, q),
            });
          }
        }
      } catch (e) { complete = false; console.warn('search-suggest custom_products:', e.message); }
    }

    // Rank, de-dupe by url, drop pages taken down in admin (the baked
    // catalogue still lists them until the next regeneration), take top N
    const seen = new Set();
    const slugOf = (url) => url.replace(/^\/product\//, '').replace(/\/$/, '').toLowerCase();
    const ranked = scored
      .filter(r => r._score > 0)
      .sort((a, b) => b._score - a._score || picks.bestsellers.some(r=>r.url===b.url)-picks.bestsellers.some(r=>r.url===a.url))
      .filter(r => { if (seen.has(r.url) || gone.has(slugOf(r.url))) return false; seen.add(r.url); return true; });
    lap.total = Date.now() - t0;
    // Server-Timing: milliseconds from the start of the request to each step finishing.
    headers['Server-Timing'] = Object.entries(lap).map(([k, v]) => `${k};dur=${v}`).join(', ');
    const results = ranked.slice(0, limit)
      .map(({ title, author, price, mrp, img, url }) => ({ title, author, price, mrp: mrp > price ? mrp : 0, img, url }));

    return { statusCode: 200, headers, body: JSON.stringify({ results, matched_count:complete?ranked.length:null, partial:!complete, ...sections }) };
  } catch (err) {
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ results: [], warning: err.message }) };
  }
};

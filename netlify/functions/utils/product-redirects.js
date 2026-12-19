'use strict';

/**
 * Product addresses that send the visitor to another page (owner, 20 Dec 2026),
 * set in the admin product editor: this book's page → another page, or an old or
 * wrong address → this book. Kept by utils/doc-list (KV `catalog:product-redirects`).
 *
 *   { from: 'old-slug', to: '/product/new-slug/', title, live, updated_at }
 *   live: `from` was a book on sale when saved, so its cards are hidden too.
 *
 * The Worker answers before the page is read: a 301, so Google moves the old
 * page's ranking to the new one, and no-store, so a browser does not remember it
 * and removing a redirect works at once. Redirected books leave the Google feeds
 * and the sitemap: Merchant Center disapproves an item whose link shows another.
 *
 * Only pages of this site can be a target.
 */
const { docList } = require('./doc-list');
const { normSlug } = require('./product-id');

const KEY = 'product-redirects';
const SITE = 'https://inkandchai.in';
const MAX_ITEMS = 5000;
const MAX_HOPS = 10;
const TTL_MS = 60000;
const OWN_HOST = /^(www\.)?inkandchai\.in$/i;
const NOT_A_PAGE = /^\/(admin|m|pick|wp-json|spimg|\.netlify|cdn-cgi)(\/|$)/i;

const slugOfPath = (path) => {
  const m = String(path || '').match(/^\/product\/([^/?#]+)/i);
  if (!m) return '';
  try { return normSlug(decodeURIComponent(m[1])); } catch { return normSlug(m[1]); }
};
const productPath = (slug) => `/product/${encodeURIComponent(slug)}/`;

/** A pasted link, a path or a bare slug → URL on this site, or null when it is not one. */
function ownUrl(value) {
  let v = String(value || '').trim();
  if (!v || /\s/.test(v) || v.length > 1000) return null;
  if (/^(www\.)?inkandchai\.in(\/|$)/i.test(v)) v = `https://${v}`;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(v) && !v.startsWith('/')) {
    if (/[/?#]/.test(v)) v = `/${v}`;            // product/some-book/
    else v = `/product/${v}/`;                   // some-book
  }
  let u;
  try { u = new URL(v, SITE); } catch { return null; }
  return /^https?:$/.test(u.protocol) && OWN_HOST.test(u.hostname) && !u.port ? u : null;
}

/** The address to redirect: { slug } or { error }. Only product addresses. */
function cleanFrom(value) {
  const u = ownUrl(value);
  const slug = u ? slugOfPath(u.pathname) : '';
  return slug ? { slug } : { error: 'Paste a product address of this website, like https://inkandchai.in/product/old-book/' };
}

/** Where it goes: { to } or { error }. Ad and tracking codes in a pasted product link are dropped. */
function cleanTo(value) {
  const u = ownUrl(value);
  if (!u) return { error: 'Paste an address of this website, like https://inkandchai.in/product/new-book/' };
  const book = u.pathname.match(/^\/product\/([^/]+)/i);
  if (book) {
    // As written, not lower-cased: one page folder has capitals.
    try { return { to: productPath(decodeURIComponent(book[1])) }; } catch { return { to: `/product/${book[1]}/` }; }
  }
  if (NOT_A_PAGE.test(u.pathname)) return { error: 'That is not a page customers can open.' };
  return { to: u.pathname + u.search };
}

function shape(doc) {
  const items = doc && Array.isArray(doc.items) ? doc.items : [];
  return items
    .map((i) => ({ ...i, from: normSlug(i && i.from), to: String((i && i.to) || ''), live: !!(i && i.live) }))
    .filter((i) => i.from && /^\/(?![/\\])/.test(i.to));
}
const list = docList(KEY, shape);

const toMap = (items) => Object.fromEntries(items.map((i) => [i.from, i]));
let cache = null;
let at = 0;

/** { from: item }, cached a minute per isolate; a failed read keeps the last good map. */
async function redirectMap() {
  if (cache && Date.now() - at < TTL_MS) return cache;
  try { cache = toMap(await list.readMirror()); } catch (e) {
    console.warn('[product-redirects] read failed:', e.message);
    cache = cache || {};
  }
  at = Date.now();
  return cache;
}

/** Follows the chain so a visitor makes one jump. Null when it is not redirected, or goes in a circle. */
function finalTarget(map, slug) {
  let s = normSlug(slug);
  const seen = new Set();
  let to = null;
  while (s && Object.hasOwn(map, s)) {
    if (seen.has(s) || seen.size >= MAX_HOPS) return null;
    seen.add(s);
    to = map[s].to;
    s = slugOfPath(to);
  }
  return to;
}

/** Saves one redirect; an empty `to` removes it. Returns the new list. */
async function setRedirect(from, to, { title = '', live = false } = {}) {
  const s = normSlug(from);
  if (!s) throw new Error('Missing product address');
  const items = await list.update((all) => {
    const prev = all.find((i) => i.from === s);
    const rest = all.filter((i) => i.from !== s);
    if (!to) return rest;
    const next = [{ from: s, to, title: String(title || (prev && prev.title) || '').slice(0, 200), live: live === true, updated_at: new Date().toISOString() }, ...rest];
    if (finalTarget(toMap(next), s) === null) {
      throw Object.assign(new Error('That would go round in a circle: the page you picked already leads back to this one.'), { status: 400 });
    }
    if (next.length > MAX_ITEMS) throw Object.assign(new Error(`At most ${MAX_ITEMS} redirects.`), { status: 400 });
    return next;
  });
  cache = toMap(items);
  at = Date.now();
  return items;
}

/** The full Location for this request's product address, or null. The visitor's own query (ad click ids) is kept. */
async function locationFor(url) {
  const m = url.pathname.match(/^\/product\/[^/]+(?:\/(?:index\.html)?)?$/);
  const slug = m ? slugOfPath(url.pathname) : '';
  if (!slug) return null;
  const to = finalTarget(await redirectMap(), slug);
  if (!to) return null;
  const out = new URL(to, url.origin);
  for (const [k, v] of url.searchParams) if (!out.searchParams.has(k)) out.searchParams.append(k, v);
  return out.toString();
}

/** Books whose cards should go (they were on sale when redirected). */
async function hiddenSlugs() {
  return Object.values(await redirectMap()).filter((i) => i.live).map((i) => i.from);
}

function dropBlocks(xml, block, link, slugs) {
  let removed = 0;
  const out = String(xml).replace(block, (item) => {
    const m = link.exec(item);
    if (!m || !slugs.has(slugOfPath(`/product/${m[1]}/`))) return item;
    removed += 1;
    return '';
  });
  return { xml: removed ? out : String(xml), removed };
}
const dropFromFeed = (xml, slugs) => dropBlocks(xml, /[ \t]*<item>[\s\S]*?<\/item>\n?/g, /<(?:g:)?link>[^<]*?\/product\/([^/<?]+)/, slugs);
const dropFromSitemap = (xml, slugs) => dropBlocks(xml, /[ \t]*<url>[\s\S]*?<\/url>\n?/g, /<loc>[^<]*?\/product\/([^/<?]+)/, slugs);

function _reset() { cache = null; at = 0; }

module.exports = {
  KEY, cleanFrom, cleanTo, slugOfPath, productPath, readList: list.readList, redirectMap, finalTarget,
  setRedirect, locationFor, hiddenSlugs, dropFromFeed, dropFromSitemap, _reset,
};

/**
 * Cover images for the pick app's shelf (owner, 30 Nov 2026: "cover page
 * images will help"). Shelf entries hold only a title, so covers are found by
 * title and cached in KV catalog `warehouse:covers` { items: { <norm title>:
 * { img, at } } }:
 *   1. the catalogue: custom_products.title exactly -> image_url;
 *   2. the same book under a slightly different title (book-lookup
 *      findBookCover: same normalised identity, real covers only);
 *   3. otherwise a recent order's cart line with that title (its `img`, the
 *      cover the shopper saw) -- shelf titles come from order lines.
 * A title with no cover anywhere is remembered as '' for MISS_RETRY_MS.
 */
const { norm } = require('./warehouse-pick');
const { coverUrl } = require('./order-cover');

const KEY = 'warehouse:covers:v2';   // v2: misses from before the findBookCover step are retried
const MISS_RETRY_MS = 24 * 3600e3;
const ORDER_DAYS = 60;

async function coverMap(titles, { supabase, store, now = Date.now(), ...deps }) {
  const cache = ((await store.get(KEY, { type: 'json' }).catch(() => null)) || {}).items || {};
  const want = new Map();
  for (const t of titles || []) {
    const k = norm(t);
    if (!k) continue;
    const c = cache[k];
    if (c && (c.img || now - Date.parse(c.at || 0) < MISS_RETRY_MS)) continue;
    want.set(k, t);
  }
  let changed = false;
  if (want.size) {
    const list = [...want.values()];
    for (let i = 0; i < list.length; i += 60) {
      const { data } = await supabase.from('custom_products').select('title,image_url').in('title', list.slice(i, i + 60));
      for (const r of data || []) {
        const k = norm(r.title);
        const img = coverUrl({ img: r.image_url });
        if (want.has(k) && img) { cache[k] = { img, at: new Date(now).toISOString() }; want.delete(k); changed = true; }
      }
    }
  }
  // Same book under a slightly different title (book-lookup findBookCover: same
  // normalised identity, real covers only; a box set never covers a single).
  if (want.size) {
    const find = deps.findBookCover || require('./book-lookup').findBookCover;
    for (const [k, title] of [...want.entries()].slice(0, 40)) {
      const img = coverUrl({ img: await find(title).catch(() => '') });
      if (img) { cache[k] = { img, at: new Date(now).toISOString() }; want.delete(k); changed = true; }
    }
  }
  if (want.size) {
    const since = new Date(now - ORDER_DAYS * 86400e3).toISOString();
    for (let from = 0; from < 6000 && want.size; from += 1000) {
      const { data, error } = await supabase.from('orders').select('cart_items').gte('created_at', since)
        .order('created_at', { ascending: false }).range(from, from + 999);
      if (error || !data || !data.length) break;
      for (const o of data) {
        for (const it of Array.isArray(o.cart_items) ? o.cart_items : []) {
          const k = norm(it && (it.title || it.name));
          if (!want.has(k)) continue;
          const img = coverUrl(it);
          if (img) { cache[k] = { img, at: new Date(now).toISOString() }; want.delete(k); changed = true; }
        }
      }
      if (data.length < 1000) break;
    }
  }
  for (const k of want.keys()) { cache[k] = { img: '', at: new Date(now).toISOString() }; changed = true; }
  if (changed) await store.setJSON(KEY, { items: cache, updated_at: new Date(now).toISOString() }).catch(() => {});
  const out = {};
  for (const t of titles || []) { const c = cache[norm(t)]; if (c && c.img) out[t] = c.img; }
  return out;
}

module.exports = { coverMap, KEY };

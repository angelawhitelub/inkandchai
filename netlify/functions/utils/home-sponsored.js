'use strict';
/**
 * Sponsored strip at the very top of the homepage, above the carousel.
 *
 * Owner, 4 Dec 2026: "sponsor peer e kamil, aab e hayat in roman english on
 * top of home page". The Banner Studio cannot do this: its slides join the
 * carousel AFTER the built-in ones and rotate away, so a fixed strip above the
 * carousel is the only "top of the page" that stays on top.
 *
 * To sponsor something else, change SPONSORED below (or empty `slugs` to take
 * the strip down; the homepage then shows nothing extra).
 *
 * Prices come from the till (utils/pricing resolveCartPrices: admin price plus
 * the weekly swing), so the strip never shows a price checkout will not charge.
 * A sold-out, taken-down or hidden book is left out, and if none is left the
 * strip is not drawn at all.
 */

const SPONSORED = {
  eyebrow: 'Sponsored',
  title: 'Umera Ahmed, in Roman English',
  sub: 'Peer-e-Kamil and Aab-e-Hayat in Urdu written in English letters. Read them on their own or get both together.',
  slugs: [
    'peer-e-kamil-in-roman-english-by-umera-ahmad',
    'aab-e-hayat-novel-in-roman-urdu-roman-english-by-umera-ahmad',
    'peer-e-kamil-aab-e-hayat-by-umera-ahmed-roman-urdu-roman-english-edition-combo-o',
  ],
  // Card names: the catalogue titles run to 150 characters of marketplace
  // keywords and looked bad on phones; owner, 4 Dec: keep the relevant part,
  // "in Roman English (Roman Urdu)".
  names: {
    'peer-e-kamil-in-roman-english-by-umera-ahmad': 'Peer-e-Kamil in Roman English (Roman Urdu)',
    'aab-e-hayat-novel-in-roman-urdu-roman-english-by-umera-ahmad': 'Aab-e-Hayat in Roman English (Roman Urdu)',
    'peer-e-kamil-aab-e-hayat-by-umera-ahmed-roman-urdu-roman-english-edition-combo-o': 'Peer-e-Kamil & Aab-e-Hayat Combo in Roman English (Roman Urdu)',
  },
};

function moneyText(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? `₹ ${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}` : '';
}

/**
 * deps: { products(slugs) -> rows of custom_products, price(slugs) -> resolveCartPrices().cart,
 *         hidden() -> Set of slugs not to list, img(url) -> url }
 * Returns null when nothing can be shown.
 */
async function buildSponsored(deps, config = SPONSORED) {
  const slugs = (config.slugs || []).map((s) => String(s).toLowerCase());
  if (!slugs.length) return null;

  const [rows, priced, hidden] = await Promise.all([
    deps.products(slugs),
    deps.price(slugs),
    deps.hidden ? deps.hidden().catch(() => new Set()) : new Set(),
  ]);
  const bySlug = new Map((rows || []).filter((r) => r && r.is_active !== false)
    .map((r) => [String(r.slug).toLowerCase(), r]));
  const till = new Map((priced || []).map((i) => [String(i.slug).toLowerCase(), i]));

  const books = [];
  for (const slug of slugs) {
    const row = bySlug.get(slug);
    const item = till.get(slug);
    if (!row || !item || hidden.has(slug)) continue;
    if (item._sold_out || item._removed || !(Number(item.price) > 0)) continue;
    const price = Number(item.price);
    const mrp = Number(row.original_price_inr);
    books.push({
      slug,
      url: `/product/${slug}/`,
      t: (config.names && config.names[slug]) || row.title || '',
      a: row.author || 'Umera Ahmed',
      p: moneyText(price),
      op: mrp > price ? moneyText(mrp) : '',
      img: deps.img ? deps.img(row.image_url || '') : (row.image_url || ''),
      no_cod: item._no_cod === true,
    });
  }
  if (!books.length) return null;
  return { eyebrow: config.eyebrow, title: config.title, sub: config.sub, books };
}

module.exports = { SPONSORED, buildSponsored, moneyText };

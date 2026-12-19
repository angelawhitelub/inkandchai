'use strict';

/**
 * Admin "Copy Listing" (owner, 19 Dec 2026): a clone of one listing with its own
 * product ID. create-product-listing makes the page; this carries over what is
 * kept outside custom_products, so the clone sells by the same rules: a book
 * with COD off, a delivery limit or a blocked country must not lose that by
 * being copied.
 *
 * Not copied, on purpose: ISBN (two listings with one GTIN in Merchant Center),
 * the stock count (one shelf of books would be counted twice), coupons, reviews,
 * the "read sample" PDF (its file belongs to one slug), hidden-from-search and
 * Pay Later, which are choices about the original page.
 */
const { normSlug } = require('./product-id');
const { handlingDays } = require('./product-settings');
const qtyLimits = require('./qty-limits');
const noReturns = require('./no-returns');
const countryBlocks = require('./country-blocks');

// Whole rows keyed by slug: [table, what the admin calls it].
const TABLES = [
  ['product_aplus_content', 'A+ content'],
  ['product_shipping_rules', 'delivery exclusions'],
  ['product_cod_rules', 'COD off'],
  ['product_free_delivery', 'free delivery'],
  ['product_marketplace_links', 'Amazon / Flipkart links'],
];

async function rowOf(db, table, slug) {
  // Older rows keep an upper-case suffix, so match without case (slugs hold no % or _).
  const { data, error } = await db.from(table).select('*').ilike('slug', slug).limit(1);
  if (error) throw new Error(error.message);
  return (data && data[0]) || null;
}
async function save(db, table, row) {
  const { error } = await db.from(table).upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: 'slug' });
  if (error) throw new Error(error.message);
}

/**
 * Copies the settings of `from` to the new slug `to`. Never throws: the listing
 * exists by now, so what could not be copied is named for the admin to set.
 * → { copied: ['COD off'], failed: [] }
 */
async function copySettings(db, from, to, { title = '' } = {}) {
  const src = normSlug(from);
  const dst = normSlug(to);
  if (!src || !dst || src === dst) return { copied: [], failed: [] };
  const steps = [
    ...TABLES.map(([table, label]) => [label, async () => {
      const row = await rowOf(db, table, src);
      if (!row) return false;
      await save(db, table, { ...row, slug: dst });
      return true;
    }]),
    ['handling time', async () => {
      // Only the days: the price and MRP are the clone's own, in custom_products.
      const row = await rowOf(db, 'product_settings', src);
      const days = handlingDays(row && row.handling_days);
      if (days === null) return false;
      await save(db, 'product_settings', { slug: dst, handling_days: days });
      return true;
    }],
    ['most copies per order', async () => {
      const hit = (await qtyLimits.readLimits()).find((i) => i.slug === src);
      if (!hit) return false;
      await qtyLimits.setLimit(dst, hit.max, { title });
      return true;
    }],
    ['no returns', async () => {
      const hit = (await noReturns.readList()).find((i) => i.slug === src);
      if (!hit) return false;
      await noReturns.setNoReturns(dst, true, { title, allOrders: hit.all_orders === true, titleMatch: hit.title_match || '', noReplacements: hit.no_replacements === true });
      return true;
    }],
    ['blocked countries', async () => {
      const hit = (await countryBlocks.readList()).find((i) => i.slug === src);
      if (!hit) return false;
      await countryBlocks.setBlocks(dst, { countries: hit.countries, outsideIndia: hit.outside_india, title });
      return true;
    }],
  ];
  const copied = [];
  const failed = [];
  const done = await Promise.all(steps.map(async ([label, run]) => {
    try { return [label, await run(), null]; } catch (e) { return [label, false, e]; }
  }));
  for (const [label, ok, err] of done) {
    if (err) { failed.push(label); console.error(`[clone-settings] ${src} → ${dst}: ${label}: ${err.message}`); } else if (ok) copied.push(label);
  }
  return { copied, failed };
}

module.exports = { copySettings, TABLES };

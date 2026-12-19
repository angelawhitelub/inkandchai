const { createClient } = require('@supabase/supabase-js');
const { purgeCacheTags } = require('./utils/purge-cache');
const { requireAdmin } = require('./utils/admin-auth');
const { cleanSalesSlug } = require('./utils/lifetime-sales');
const { productId } = require('./utils/product-id');
const { copySettings } = require('./utils/clone-settings');
const redirected = require('./utils/redirected-slugs');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
  'Content-Type': 'application/json',
};

function cleanText(value, max = 1000) {
  const text = String(value || '').replace(/\r\n/g, '\n').trim();
  return text ? text.slice(0, max) : null;
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

// Counted quantities (page count, gram weight). An empty box means "not known"
// and must stay null rather than becoming 0 — a product page that prints
// "Pages: 0" is worse than one that prints no page count at all.
function counted(value, max) {
  const raw = String(value === undefined || value === null ? '' : value).trim();
  if (!raw) return null;
  const n = Number(raw.replace(/[^0-9]/g, ''));
  if (!Number.isFinite(n) || n <= 0 || n > max) return null;
  return Math.round(n);
}

function money(value, required = false) {
  const n = Number(String(value || '').replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || n <= 0) {
    if (required) throw new Error('Enter a valid product price.');
    return null;
  }
  return n.toFixed(2);
}

// The extension has to follow the real MIME: these handlers accept any
// `data:image/*`, so an AVIF used to be stored as ".jpg" while carrying
// contentType image/avif.
const MIME_EXTENSIONS = {
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/jpeg': 'jpg',
};

function extensionFromMime(mime) {
  return MIME_EXTENSIONS[String(mime || '').toLowerCase()] || 'jpg';
}

function slugWithSuffix(baseSlug, sequence) {
  if (sequence <= 1) return baseSlug.slice(0, 80);
  const suffix = `-${sequence}`;
  return `${baseSlug.slice(0, 80 - suffix.length).replace(/-+$/g, '')}${suffix}`;
}

// Creating two listings whose titles slug the same used to silently overwrite
// the first one — the upsert below keys on slug, so the second save replaced
// the price, description and images of a live product. Creation now takes the
// next free -2/-3 slug instead; edits still address their listing directly.
async function nextAvailableSlug(supabase, baseSlug) {
  // Search by the start every candidate shares. A long title's -2 is cut to fit
  // 80 characters ("…-stor-2"), so searching by the whole base never found it
  // and a third copy was saved over the second (19 Dec 2026).
  const start = `${baseSlug.slice(0, 74).replace(/-+$/g, '')}%`;
  const [{ data, error }, gone] = await Promise.all([
    supabase.from('custom_products').select('slug').like('slug', start).limit(1000),
    supabase.from('deleted_products').select('slug').ilike('slug', start).limit(1000),
  ]);
  if (error) throw error;

  const occupied = new Set((data || []).map(row => String(row.slug || '').toLowerCase()));
  // A catalogue book's baked page would be shown instead of the new listing, and
  // a page deleted in the admin answers 410 whatever is saved under its address.
  const catalogue = require('./utils/pricing').getCatalogIndex() || {};
  // Asked from the table: the published copy can miss a page deleted a minute ago.
  const D = require('./utils/deleted-products');
  const deleted = gone.error ? await D.deletedSlugSet() : new Set((gone.data || []).map((r) => D.normSlug(r.slug)));
  // Addresses the admin sends elsewhere (utils/product-redirects).
  const ownRedirects = new Set((await require('./utils/product-redirects').readList().catch(() => [])).map((i) => i.from));
  for (let sequence = 1; sequence <= 1001; sequence += 1) {
    const candidate = slugWithSuffix(baseSlug, sequence);
    if (!occupied.has(candidate) && !Object.hasOwn(catalogue, candidate) && !deleted.has(candidate) && !redirected.has(candidate) && !ownRedirects.has(candidate)) return candidate;
  }
  throw new Error('Could not allocate a unique product URL. Please use a more specific title.');
}

async function uploadImageIfPossible(supabase, slug, imageDataUrl) {
  const image = String(imageDataUrl || '');
  if (!image.startsWith('data:image/')) return cleanText(image, 4000);

  const match = image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) return image;

  const mime = match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 4 * 1024 * 1024) {
    throw new Error('Image is too large. Please upload a cover below 4 MB.');
  }

  const bucket = 'product-images';
  const ext = extensionFromMime(mime);
  const filePath = `custom/${slug}-${Date.now()}.${ext}`;

  try {
    await supabase.storage.createBucket(bucket, { public: true }).catch(() => {});
    const { error } = await supabase.storage
      .from(bucket)
      .upload(filePath, buffer, { contentType: mime, upsert: true });
    if (error) throw error;
    const { data } = supabase.storage.from(bucket).getPublicUrl(filePath);
    if (data?.publicUrl) return data.publicUrl;
  } catch (err) {
    console.warn('product image storage upload failed, falling back to inline image:', err.message);
  }

  return image;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  const _adminBlock = requireAdmin(event, CORS); if (_adminBlock) return _adminBlock;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: 'SUPABASE_URL and SUPABASE_SERVICE_KEY are required.' }) };
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  try {
    const title = cleanText(body.title, 220);
    if (!title) throw new Error('Product title is required.');
    const createOnly = body.mode === 'create';
    const baseSlug = slugify(createOnly ? title : (body.slug || title));
    if (!baseSlug) throw new Error('Could not create a product URL slug.');

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const productSlug = createOnly ? await nextAvailableSlug(supabase, baseSlug) : baseSlug;
    const imageUrl = await uploadImageIfPossible(supabase, productSlug, body.image_data_url || body.image_url);

    // Extra product images (back cover, spreads…) → gallery_images (array of URLs).
    // Accept an array, upload any data URLs, keep plain URLs as-is. Cap at 8.
    let galleryImages;
    if (Array.isArray(body.gallery_images)) {
      galleryImages = [];
      for (const g of body.gallery_images.slice(0, 8)) {
        const u = await uploadImageIfPossible(supabase, `${productSlug}-g`, g);
        if (u) galleryImages.push(u);
      }
    }

    const payload = {
      slug: productSlug,
      title,
      author: cleanText(body.author, 140),
      category: cleanText(body.category, 140) || 'Books',
      description: cleanText(body.description, 5000) || `Buy ${title} online at Ink & Chai. Fast pan-India delivery, COD and prepaid payment available.`,
      price_inr: money(body.price_inr, true),
      original_price_inr: money(body.original_price_inr, false),
      image_url: imageUrl,
      publisher: cleanText(body.publisher, 160),
      isbn: cleanText(body.isbn, 80),
      seo_title: cleanText(body.seo_title, 220) || `${title} | Buy Online in India | Ink & Chai`,
      meta_description: cleanText(body.meta_description, 300),
      tags: cleanText(body.tags, 700),
      is_active: body.is_active !== false,
      updated_at: new Date().toISOString(),
    };
    // "About the author" copy. Omitted (undefined) preserves whatever is
    // stored; an explicit empty string clears the section.
    if (body.author_bio !== undefined) payload.author_bio = cleanText(body.author_bio, 5000);
    // Binding and language. Both were hard-coded as Paperback/English on the
    // product page, which is wrong for the Hindi editions and for the handful
    // of hardbacks. Omitted preserves what is stored; empty falls back to the
    // store default at render time rather than printing a blank row.
    if (body.format !== undefined) payload.format = cleanText(body.format, 60);
    if (body.language !== undefined) payload.language = cleanText(body.language, 60);
    // "Other details": the physical facts of this copy. Same omitted/empty
    // contract as format and language — undefined preserves what is stored, an
    // explicit empty value clears the row from the Details table.
    if (body.pages !== undefined) payload.pages = counted(body.pages, 20000);
    if (body.weight_grams !== undefined) payload.weight_grams = counted(body.weight_grams, 50000);
    if (body.dimensions !== undefined) payload.dimensions = cleanText(body.dimensions, 80);
    if (body.edition !== undefined) payload.edition = cleanText(body.edition, 80);
    if (body.published_on !== undefined) payload.published_on = cleanText(body.published_on, 40);
    if (body.reading_age !== undefined) payload.reading_age = cleanText(body.reading_age, 40);
    // Duplicated listing: the "🔥 N sold" line counts the original's sales too
    // (lifetime-sales-scheduled). Omitted preserves; '' or null clears.
    if (body.sales_from_slug !== undefined) {
      const from = cleanSalesSlug(body.sales_from_slug);
      payload.sales_from_slug = from && from !== productSlug.toLowerCase() ? from : null;
    }
    // Preserve an existing gallery when this update only changes listing data.
    // Supplying an explicit array (including []) still replaces/clears it.
    if (galleryImages !== undefined) payload.gallery_images = galleryImages;

    // A new listing is only ever inserted: if two creates pick the same slug at
    // the same moment, the second fails instead of replacing the first.
    const save = (row) => (createOnly
      ? supabase.from('custom_products').insert(row)
      : supabase.from('custom_products').upsert(row, { onConflict: 'slug' })).select().single();
    let { data, error } = await save(payload);
    // Resilience: these columns were added after the table shipped, so a
    // database that hasn't had the migration run yet rejects the whole upsert.
    // Rather than fail the save — losing the price and description edits with
    // it — drop whichever column the error names and retry, then say so.
    const OPTIONAL_COLUMNS = [
      { key: 'author_bio', fix: 'run sql/custom_products_author_bio.sql' },
      { key: 'format', fix: 'run sql/custom_products_format_language.sql' },
      { key: 'language', fix: 'run sql/custom_products_format_language.sql' },
      { key: 'pages', fix: 'run sql/custom_products_book_details.sql' },
      { key: 'dimensions', fix: 'run sql/custom_products_book_details.sql' },
      { key: 'weight_grams', fix: 'run sql/custom_products_book_details.sql' },
      { key: 'edition', fix: 'run sql/custom_products_book_details.sql' },
      { key: 'published_on', fix: 'run sql/custom_products_book_details.sql' },
      { key: 'reading_age', fix: 'run sql/custom_products_book_details.sql' },
      { key: 'sales_from_slug', fix: 'run sql/custom_products_sales_from_slug.sql' },
    ];
    const dropped = [];
    let retryPayload = payload;
    for (let attempt = 0; attempt < OPTIONAL_COLUMNS.length && error; attempt++) {
      const missing = OPTIONAL_COLUMNS.find(c => c.key in retryPayload
        && new RegExp(`\\b${c.key}\\b`, 'i').test(error.message || ''));
      if (!missing) break;
      const { [missing.key]: _drop, ...without } = retryPayload;
      retryPayload = without;
      dropped.push(missing);
      ({ data, error } = await save(retryPayload));
    }
    if (error && createOnly && error.code === '23505') throw new Error('Another listing just took that page address. Nothing was saved, please try again.');
    if (error) throw error;
    // "Copy Listing": the original's selling rules and A+ content come along.
    const settings = createOnly && body.copy_settings_from
      ? await copySettings(supabase, body.copy_settings_from, data.slug, { title }) : undefined;
    // Once the price has been saved, the override row holds a copy of the cover,
    // and the shop cards read that copy. Changing the cover here (★ in the
    // product editor) has to move it as well, or the cards keep the old one.
    if (!createOnly && data.image_url) {
      const { error: coverError } = await supabase.from('product_overrides')
        .update({ image_url: data.image_url })
        .eq('slug', data.slug.toLowerCase())
        .not('image_url', 'is', null)
        .neq('image_url', data.image_url);
      if (coverError) throw new Error(`The product page was saved, but the shop cards still show the old cover. Please save again. (${coverError.message})`);
    }
    // A custom listing is part of the same edge-cached storefront feed, so its
    // saves have to invalidate it too — otherwise the panel shows the new price
    // and the shop shows the old one.
    await purgeCacheTags(['product-overrides']);
    if (dropped.length) {
      const fixes = [...new Set(dropped.map(d => d.fix))].join(' and ');
      return {
        statusCode: 200,
        headers: CORS,
        body: JSON.stringify({
          success: true,
          product: data,
          url: `/product/${data.slug}/`,
          product_id: productId(data.slug),
          settings,
          warning: `Saved, but ${dropped.map(d => d.key).join(', ')} ${dropped.length > 1 ? 'were' : 'was'} ignored — ${fixes} to enable ${dropped.length > 1 ? 'them' : 'it'}.`,
        }),
      };
    }

    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify({
        success: true,
        product: data,
        url: `/product/${data.slug}/`,
        product_id: productId(data.slug),
        settings,
      }),
    };
  } catch (err) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: err.message }) };
  }
};

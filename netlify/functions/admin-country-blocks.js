/**
 * Netlify Function: admin-country-blocks   (admin)
 *
 * Books that must not open in some countries (utils/country-blocks).
 *   GET  ?slug=…  → { slug, outside_india, countries, codes }
 *   GET           → { items: [{ slug, title, outside_india, countries, updated_at }] }
 *   POST { slug, countries: ['AE'], outside_india, title? } → { slug, outside_india, countries }
 *     An empty list with outside_india false opens the book everywhere again.
 *
 * The Worker and checkout read it within about two minutes.
 */

const { requireAdmin } = require('./utils/admin-auth');
const CB = require('./utils/country-blocks');
const { normSlug } = require('./utils/product-id');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const view = (slug, items) => {
  const hit = items.find((i) => i.slug === slug);
  return { slug, outside_india: !!(hit && hit.outside_india), countries: hit ? hit.countries : [] };
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const refused = requireAdmin(event, CORS);
  if (refused) return refused;
  try {
    if (event.httpMethod === 'GET') {
      const items = await CB.readList();
      const raw = (event.queryStringParameters || {}).slug;
      if (!raw) return json(200, { items });
      const slug = normSlug(raw);
      if (!slug) return json(400, { error: 'Missing product slug' });
      return json(200, { ...view(slug, items), codes: CB.CODES });
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
    const slug = normSlug(body.slug);
    if (!slug) return json(400, { error: 'Missing product slug' });
    if (!Array.isArray(body.countries)) return json(400, { error: 'countries must be a list' });
    // A code we do not know is refused, not dropped: a typo must not look saved.
    const bad = body.countries.filter((c) => !CB.CODES.includes(String(c || '').trim().toUpperCase()));
    if (bad.length) return json(400, { error: `Not a country that can be blocked: ${bad.join(', ').slice(0, 100)}` });
    const items = await CB.setBlocks(slug, { countries: body.countries, outsideIndia: body.outside_india === true, title: body.title });
    const now = view(slug, items);
    console.log(`[admin-country-blocks] ${slug} → ${now.outside_india ? 'everywhere outside India' : now.countries.join(',') || 'open everywhere'}`);
    return json(200, now);
  } catch (e) {
    console.error('[admin-country-blocks]', e);
    return json(500, { error: e.message });
  }
};

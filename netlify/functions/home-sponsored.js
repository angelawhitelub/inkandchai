/**
 * Netlify Function: home-sponsored  (PUBLIC)
 * GET /.netlify/functions/home-sponsored
 *
 * The sponsored strip above the homepage carousel (public/js/home-sponsored.js
 * draws it). The books are set in utils/home-sponsored.js.
 *
 * Returns { eyebrow, title, sub, books: [{ slug, url, t, a, p, op, img, no_cod }] }
 * or { books: [] } when there is nothing to show. Fails silent and empty: this
 * runs on every homepage load, and the right answer on any error is "no strip".
 */

'use strict';

const { createClient } = require('@supabase/supabase-js');
const { buildSponsored } = require('./utils/home-sponsored');

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json',
  'Cache-Control': 'public, max-age=300',
};

const reply = (body) => ({ statusCode: 200, headers: HEADERS, body: JSON.stringify(body) });

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'GET') return { statusCode: 405, headers: HEADERS, body: 'Method Not Allowed' };
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return reply({ books: [] });

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  try {
    const out = await buildSponsored({
      products: async (slugs) => {
        const { data, error } = await supabase.from('custom_products')
          .select('slug,title,author,image_url,original_price_inr,is_active').in('slug', slugs);
        if (error) throw error;
        return data || [];
      },
      price: async (slugs) => {
        const { resolveCartPrices } = require('./utils/pricing');
        const res = await resolveCartPrices(slugs.map((slug) => ({ slug, qty: 1 })), supabase);
        return res.cart || [];
      },
      hidden: () => require('./utils/search-hidden').notListedSlugSet(),
      img: (url) => require('./utils/supabase-img').proxifySupabaseImage(url),
    });
    return reply(out || { books: [] });
  } catch (e) {
    console.warn('[home-sponsored] serving none:', e.message);
    return reply({ books: [] });
  }
};

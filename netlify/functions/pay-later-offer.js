/**
 * Netlify Function: pay-later-offer   (public; the link in the offer message)
 *   GET ?t=<token> → { ok, active, until, phone_end, items: [...] }
 *
 * Puts the books of a Pay Later offer (utils/pay-later-offer) back in the
 * cart, at today's price. It never returns a name, address or full number: the
 * link may be forwarded, and Pay Later still needs the same mobile number.
 */
const { createClient } = require('@supabase/supabase-js');
const PL = require('./utils/pay-later');
const O = require('./utils/pay-later-offer');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

async function handle(event, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'GET') return json(405, { error: 'Method Not Allowed' });
  try {
    const offer = await (deps.offerByToken || O.offerByToken)((event.queryStringParameters || {}).t);
    if (!offer) return json(404, { ok: false, error: 'This link is not valid any more.' });
    const cfg = await (deps.config || PL.config)();
    const supabase = deps.supabase || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const price = deps.resolveCartPrices || require('./utils/pricing').resolveCartPrices;
    const { cart } = await price(offer.lines.map((l) => ({ slug: l.slug, title: l.title, qty: l.qty, img: l.img })), supabase);
    const items = cart.filter((i) => !i._sold_out && !i._removed).map((i) => ({
      id: `/product/${i.slug}/`, url: `/product/${i.slug}/`, slug: i.slug, title: i.title, price: i.price, qty: i.qty, img: i.img || '',
    }));
    return json(200, { ok: true, active: cfg.enabled && O.isActive(offer), until: O.dateIST(offer.expires_at), phone_end: offer.phone_end || '', items });
  } catch (e) {
    console.error('[pay-later-offer]', e.message);
    return json(503, { ok: false, error: 'We could not open your offer right now. Please try again in a minute.' });
  }
}

exports.handler = (event) => handle(event);
exports._test = { handle };

/**
 * Netlify Function: pay-later-status   (public, checkout)
 *   POST { phone, items: [..], offer? } → { enabled, cart: 'all'|'some'|'none', eligible, checked, message, why, consent, offer_until? }
 *
 * `offer` is the token of a "you left checkout" offer link. It only adds a
 * hint to use the right mobile number; eligibility always comes from the phone.
 *
 * Says whether the checkout should show Pay Later (utils/pay-later) and
 * whether this phone is eligible. It answers only yes/no, never the number of
 * orders, and nothing at all while the owner has the feature switched off.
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

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }

  const cfg = await PL.config();
  if (!cfg.enabled) return json(200, { enabled: false });
  // Cart lines (Buy Now and the basket store { id, url } and often no slug):
  // read the slug the same way checkout pricing does.
  const { extractSlug } = require('./utils/pricing');
  const slugs = Array.isArray(body.items) && body.items.length
    ? body.items.slice(0, 50).map((i) => ({ slug: extractSlug(i), qty: i && i.qty })).filter((i) => i.slug)
    : (Array.isArray(body.slugs) ? body.slugs : []).slice(0, 50).map((slug) => ({ slug }));
  const cart = PL.cartCoverage(slugs, cfg);
  const out = { enabled: true, cart, min_orders: PL.MIN_DELIVERED, due_days: PL.DUE_DAYS, why: PL.WHY_TEXT, consent: PL.CONSENT_TEXT };

  // A personal offer for a cart this phone left at checkout (utils/pay-later-offer)
  // covers exactly those books, ticked or not, with no delivered-orders rule.
  const offer = slugs.length ? await O.activeOffer(body.phone) : null;
  const match = O.matchCart(offer, slugs);
  if (match === 'all') return json(200, { ...out, cart: 'all', eligible: true, checked: true, message: '', offer_until: O.dateIST(offer.expires_at) });

  if (cart === 'none') {
    if (match === 'some') {
      return json(200, { ...out, cart: 'some', eligible: false, message: `Your Pay Later offer is only for ${offer.lines.map((l) => (l.qty > 1 ? `${l.title} ×${l.qty}` : l.title)).join(', ')}. Remove the other books to use it.` });
    }
    if (body.offer && !offer) {
      const linked = await O.offerByToken(body.offer).catch(() => null);
      if (O.isActive(linked) && O.matchCart(linked, slugs) === 'all') {
        return json(200, { ...out, cart: 'some', eligible: false, message: `Your Pay Later offer works with the mobile number ending ${linked.phone_end}. Please use that number in your delivery details.` });
      }
    }
    return json(200, out);
  }
  if (cart === 'some') return json(200, { ...out, eligible: false, message: 'Pay Later works only when every book in your cart is a Pay Later title.' });

  const ten = PL.phone10(body.phone);
  if (ten.length !== 10) return json(200, { ...out, eligible: false, checked: false, message: 'Enter your 10-digit mobile number above to see if you are eligible for Pay Later.' });
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const { eligible } = await PL.eligibility(supabase, cfg, ten);
    return json(200, { ...out, eligible, checked: true, message: eligible ? '' : PL.NOT_ELIGIBLE });
  } catch (e) {
    console.error('[pay-later-status]', e.message);
    return json(200, { ...out, eligible: false, checked: false, message: 'We could not check Pay Later right now. Please try again in a minute.' });
  }
};

/**
 * Admin: visitors from outside India (utils/visitor-log). Owner only, read-only.
 *   GET ?days=7            -> every country, against the same number of days before
 *   GET ?days=30&cc=GB     -> one country: cities, pages, searches, sources, hours
 * Both carry `vpn`: visits whose device clock contradicts the connection.
 * Orders are the international orders sent to each country in that time (not
 * "ordered by a visitor there": someone in Dubai may send a book to Delhi;
 * those show as `ordered` on the visits).
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { report } = require('./utils/visitor-log');
const intl = require('./utils/international');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const DAYS = [1, 7, 30, 90];

let names = null;
function countryName(cc) {
  const known = intl.countryByCode(cc);
  if (known) return known.name;
  try { names = names || new Intl.DisplayNames(['en'], { type: 'region' }); return names.of(cc) || cc; } catch { return cc; }
}

/** { GB: { n, rs } } from order rows; only orders that stand. */
function ordersByCountry(rows) {
  const { SOLD_STATUSES } = require('./utils/lifetime-sales');
  const out = {};
  for (const o of rows || []) {
    if (!SOLD_STATUSES.includes(String(o.status || '').toLowerCase())) continue;
    const c = intl.shipCountry(o);
    if (!c) continue;
    const r = out[c.code] || (out[c.code] = { n: 0, rs: 0 });
    r.n += 1; r.rs += Math.round(Number(o.amount_paise || 0) / 100);
  }
  return out;
}

const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const people = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** Pure: what the numbers suggest for one country. Says so when there are too few. */
function adviceFor(c, terms = []) {
  const out = [];
  const none = terms.filter((t) => t.none > 0 && t.none >= t.n / 2).slice(0, 5).map((t) => t.q);
  if (none.length) out.push(`Searched and found nothing: ${none.map((q) => `“${q}”`).join(', ')}. Add these books, or check the spelling people use.`);
  if (c.visitors < 10) {
    out.push(`Only ${people(c.visitors)} so far. Wait for more visits before changing anything for ${c.name}.`);
    return out;
  }
  if (!c.delivers) {
    out.push(`You don't deliver to ${c.name}. ${people(c.visitors)} visited${c.cart ? `, ${c.cart} put a book in the cart` : ''}${c.checkout ? ` and ${c.checkout} reached checkout` : ''}.`
      + (c.cart >= 3 ? ' Enough interest to consider adding it.' : ''));
  } else if (c.checkout >= 3 && !c.orders && !c.ordered) {
    out.push(`${people(c.checkout)} reached checkout and nobody ordered. Shipping one book there costs ₹${c.ship_rs}; that is the likeliest reason.`);
  } else if (c.cart >= 3 && !c.checkout) {
    out.push(`${c.cart} put a book in the cart but none opened checkout. Showing the delivery cost (₹${c.ship_rs} for one book) earlier may help.`);
  }
  if (c.visitors >= 30 && pct(c.cart, c.visitors) < 2) out.push(`Only ${pct(c.cart, c.visitors)}% put a book in the cart. Look at the pages they open: they may be after something you don't show them.`);
  if (c.visitors >= 30 && pct(c.one_page, c.visitors) >= 70) out.push(`${pct(c.one_page, c.visitors)}% leave after one page.`);
  if (c.before >= 10 && c.visitors >= c.before * 1.5) out.push(`Visits are up ${pct(c.visitors - c.before, c.before)}% on the period before.`);
  if (!out.length) out.push('Nothing stands out.');
  return out;
}

function dress(c, orders) {
  const to = intl.countryByCode(c.cc);
  const o = orders[c.cc] || { n: 0, rs: 0 };
  return { ...c, name: countryName(c.cc), delivers: !!to, ship_rs: to ? intl.internationalShipping(c.cc) : null, orders: o.n, orders_rs: o.rs };
}

const withNames = (v) => ({ ...v, name: countryName(v.cc), home_name: v.home ? countryName(v.home) : '', trail: String(v.trail || '').split('\n').filter(Boolean) });

async function loadOrders(db, since) {
  const { data, error } = await db.from('orders').select('status, amount_paise, customer_address, cart_items')
    .gte('created_at', since).not('cart_items->0->>_ship_country', 'is', null).limit(1000);
  if (error) throw new Error(error.message);
  return ordersByCountry(data);
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'GET') return json(405, { error: 'GET only' });
  const block = requireAdmin(event, CORS);
  if (block) return block;
  const q = event.queryStringParameters || {};
  const days = DAYS.includes(Number(q.days)) ? Number(q.days) : 7;
  const cc = /^[A-Za-z]{2}$/.test(q.cc || '') ? q.cc.toUpperCase() : '';
  try {
    const r = await report(days, cc);
    let orders = {}, ordersError = '';
    try {
      const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
      orders = await loadOrders(db, new Date(`${r.from}T00:00:00+05:30`).toISOString());
    } catch (e) { ordersError = e.message; }
    const countries = r.countries.map((c) => dress(c, orders));
    // Countries with an order but no counted visit still belong in the list.
    if (!cc) for (const code of Object.keys(orders)) {
      if (!countries.some((c) => c.cc === code)) countries.push(dress({ cc: code, visitors: 0, views: 0, one_page: 0, cart: 0, checkout: 0, ordered: 0, before: 0, last_at: null }, orders));
    }
    const one = cc ? (countries[0] || dress({ cc, visitors: 0, views: 0, one_page: 0, cart: 0, checkout: 0, ordered: 0, before: 0, last_at: null }, orders)) : null;
    return json(200, {
      ...r, period: days, countries, orders_error: ordersError || undefined,
      recent: r.recent.map(withNames),
      vpn: { groups: r.vpn.groups.map((g) => ({ ...g, name: countryName(g.cc), home_name: countryName(g.home) })), visits: r.vpn.visits.map(withNames) },
      ...(one ? { country: one, advice: adviceFor(one, r.terms) } : {}),
    });
  } catch (e) { return json(502, { error: `Visitor report could not be read: ${e.message}` }); }
};
exports._test = { adviceFor, ordersByCountry, countryName, dress };

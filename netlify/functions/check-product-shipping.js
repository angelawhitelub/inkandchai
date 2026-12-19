const { createClient } = require('@supabase/supabase-js');
const { resolveCartPrices } = require('./utils/pricing');
const { findShippingRestriction, findSoldOut } = require('./utils/shipping-restrictions');
const { findCountryBlock } = require('./utils/country-blocks');
const { isFakePincode } = require('./utils/pincode-valid');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const cart = Array.isArray(body.cart) ? body.cart : [];
    const pincode = String(body.pincode || '').replace(/\D/g, '');
    if (!cart.length) return { statusCode: 200, headers: CORS, body: JSON.stringify({ allowed: true }) };
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const priced = await resolveCartPrices(cart, supabase);
    // Checkout repaints its lines from these (loadLivePrices): the till's price
    // per slug, weekly price swing included, before any Google discount grant.
    if (body.prices_only) {
      const prices = {};
      for (const i of priced.cart) prices[String(i.slug || '').toLowerCase()] = i.price;
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ prices }) };
    }
    // A sold-out book blocks checkout whatever the address.
    const soldOut = findSoldOut(priced.cart);
    if (soldOut.blocked) return { statusCode: 200, headers: CORS, body: JSON.stringify({ allowed: false, ...soldOut }) };
    // So does one the owner blocked in the visitor's country.
    const countryBlock = await findCountryBlock(priced.cart, { headers: event.headers });
    if (countryBlock.blocked) return { statusCode: 200, headers: CORS, body: JSON.stringify({ allowed: false, ...countryBlock }) };
    if (pincode.length !== 6 || isFakePincode(pincode)) {
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ allowed: true }) };
    }
    const restriction = findShippingRestriction(priced.cart, {
      pincode,
      state: body.state || '',
      address: body.address || '',
    });
    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify(restriction.blocked
        ? { allowed: false, ...restriction }
        : { allowed: true }),
    };
  } catch (err) {
    // UI validation fails open because every order endpoint repeats this check
    // and fails closed before creating an order or payment.
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: err.message }) };
  }
};

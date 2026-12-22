/**
 * Netlify Function: phonepe-create-order
 * POST /.netlify/functions/phonepe-create-order
 *
 * Initiates a PhonePe PG v2 (PG_CHECKOUT) hosted-page payment.
 * Frontend posts { cart, customer }; we:
 *   1. Generate a merchantOrderId (IC-YYYYMMDD-XXXXX, same scheme as COD).
 *   2. Pre-insert a 'pending_phonepe' row in Supabase.
 *   3. Fetch an OAuth token from PhonePe identity-manager (cached).
 *   4. POST to /pg/checkout/v2/pay → get back { redirectUrl }.
 *   5. Return redirectUrl to the browser, which window.location's there.
 *
 * Required env vars (PhonePe Business → Developer Settings → API Keys):
 *   PHONEPE_CLIENT_ID
 *   PHONEPE_CLIENT_SECRET
 *   PHONEPE_CLIENT_VERSION   (default "1")
 *   PHONEPE_HOST             (default https://api.phonepe.com/apis  — use api-preprod-net for sandbox)
 *   SITE_URL                 (https://inkandchai.in)
 */

const { createClient } = require('@supabase/supabase-js');
const { codGate } = require('./utils/cod-risk');
const { recordMarketingOptIn } = require('./utils/marketing-optin');
const { resolveCartPrices, makeOrderId } = require('./utils/pricing');
const { claimScratchCardForOrder, rewardCardBlock, freeIfAbandoned } = require('./utils/scratch-cards');
const { pincodeRejection } = require('./utils/pincode-valid');
const { findShippingRestriction } = require('./utils/shipping-restrictions');
const { findCountryBlock } = require('./utils/country-blocks');
const { orderShipping } = require('./utils/free-delivery');
const { resolveProductCoupon } = require('./utils/product-coupons');
const { siteSaleDiscount, betterOfSale } = require('./utils/site-sale');
const { stashLostOrder, mirrorOrder } = require('./utils/order-fallback');
const { recordAdClick } = require('./utils/ad-click');
const { neonMirrorOrder } = require('./utils/neon-mirror');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

// Shipping: utils/free-delivery orderShipping (free above ₹200 prepaid;
// partial COD pays ₹40 below ₹499, free with a free-delivery book).

function normalizeCouponCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const { storeCodeDiscount } = require('./utils/promotions');

// Defaults for codes the admin Promotions store does not define. Must stay in
// sync with COUPONS in public/checkout/index.html and create-order.js.
const COUPONS = {
  INKLOVE10:  { type: 'percent', value: 10, minSubtotal: 499  },
  '499HIT':   { type: 'percent', value: 10, minSubtotal: 499  },
  SAVE12:     { type: 'percent', value: 12, minSubtotal: 999  },
  SAVE15:     { type: 'percent', value: 15, minSubtotal: 1499, maxDiscount: 250 },
  CHAI10BACK: { type: 'percent', value: 10, minSubtotal: 399  },
};

function couponDiscount(subtotal, code) {
  const normalized = normalizeCouponCode(code);
  const coupon = COUPONS[normalized];
  if (!coupon || subtotal < coupon.minSubtotal) return { code: '', discount: 0 };
  const discount = coupon.type === 'percent'
    ? Math.floor(subtotal * coupon.value / 100)
    : Math.floor(coupon.value);
  return { code: normalized, discount: Math.max(0, coupon.maxDiscount > 0 ? Math.min(discount, coupon.maxDiscount) : discount) };
}

// A site-wide sale (utils/site-sale) -- an opt-in one only when rawCode is its
// code -- never stacks with a code: the customer gets whichever is worth more.
// Partial COD takes only the sale.
async function resolveCouponDiscount(supabase, cart, subtotal, rawCode, { saleOnly = false } = {}) {
  const saleResult = siteSaleDiscount(subtotal, Date.now(), rawCode);
  if (saleOnly) return saleResult;
  return betterOfSale(saleResult, await resolveChosenCoupon(supabase, cart, subtotal, rawCode));
}

// Check static COUPONS first, then fall back to user-earned scratch cards
async function resolveChosenCoupon(supabase, cart, subtotal, rawCode) {
  // Admin Promotions store first, for every code it defines (create-order agrees).
  const managed = await storeCodeDiscount(rawCode, { subtotal, cart, paymentMethod: 'prepaid' })
    .catch((e) => { console.warn('[phonepe-create-order] promotions store unavailable:', e.message); return null; });
  if (managed) return managed.discount > 0 ? { ...managed, source: 'static' } : { code: '', discount: 0 };
  // Static check
  const staticResult = couponDiscount(subtotal, rawCode);
  if (staticResult.discount > 0) return { ...staticResult, source: 'static' };

  const productResult = await resolveProductCoupon(supabase, cart, rawCode);
  if (productResult.discount > 0) return productResult;

  // Scratch card check — normalize: keep dashes for scratch codes
  const scratchCode = String(rawCode || '').toUpperCase().trim();
  if (!scratchCode.startsWith('SCRATCH-')) return { code: '', discount: 0 };

  const { data: card } = await supabase
    .from('scratch_cards').select('*').eq('code', scratchCode).maybeSingle();
  if (!card) return { code: '', discount: 0 };
  if (card.status === 'redeemed') Object.assign(card, await freeIfAbandoned(supabase, card));
  if (card.status !== 'scratched')                            return { code: '', discount: 0, error: 'not_scratched' };
  if (new Date(card.expires_at) < new Date())                 return { code: '', discount: 0, error: 'expired' };
  if (subtotal * 100 < (card.min_subtotal_paise || 0))        return { code: '', discount: 0, error: 'min_subtotal' };
  { const block = await rewardCardBlock(supabase, card); if (block) return { code: '', discount: 0, error: block.reason }; }

  return {
    code: scratchCode,
    discount: Math.round(card.value_paise / 100),
    source: 'scratch',
    scratch_card_id: card.id,
  };
}

function paymentMeta(cart) {
  const first = Array.isArray(cart) ? cart[0] : null;
  return first && typeof first._payment === 'object' ? first._payment : {};
}

// ── OAuth token cache (warm-function reuse) ───────────────────────────────
let _tokenCache = { token: null, expiresAt: 0 };

async function getAccessToken(host) {
  // Refresh 60s before actual expiry to avoid races
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt - 60_000) {
    return _tokenCache.token;
  }
  const body = new URLSearchParams({
    client_id:      process.env.PHONEPE_CLIENT_ID,
    client_secret:  process.env.PHONEPE_CLIENT_SECRET,
    client_version: process.env.PHONEPE_CLIENT_VERSION || '1',
    grant_type:     'client_credentials',
  });
  const res = await fetch(`${host}/identity-manager/v1/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error('PhonePe OAuth failed: ' + (data.message || data.error || ('HTTP ' + res.status)));
  }
  _tokenCache = {
    token: data.access_token,
    // expires_in is seconds-from-now; expires_at is absolute epoch seconds
    expiresAt: data.expires_at ? data.expires_at * 1000 : Date.now() + (data.expires_in || 3300) * 1000,
  };
  return _tokenCache.token;
}

exports.handler = (event) => checkout(event, 'phonepe');
exports.checkout = checkout;

/** gateway 'cashfree' (cashfree-create-order) differs only in the last step. */
async function checkout(event, gateway) {
  const cashfree = gateway === 'cashfree' ? require('./utils/cashfree') : null;
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST')    return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  const clientId     = process.env.PHONEPE_CLIENT_ID;
  const clientSecret = process.env.PHONEPE_CLIENT_SECRET;
  const host         = process.env.PHONEPE_HOST || 'https://api.phonepe.com/apis';
  const siteUrl      = process.env.SITE_URL || 'https://inkandchai.in';

  if (!cashfree && (!clientId || !clientSecret)) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({
      error: 'PhonePe v2 credentials not configured. Set PHONEPE_CLIENT_ID + PHONEPE_CLIENT_SECRET in Netlify env vars (from PhonePe Business → Developer Settings → API Keys).'
    }) };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { cart: rawCart, customer, coupon, payment_mode } = body;
  if (!Array.isArray(rawCart) || !rawCart.length || !customer?.phone) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Missing cart or phone' }) };
  }

  // India only since 22 Dec 2026 (utils/international).
  if ((customer && customer.country && String(customer.country).toUpperCase() !== 'IN')
      || require('./utils/international').countryFromAddress(customer && customer.address)) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: require('./utils/international').CLOSED_MESSAGE, code: 'india_only' }) };
  }

  // Exactly 10 digits (utils/indian-mobile); +91 / 0 prefixes are stripped.
  {
    const { indianMobile, mobileProblem } = require('./utils/indian-mobile');
    const mobile = indianMobile(customer && customer.phone);
    if (!mobile) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: mobileProblem(customer && customer.phone), code: 'bad_phone' }) };
    customer.phone = mobile;
  }

  // Reject junk pincodes (123456 …) AND pincodes India Post has no record of.
  // The browser checks this too, but that check is a 500ms debounce the
  // customer can out-click — this is the gate that decides. Fails open on a
  // missing pincode or an unreachable lookup.
  {
    const bad = await pincodeRejection(customer);
    if (bad) return { statusCode: 400, headers: CORS, body: JSON.stringify(bad) };
  }

  // Re-derive prices + total server-side. NEVER trust client-supplied i.price.
  const _supabaseForCoupon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const priced = await resolveCartPrices(rawCart, _supabaseForCoupon, { discountGrants: body.discount_grants });
  if (!priced.cart.length) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'No catalogue items in cart' }) };
  }
  const cart        = priced.cart;
  // Which gateway to ask about this order until it is paid (utils/cashfree).
  delete cart[0]._gateway;
  if (cashfree) cart[0]._gateway = 'cashfree';
  const countryBlock = await findCountryBlock(cart, { headers: event.headers });
  if (countryBlock.blocked) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify(countryBlock) };
  }
  const shippingRestriction = findShippingRestriction(cart, customer || {});
  if (shippingRestriction.blocked) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify(shippingRestriction) };
  }
  const subtotal    = priced.subtotal;
  const meta        = paymentMeta(cart);
  const isPartial   = payment_mode === 'partial_cod' || meta.mode === 'partial_cod';
  // Partial COD collects cash at the door too: same rules as cod-order
  // (bulk copies, owner's blocklist, a refused COD parcel before).
  if (isPartial) {
    const codRisk = await codGate(_supabaseForCoupon, { cart, phone: (customer || {}).phone, email: (customer || {}).email, ip: require('./utils/order-ip').clientIp(event.headers), mode: 'partial' });
    if (codRisk.blocked) return { statusCode: 403, headers: CORS, body: JSON.stringify({ error: codRisk.message, code: codRisk.code }) };
  }
  // Partial COD is a COD order (free from ₹499); full prepaid ships free above ₹200.
  const shipping    = orderShipping(cart, subtotal, isPartial ? 'cod' : 'prepaid');
  let couponInfo    = await resolveCouponDiscount(_supabaseForCoupon, cart, subtotal, coupon, { saleOnly: isPartial });

  // Generate order id early so we can atomically claim a scratch card to it.
  // IC-CW- prefix for Crossword-migrated genuine-tag carts (publisher-sourced).
  const orderId = await makeOrderId('IC', cart);

  // Atomic scratch-card claim. If the same card is racing across multiple
  // concurrent checkouts, only one wins; the others drop the discount.
  if (couponInfo.source === 'scratch') {
    const claim = await claimScratchCardForOrder(_supabaseForCoupon, couponInfo.code, orderId);
    if (!claim.claimed) couponInfo = { code: '', discount: 0 };
  }

  const partialDiscount = couponInfo.source === 'site_sale' ? couponInfo.discount : 0;
  const appliedDiscount = isPartial ? partialDiscount : couponInfo.discount;
  const fullTotal   = Math.max(1, subtotal + shipping - appliedDiscount);
  const deposit     = isPartial ? Math.max(1, Math.ceil(fullTotal * 0.10)) : fullTotal;
  if (isPartial && cart[0]) {
    cart[0]._payment = {
      mode: 'partial_cod',
      full_total: fullTotal,
      deposit,
      balance: Math.max(0, fullTotal - deposit),
      rate: 0.10,
    };
  }
  // Stash the resolved coupon (incl. scratch-card source) on cart so payment-success
  // handlers can mark the card redeemed without re-validating.
  if (couponInfo.code && cart[0]) {
    cart[0]._coupon = {
      code: couponInfo.code,
      discount: couponInfo.discount,
      source: couponInfo.source || 'static',
    };
  }
  const amountPaise = Math.round(deposit * 100);
  if (amountPaise < 100) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Amount too low' }) };
  }

  // ── Price re-check ─────────────────────────────────────────────────────────
  // If the ORDER TOTAL the customer was shown differs from the authoritative
  // server total (e.g. a book's price changed after the static storefront page
  // was built), DO NOT charge. Return the corrected total so the storefront can
  // show it and let the customer confirm — prevents the "shown ₹700, charged
  // ₹745" surprise at the gateway. Backward-compatible: only runs when the
  // client sends expected_total.
  const expectedTotal = Number(body.expected_total);
  if (Number.isFinite(expectedTotal) && Math.round(expectedTotal) !== Math.round(fullTotal)) {
    console.log(`[PRICE-RECHECK] ${orderId} shown ₹${Math.round(expectedTotal)} vs server ₹${Math.round(fullTotal)}`);
    return {
      statusCode: 409,
      headers: CORS,
      body: JSON.stringify({
        price_changed: true,
        correct_total: Math.round(fullTotal),
        breakdown: {
          subtotal: Math.round(subtotal),
          shipping,
          discount: appliedDiscount,
          coupon: couponInfo.code || '',
          total: Math.round(fullTotal),
        },
        lines: cart.map(i => ({ slug: i.slug || '', title: i.title || '', price: i.price, qty: i.qty })),
        message: `Some prices were updated. Your new total is ₹${Math.round(fullTotal).toLocaleString('en-IN')}.`,
      }),
    };
  }

  // (orderId was generated above so the scratch-card claim could use it.)

  // ── 1. Save pending order to Supabase (non-fatal) ─────────────────────────
  // "Non-fatal" only for the checkout response — the customer is still sent to
  // PhonePe. But if this row never lands and they pay, the payment sweep has no
  // pending order to reconcile against and the money is orphaned, so a failed
  // insert is parked in Blobs and replayed rather than only logged.
  const orderRow = {
    razorpay_order_id:   orderId,
    razorpay_payment_id: null,
    amount_paise:        amountPaise,
    status:              isPartial ? 'pending_partial_phonepe' : 'pending_phonepe',
    customer_name:       customer.name    || '',
    customer_email:      customer.email   || '',
    customer_phone:      customer.phone,
    customer_address:    customer.address || '',
    cart_items:          cart,
  };
  await mirrorOrder(event, orderRow, { source: 'phonepe-create-order' });
  await neonMirrorOrder(orderRow, { source: 'phonepe-create-order' });

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const { error: dbErr } = await supabase.from('orders').insert(orderRow);
    // Google Ads click or not, for the retraction feed. Never affects the order.
    if (!dbErr) await recordAdClick(supabase, orderRow.razorpay_order_id, body.ad_click);
    if (!dbErr) await require('./utils/order-source').recordOrderSource(orderRow.razorpay_order_id, event, body);
    // The shopper's IP, for the owner's COD IP block (utils/order-ip).
    if (!dbErr) await require('./utils/order-ip').recordOrderIp(orderRow.razorpay_order_id, event, { phone: (customer || {}).phone });
    // Marketing consent, if the customer ticked the box. Never blocks the order.
    if (customer && customer.whatsapp_optin) {
      await recordMarketingOptIn(supabase, customer.phone, 'checkout_phonepe');
    }

    if (dbErr) {
      console.error('Supabase pre-order error (non-fatal):', dbErr.message);
      await stashLostOrder(event, orderRow, { source: 'phonepe-create-order', reason: dbErr.message });
    }
  } catch (err) {
    console.error('Supabase exception (non-fatal):', err.message);
    await stashLostOrder(event, orderRow, { source: 'phonepe-create-order:exception', reason: err.message });
  }

  // ── 2. Get OAuth token + create the payment ──────────────────────────────
  try {
    if (cashfree) {
      const o = await cashfree.createOrder({
        orderId, amountPaise, name: customer.name, phone: customer.phone, email: customer.email,
        returnUrl: `${siteUrl}/.netlify/functions/cashfree-verify-status?id=${encodeURIComponent(orderId)}`,
        notifyUrl: `${siteUrl}/.netlify/functions/cashfree-webhook`,
      });
      return { statusCode: 200, headers: CORS, body: JSON.stringify({
        success: true, order_id: orderId, payment_session_id: o.sessionId, mode: o.mode, server_cart: cart,
      }) };
    }

    const token = await getAccessToken(host);

    const payload = {
      merchantOrderId: orderId,
      amount: amountPaise,
      expireAfter: 1200,           // 20 minutes for the customer to complete
      metaInfo: {
        udf1: customer.name?.slice(0, 80)  || '',
        udf2: customer.phone?.slice(0, 20) || '',
        udf3: customer.email?.slice(0, 80) || '',
        udf4: isPartial ? 'partial_cod' : (couponInfo.code || ''),
      },
      paymentFlow: {
        type: 'PG_CHECKOUT',
        message: `Ink & Chai order ${orderId}`,
        merchantUrls: {
          redirectUrl: `${siteUrl}/.netlify/functions/phonepe-verify-status?id=${encodeURIComponent(orderId)}`,
        },
      },
    };

    const res = await fetch(`${host}/pg/checkout/v2/pay`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'O-Bearer ' + token,
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok || !data.redirectUrl) {
      console.error('PhonePe v2 pay error:', res.status, JSON.stringify(data));
      return {
        statusCode: 502,
        headers: CORS,
        body: JSON.stringify({ error: 'PhonePe error: ' + (data.message || data.code || data.errorCode || ('HTTP ' + res.status)) }),
      };
    }

    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify({
        success: true,
        order_id: orderId,
        redirect_url: data.redirectUrl,
        phonepe_order_id: data.orderId,
        // The redirect unloads the page, so the browser stashes cart data for
        // the purchase conversion before leaving. It needs the offer ids.
        server_cart: cart,
      }),
    };

  } catch (err) {
    console.error(`${gateway} network/auth error:`, err);
    return {
      statusCode: 502,
      headers: CORS,
      body: JSON.stringify({ error: err.message || 'Online payment could not be started' }),
    };
  }
}

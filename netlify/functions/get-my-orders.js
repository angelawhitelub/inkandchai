/**
 * Netlify Function: get-my-orders
 * GET /.netlify/functions/get-my-orders
 *
 * Fetches orders for the authenticated user. Matches BOTH email and phone — many
 * Indian customers check out without an email, so phone is the more reliable key.
 * Uses service key to bypass RLS — safe because we validate identity first (JWT).
 */

const { createClient } = require('@supabase/supabase-js');
const { isDefinitelyCod } = require('./utils/order-payment-kind');
const { resolvePaymentType, returnRefundMethod, walletBonusRupees } = require('./utils/return-refund');
const { quoteLateCancel } = require('./utils/prepaid-late-cancel');
const { quoteUnpickedCancel } = require('./utils/unpicked-cancel');
const { buildTrackingUrl } = require('./utils/tracking-url');
const noReturns = require('./utils/no-returns');

/** What My Orders shows of a return: where the pickup is and what is owed. */
function returnView(r) {
  const awb = r.awb ? String(r.awb) : '';
  const courier = r.courier_name || '';
  const indiaPost = /india post/i.test(courier);
  return {
    status: r.status, awb, courier,
    tracking_url: awb && !indiaPost ? buildTrackingUrl({ courier, awb }) : '',
    india_post: indiaPost,
    items: Array.isArray(r.items) ? r.items.map((i) => ({ title: i.title || i.name || '', qty: Number(i.qty) || 1 })) : [],
    refund_method: r.refund_method || '',
    refund_status: r.refund_status || '',
    refund_paise: Number(r.refund_amount_paise) || 0,
    wallet_code: r.refund_status === 'wallet_issued' ? (r.wallet_code || '') : '',
    wallet_bonus_rupees: r.refund_method === 'wallet' ? walletBonusRupees(r.created_at) : 0,
    tracking_stage: r.tracking_status || '',
    received_at: r.return_delivered_at || null,
    requested_at: r.created_at || null,
    // Why it was not accepted ('' unless it was refused as "matches its description").
    not_accepted: r.status === 'rejected' ? require('./utils/return-description').noteOf(r.reason) : '',
  };
}

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

// Normalise to the last 10 digits — orders may store phone as +91…, 91…, or raw.
function last10(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  const SUPABASE_URL         = process.env.SUPABASE_URL;
  const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: 'Supabase not configured' }) };
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let lookupEmail = null;
  let lookupPhone10 = null;
  // Orders claimed through link-order. Checkout records one email, people sign
  // in with another, and this is the only thread tying the two together.
  let lookupUserId = null;

  // ── Strategy 1: JWT in Authorization header ──────────────────────────────
  const authHeader = event.headers.authorization || event.headers.Authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();

  if (token) {
    try {
      const { data: { user }, error } = await supabase.auth.getUser(token);
      if (!error && user) {
        lookupUserId = user.id;
        if (user.email) lookupEmail = user.email.toLowerCase();
        // Pull the phone the customer registered via their profile (auth.users
        // doesn't always have it for email-based signups).
        const metaPhone = user.user_metadata?.phone || user.phone || '';
        if (metaPhone) lookupPhone10 = last10(metaPhone);
        if (!lookupPhone10) {
          const { data: profile } = await supabase
            .from('profiles').select('phone').eq('id', user.id).maybeSingle();
          if (profile?.phone) lookupPhone10 = last10(profile.phone);
        }
      }
    } catch (e) { /* fall through */ }
  }

  // Guests must use /track-order (id + email/phone proof). Allowing ?email= or
  // ?phone= here let anyone scrape another customer's full order history by
  // enumerating 10-digit phone numbers — a customer-database leak.
  if (!lookupEmail && !lookupPhone10 && !lookupUserId) {
    return { statusCode: 401, headers: CORS, body: JSON.stringify({ error: 'Not authenticated' }) };
  }

  try {
    // Match by email OR phone. customer_phone is stored in many formats — raw
    // 10-digit, +91…, '87994 81113' (with a space), etc. — so we widen the SQL
    // search and then normalise to digits in JS for the phone match.
    let orders = [];
    // Explicitly linked orders first — these were claimed with the same proof
    // /track/ demands, so they belong here whatever address checkout recorded.
    if (lookupUserId) {
      const { data, error } = await supabase
        .from('orders').select('*')
        .eq('user_id', lookupUserId)
        .order('created_at', { ascending: false }).limit(60);
      if (error) throw error;
      orders = data || [];
    }
    if (lookupEmail) {
      const { data, error } = await supabase
        .from('orders').select('*')
        .ilike('customer_email', lookupEmail)
        .order('created_at', { ascending: false }).limit(60);
      if (error) throw error;
      const seen = new Set(orders.map(o => o.id));
      for (const o of data || []) if (!seen.has(o.id)) { orders.push(o); seen.add(o.id); }
    }
    if (lookupPhone10) {
      // Two passes for safety: contiguous (cheap, indexable) + last-4-digit prefilter
      // (catches phones with a space/dash). Then we filter to exact last-10 in JS.
      const last4 = lookupPhone10.slice(-4);
      const { data, error } = await supabase
        .from('orders').select('*')
        .or(`customer_phone.ilike.%${lookupPhone10},customer_phone.ilike.%${last4}`)
        .order('created_at', { ascending: false }).limit(200);
      if (error) throw error;
      const matched = (data || []).filter(o =>
        String(o.customer_phone || '').replace(/\D/g, '').slice(-10) === lookupPhone10
      );
      // Merge, dedupe by id, sort newest-first.
      const seen = new Set(orders.map(o => o.id));
      for (const o of matched) if (!seen.has(o.id)) { orders.push(o); seen.add(o.id); }
    }
    // An order the shop sends in several parcels (utils/order-split): all of
    // them, also when only the first was linked to this account.
    const split = require('./utils/order-split');
    const mine = new Set(orders.map(o => o.razorpay_order_id));
    const more = orders.flatMap(o => split.splitChildren(o)).filter(id => !mine.has(id)).slice(0, 60);
    if (more.length) {
      const { data, error } = await supabase.from('orders').select('*').in('razorpay_order_id', more);
      if (error) throw error;
      orders.push(...(data || []).filter(o => split.isSplitChild(o) && mine.has(split.splitMeta(o)?.of)));
    }
    // Sort and cap once, for every strategy. This used to live inside the phone
    // branch, so a customer with no phone on file got an unsorted list.
    orders.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    orders = orders.slice(0, 30);
    const { customerLines } = require('./utils/customer-lines');
    for (const o of orders) o.cart_items = customerLines(o.cart_items);

    // Fetch return requests in parallel; replacements are already in `orders`
    // (same user) so we just scan them.
    if (orders.length) {
      const orderIds = orders.map(o => o.id);
      const { data: returns } = await supabase
        .from('return_requests').select('*').in('order_id', orderIds);
      const returnMap = {};
      (returns || []).forEach(r => { returnMap[r.order_id] = r; });

      // Build a map: original_order_id -> { replacement_order_id, status }
      // from any source='replacement' rows already in this user's order list.
      const replMap = {};
      for (const o of orders) {
        if (o.source !== 'replacement') continue;
        const meta = Array.isArray(o.cart_items) && o.cart_items[0]?._replacement;
        if (meta?.original_order_id) {
          replMap[meta.original_order_id] = {
            replacement_order_id: o.razorpay_order_id,
            status: o.status,
          };
        }
      }

      // The owner's "cancel until shipped" switch (utils/cancel-window).
      let untilShipped = false;
      try { untilShipped = await require('./utils/cancel-window').untilShippedOpen(); } catch { untilShipped = false; }
      // Told "out of stock, cancel any time" (utils/stock-notice).
      const stockLedger = await require('./utils/stock-notice').ledgerOrEmpty();
      let noRetMap = null;
      try { noRetMap = await noReturns.noReturnMap(); } catch { noRetMap = null; }
      orders.forEach(o => {
        // Stock clearance books on it: no returns, only replacements
        // (utils/no-returns), the same answer request-return gives.
        const noRet = noReturns.noReturnTitles(o, noRetMap);
        if (noRet.length) o.no_return_titles = noRet;
        const noRepl = noReturns.noReplacementTitles(o, noRetMap);
        if (noRepl.length) o.no_replacement_titles = noRepl;
        // The server's own answer to "will report-missing-books demand a UPI
        // ID?", so My Orders shows the box exactly when it will be required --
        // the same flag track-order already sends. A browser-side copy of this
        // rule drifted once and hid a required field from COD customers.
        o.refund_upi_required = isDefinitelyCod(o);
        // How a return on it would be refunded, as request-return decides it:
        // 'original' (prepaid) or 'wallet' (COD and partial COD, store credit only).
        o.return_refund_method = returnRefundMethod(resolvePaymentType(o));
        // Prepaid cancellation after the 30-minute window: the server's own
        // terms, so the button quotes exactly what cancel-prepaid-order pays.
        // Offered only once sql/orders_late_cancel.sql has run: select('*')
        // carries the column (as null) from then on, and before it the
        // endpoint would refuse every click.
        // Paid, and the courier has not picked it up 7+ days after ordering:
        // full refund (utils/unpicked-cancel). Offered instead of the late
        // cancel, which would keep shipping back.
        const stockNotice = require('./utils/stock-notice').told(stockLedger, o);
        let uc = quoteUnpickedCancel(o, Date.now(), { untilShipped, stockNotice });
        // Owner, 28 Nov 2026: a COD order booked with the courier but not
        // picked up 7+ days after ordering may be cancelled too (nothing to
        // refund). Unbooked COD already has cancel-order.js's own button.
        if (!uc.eligible) {
          const any = quoteUnpickedCancel(o, Date.now(), { anyPayment: true });
          if (any.eligible && any.hasAwb) uc = any;
        }
        if (uc.eligible) {
          o.unpicked_cancel = { refund_paise: uc.refundPaise, partial_cod: uc.partialCod, early: !!uc.early, stock_notice: !!uc.stockNotice };
        }
        const lc = quoteLateCancel(o);
        if (!uc.eligible && lc.eligible && 'late_cancel_at' in o) {
          o.late_cancel = { refund_paise: lc.refundPaise, deduction_paise: lc.deductionPaise,
                            books: lc.books, slab_kg: lc.slabKg, has_awb: lc.hasAwb };
        }
        if (returnMap[o.id]) {
          o.return_request_status = returnMap[o.id].status;
          o.return_request = returnView(returnMap[o.id]);
        }
        const rm = o.razorpay_order_id && replMap[o.razorpay_order_id];
        if (rm) { o.replacement_order_id = rm.replacement_order_id; o.replacement_status = rm.status; }
      });
    }

    // Cache: allow CDN/browser to cache for 30s — orders don't change every second
    const headers = {
      ...CORS,
      'Cache-Control': 'private, max-age=30, stale-while-revalidate=60',
    };

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ orders }),
    };
  } catch (err) {
    console.error('get-my-orders error:', err.message);
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: err.message }) };
  }
};

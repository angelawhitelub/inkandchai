/**
 * Netlify Function: update-order-details
 * POST /.netlify/functions/update-order-details
 *
 * Admin endpoint — edit a single order's customer details and/or book list.
 * Used to fix orders that were backfilled from a bare payment (e.g. a Razorpay
 * webhook save where the browser checkout never ran) and are missing the
 * customer name / address / book titles.
 *
 * Body: {
 *   id,                                  // orders.id (uuid) — preferred
 *   razorpay_order_id,                   // OR the IC-… id (fallback lookup)
 *   customer_name?, customer_phone?,
 *   customer_email?, customer_address?,  // any subset — only provided keys change
 *   books?                               // comma-separated titles → rebuilds cart_items
 *   book_lines?                          // [{title, qty, slug?}], used before `books`; slug = picked from the suggestions
 *   amount_rupees?                       // the order total, typed by the admin
 * }
 *
 * Only whitelisted fields are writable. Never touches status/payment ids. The
 * total moves only on an unpaid order with no AWB (utils/order-books-rebuild
 * setOrderTotal), and a typed total wins over the catalogue repricing.
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { lookupBook } = require('./utils/book-lookup');
const { weeklyPrice } = require('./utils/weekly-price');
const { rebuildOrderBooks, setOrderTotal } = require('./utils/order-books-rebuild');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};

/** The listing picked in the form, else the best match for the typed name. */
async function listedOrLookup(supabase, title, line) {
  if (!line || !line.slug) return lookupBook(title);
  const { findListed } = require('./admin-product-search');
  const { book } = await findListed(supabase, { slug: line.slug, title });
  if (!book) return lookupBook(title);
  return { title: book.title, author: book.author, slug: book.slug, image: book.img, price: weeklyPrice(book.slug, parseFloat(book.price) || 0), sure: true };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  const _adminBlock = requireAdmin(event, CORS); if (_adminBlock) return _adminBlock;

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { id, razorpay_order_id } = body;
  if (!id && !razorpay_order_id) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Missing id or razorpay_order_id' }) };
  }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // Locate the order — by uuid id if given, else by the IC-… display id.
    const col = id ? 'id' : 'razorpay_order_id';
    const key = id || razorpay_order_id;
    const { data: order, error: fetchErr } = await supabase
      .from('orders').select('*').eq(col, key).maybeSingle();
    if (fetchErr) throw fetchErr;
    if (!order) return { statusCode: 404, headers: CORS, body: JSON.stringify({ error: 'Order not found' }) };

    // Build the patch from only the fields that were actually provided, so a
    // blank field in the form doesn't wipe existing data.
    const patch = {};
    let repriced = null;   // { from, to } when the order total was recomputed
    let warning  = '';     // shown to the admin when something needs a human
    const strFields = ['customer_name', 'customer_phone', 'customer_email', 'customer_address'];
    for (const f of strFields) {
      if (typeof body[f] === 'string') patch[f] = body[f].trim().slice(0, 1000);
    }

    // books: rebuild cart_items from a comma-separated "Title ×qty" list. The
    // "×N" suffix is optional (defaults to 1) and lets the admin set
    // quantities — e.g. "Ikigai ×2, Sapiens". Pricing and the decision about
    // whether the order total may move live in the util, which is tested.
    const lines = Array.isArray(body.book_lines) && body.book_lines.length ? body.book_lines : null;
    if (lines || (typeof body.books === 'string' && body.books.trim())) {
      const rebuilt = await rebuildOrderBooks(lines || body.books, order, (title, line) => listedOrLookup(supabase, title, line));
      if (!rebuilt.unchanged) {
        patch.cart_items = rebuilt.cartItems;
        if (rebuilt.amountPaise !== null) patch.amount_paise = rebuilt.amountPaise;
        repriced = rebuilt.repriced;
        warning  = rebuilt.warning;
      }
    }

    if (body.amount_rupees !== undefined && body.amount_rupees !== null && body.amount_rupees !== '') {
      const t = setOrderTotal(order, body.amount_rupees, patch.cart_items || order.cart_items);
      if (t.error) return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: t.error }) };
      const from = repriced ? repriced.from : Math.round(Number(order.amount_paise || 0) / 100);
      if (t.amountPaise !== Number(order.amount_paise) || patch.amount_paise !== undefined) {
        patch.amount_paise = t.amountPaise;
        patch.cart_items = t.cartItems;
        repriced = { from, to: t.amountPaise / 100, manual: true };
        if (t.warning) warning = warning ? `${warning} ${t.warning}` : t.warning;
      }
    }

    if (!Object.keys(patch).length) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'No editable fields provided' }) };
    }

    const { error: updErr } = await supabase.from('orders').update(patch).eq('id', order.id);
    if (updErr) throw updErr;

    console.log(`[update-order-details] ${order.razorpay_order_id || order.id} updated: ${Object.keys(patch).join(', ')}`
      + (repriced ? ` (total ₹${repriced.from} → ₹${repriced.to})` : '')
      + (warning ? ` warning: ${warning}` : ''));
    return { statusCode: 200, headers: CORS, body: JSON.stringify({
      success: true,
      updated: Object.keys(patch),
      order_id: order.razorpay_order_id || order.id,
      ...(repriced ? { repriced } : {}),
      ...(warning ? { warning } : {}),
    }) };
  } catch (err) {
    console.error('update-order-details error:', err.message);
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: err.message }) };
  }
};

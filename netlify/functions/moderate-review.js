/**
 * Netlify Function: moderate-review
 * POST /.netlify/functions/moderate-review
 *
 * Approve or reject a product review (admin only).
 * Body: { review_id, action: 'approve' | 'reject' }
 */

const { createClient } = require('@supabase/supabase-js');
const { adminAuthOk } = require('./utils/passkey');
const { requireAdmin } = require('./utils/admin-auth');
const { purgeReviews } = require('./utils/purge-cache');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-key',
  'Content-Type': 'application/json',
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: 'Method not allowed' }) };
  // An employee needs the “Reviews” box (utils/staff-permissions).
  if (!adminAuthOk(event)) { const block = requireAdmin(event, CORS); if (block) return block; }

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let body;
  try { body = JSON.parse(event.body); } catch {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  const { review_id, action } = body || {};
  if (!review_id || !['approve', 'reject'].includes(action)) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'review_id and action (approve/reject) required' }) };
  }

  // The book's cached reviews have to be cleared after either action.
  const { data: row } = await supabase.from('product_reviews').select('product_slug').eq('id', review_id).maybeSingle();
  const slug = row && row.product_slug;

  if (action === 'reject') {
    const { error } = await supabase.from('product_reviews').delete().eq('id', review_id);
    if (error) return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: error.message }) };
    if (slug) await purgeReviews([slug]);
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, action: 'deleted' }) };
  }

  // approve
  const { error } = await supabase
    .from('product_reviews')
    .update({ approved: true })
    .eq('id', review_id);

  if (error) return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: error.message }) };
  if (slug) await purgeReviews([slug]);
  return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, action: 'approved' }) };
};

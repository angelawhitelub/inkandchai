/**
 * Netlify Function: admin-duplicate-orders  (owner)
 *
 * GET                                   -> { holds: [{ order_id, of, of_status, hours }], allowed: [ids] }
 * POST { action:'allow', order_id }     -> "Not a duplicate": lets it ship
 * POST { action:'unallow', order_id }   -> hold it again
 *
 * Orders held as possible duplicates (utils/duplicate-orders): same phone,
 * same books, placed within 72 h of an earlier live order. Every courier path
 * refuses them via utils/booking-guard until they are cancelled or allowed.
 */
const { requireAdmin } = require('./utils/admin-auth');
const dup = require('./utils/duplicate-orders');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = requireAdmin(event, CORS); if (block) return block;
  try {
    if (event.httpMethod === 'POST') {
      let body = {};
      try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
      const id = String(body.order_id || '').trim();
      if (!/^[A-Z0-9-]{6,60}$/i.test(id)) return json(400, { error: 'order_id required' });
      if (!['allow', 'unallow'].includes(body.action)) return json(400, { error: "action must be 'allow' or 'unallow'" });
      await dup.setAllowed(id, body.action === 'allow');
      console.log(`[admin-duplicate-orders] ${body.action} ${id}`);
    } else if (event.httpMethod !== 'GET') {
      return json(405, { error: 'Method Not Allowed' });
    }
    dup.resetCache();
    const holds = await dup.duplicateHolds();
    const allowed = [...await dup.readAllowed()];
    return json(200, {
      holds: [...holds].map(([order_id, d]) => ({ order_id, ...d })),
      allowed,
    });
  } catch (e) {
    console.error('[admin-duplicate-orders]', e.message);
    return json(500, { error: e.message });
  }
};

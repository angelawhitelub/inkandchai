/**
 * POST /.netlify/functions/admin-wa-status  { orders: [{ id, phone, awb, at }] }
 * What WhatsApp reported for each order's messages (utils/wa-log.js). Read-only.
 * Messages are recorded since 10 Dec 2026; an order with none is left out.
 */
const { requireAdmin } = require('./utils/admin-auth');
const { readFor } = require('./utils/wa-log');

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  const block = requireAdmin(event, HEADERS);
  if (block) return block;
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const orders = (Array.isArray(body.orders) ? body.orders : []).filter((o) => o && o.id).slice(0, 300);
  try { return json(200, { orders: await readFor(orders) }); }
  catch (e) { return json(502, { error: `WhatsApp status could not be read: ${e.message}` }); }
};

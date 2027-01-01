/**
 * Netlify Function: admin-not-picked-up
 * GET /.netlify/functions/admin-not-picked-up?min_hours=48&days=30   (admin)
 *
 * Orders placed at least `min_hours` ago (default 48) that no courier has
 * picked up: either never booked, or booked and not moved. The admin "Not Picked
 * Up" tab. Classification lives in utils/not-picked-up.js. `complaint` on a row:
 * the customer wrote that it is not picked up or late (utils/pickup-complaints).
 *
 * POST { action: 'complaint', order_id, on: true|false, text }  marks an order by
 * hand (a phone call, the shop's other WhatsApp number) or takes the mark away.
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin, getAdminPayload } = require('./utils/admin-auth');
const { DEFAULT_MIN_HOURS, summarize } = require('./utils/not-picked-up');
const { listNotPicked, REPORT_DAYS } = require('./utils/not-picked-up-list');
const complaints = require('./utils/pickup-complaints');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

async function mark(event) {
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const order_id = String(body.order_id || '').trim();
  if (body.action !== 'complaint' || !/^IC-[A-Z0-9-]{6,40}$/i.test(order_id)) return json(400, { error: 'order_id and action "complaint" are needed' });
  const who = getAdminPayload(event);
  try {
    await complaints.setByHand({ order_id, on: body.on !== false, text: body.text, by: (who && (who.sub || who.email)) || 'owner' });
    return json(200, { ok: true, order_id, on: body.on !== false });
  } catch (e) {
    return json(502, { error: `Could not save: ${e.message}` });
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = requireAdmin(event, CORS); if (block) return block;
  if (event.httpMethod === 'POST') return mark(event);
  if (event.httpMethod !== 'GET') return json(405, { error: 'GET or POST only' });

  const q = event.queryStringParameters || {};
  const minHours = Math.min(24 * 30, Math.max(1, Number(q.min_hours) || DEFAULT_MIN_HOURS));
  const days = Math.min(120, Math.max(3, Number(q.days) || REPORT_DAYS));
  const now = Date.now();

  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    // A customer who complains is listed from the first day, whatever min_hours says.
    const [{ rows }, marks] = await Promise.all([listNotPicked(db, { minHours: Math.min(minHours, 24), days, now }), complaints.readMarks()]);
    const orders = rows.map((r) => (marks[r.order_id] ? { ...r, complaint: marks[r.order_id] } : r)).filter((r) => r.complaint || r.age_hours >= minHours);
    return json(200, { generated_at: new Date(now).toISOString(), min_hours: minHours, days, counts: summarize(orders), orders });
  } catch (e) {
    console.error('[admin-not-picked-up]', e.message);
    return json(500, { error: e.message });
  }
};

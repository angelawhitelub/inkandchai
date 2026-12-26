/**
 * Netlify Function: admin-reassign-awb  (owner only, like the Ship buttons)
 * POST { order_id: 'IC-…', dry_run = true, awb: '<the AWB on screen>', courier: '<key>' }
 *
 * dry_run: every courier that would take it, with prices (`options`), or why not.
 * Real run: cancel the current AWB, book `courier` (a key from `options`; left
 * out = the same courier), save the new AWB, tell the customer. The rules are in
 * utils/reassign-awb.js.
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { plan, run, publicPlan, COURIER_KEY } = require('./utils/reassign-awb');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

async function handle(event, context = {}, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = (deps.requireAdmin || requireAdmin)(event, CORS); if (block) return block;
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const id = String(body.order_id || '').trim();
  if (!id) return json(400, { error: 'Provide order_id' });
  const dryRun = body.dry_run !== false;
  if (!dryRun && !String(body.awb || '').trim()) return json(400, { error: 'Provide the AWB to replace' });
  const courier = String(body.courier || '').trim();
  if (courier && !COURIER_KEY.test(courier)) return json(400, { error: 'Unknown courier' });

  const sb = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data, error } = await sb.from('orders').select('*').eq('razorpay_order_id', id);
  if (error) return json(500, { error: error.message });
  const order = data && data[0];
  if (!order) return json(404, { error: 'No such order' });

  if (dryRun) return json(200, { dry_run: true, order_id: id, ...publicPlan(await plan(sb, order, deps, { all: true })) });
  const work = run(sb, order, { awb: body.awb, courier }, deps);
  // Closing the tab must not stop it between the cancel and the new booking.
  if (context && context.waitUntil) context.waitUntil(work.catch(() => {}));
  return json(200, await work);
}

exports.handler = (event, context) => handle(event, context);
exports._handle = handle;

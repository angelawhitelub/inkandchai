/**
 * Scheduled: rto-restock-scheduled -- hourly (jobs.toml "0 * * * *").
 * RTO parcels delivered back to us -> their books onto the /admin/pick/ shelf,
 * once per order, and recorded (utils/rto-restock). Writes rto_back_at on the
 * order; nobody is messaged, no money moves.
 *
 * Owner over HTTP: GET = dry run (reports what the next run would add).
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const restock = require('./utils/rto-restock');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  try {
    const out = await restock.run({
      supabase: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY),
      store: require('@netlify/blobs').getStore('catalog'),
      dryRun: !fromCron,
    });
    console.log(`[rto-restock] ${JSON.stringify({ ...out, added: out.added.map((a) => a.order_id) })}`);
    return json(200, { dry_run: !fromCron, ...out });
  } catch (e) {
    console.error('[rto-restock]', e.message);
    return json(500, { error: e.message });
  }
};

/**
 * Scheduled: rto-address-learn-scheduled -- nightly 03:30 IST (jobs.toml "0 22 * * *").
 * Reads the new returned (RTO) parcels' courier scans and rebuilds what the
 * Cash on Delivery check knows about returned addresses, leaving out returns
 * where the courier never really tried (utils/returned-address). Reads only:
 * no order changes, nobody is messaged, nothing is sent to a courier.
 *
 * Owner over HTTP: GET = dry run (counts, no courier lookups, nothing saved);
 *   GET ?history=<awb,awb> (up to 25 NimbusPost AWBs) = their raw scans, to
 *   see how a courier words a failed attempt;
 *   POST { xb?: 0-100, np?: 0-400 } = run now with that many lookups.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const learn = require('./utils/returned-address');
const { courierFor, npTrackMany } = require('./utils/rto-refund');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const upTo = (v, max, fallback) => (Number.isFinite(Number(v)) && v !== null && v !== '' && v !== undefined ? Math.max(0, Math.min(max, Math.floor(Number(v)))) : fallback);

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  const dryRun = !fromCron && event.httpMethod !== 'POST';
  try {
    const ask = !fromCron && String((event.queryStringParameters || {}).history || '').split(',').map((a) => a.trim()).filter((a) => /^[A-Za-z0-9]{6,30}$/.test(a)).slice(0, 25);
    if (ask && ask.length) return json(200, { histories: Object.fromEntries([...(await npTrackMany(ask))].map(([a, r]) => [a, r.history || []])) });
    const out = await learn.run({
      db: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY),
      store: require('@netlify/blobs').getStore(learn.STORE),
      xbTrack: (awb) => require('./utils/xpressbees').track(awb),
      npTrackMany, courierFor,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    }, { dryRun, xbMax: upTo(body.xb, 100, learn.XB_PER_RUN), npMax: upTo(body.np, 400, learn.NP_PER_RUN) });
    console.log(`[rto-address-learn] ${JSON.stringify(out)}`);
    return json(200, { dry_run: dryRun, ...out });
  } catch (e) {
    console.error('[rto-address-learn]', e.message);
    return json(500, { error: e.message });
  }
};

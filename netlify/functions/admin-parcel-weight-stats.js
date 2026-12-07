/**
 * Owner endpoint (temporary, read-only): real parcel weights per copy, from
 * XpressBees delivered / in-transit shipments (courier-measured weight), and
 * how many books carry a weight in admin. Used to pick the per-book weight
 * international shipping assumes when a book has none.
 *   GET ?days=60
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const grams = (v) => { const n = num(v); return n ? (n < 30 ? n * 1000 : n) : 0; };   // kg or g
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]); };

exports.handler = async (event) => {
  const blocked = requireAdmin(event, CORS);
  if (blocked) return blocked;
  const days = Math.max(7, Math.min(90, parseInt((event.queryStringParameters || {}).days, 10) || 60));
  const out = { days };
  try {
    const labels = require('./admin-xpressbees-labels');
    const call = labels.lib.makeCaller({});
    const end = Math.floor(Date.now() / 1000); const start = end - days * 86400;
    const rows = [];
    for (let page = 1; page <= 30; page++) {
      const qs = new URLSearchParams({ limit: '100', page: String(page), ship_status_in: 'delivered,in transit,out for delivery', start_date: String(start), end_date: String(end) });
      const r = await call(`/shipment/list?${qs}`);
      const recs = r.data && r.data.data && r.data.data.records;
      if (r.httpStatus !== 200 || !Array.isArray(recs)) { out.xb_error = `HTTP ${r.httpStatus}`; break; }
      rows.push(...recs);
      if (recs.length < 100) break;
    }
    const fields = ['courier_actual_weight', 'charged_weight', 'courier_billed_weight', 'calculated_weight', 'package_weight'];
    out.xb_rows = rows.length;
    out.by_field = {};
    for (const f of fields) {
      const single = []; const perCopy = [];
      for (const r of rows) {
        const g = grams(r[f]); const q = parseInt(r.product_qty, 10) || 0;
        if (!g || !q) continue;
        if (q === 1) single.push(g);
        perCopy.push(g / q);
      }
      out.by_field[f] = { n_single: single.length, single_p25: pct(single, 0.25), single_median: pct(single, 0.5), single_p75: pct(single, 0.75), single_p90: pct(single, 0.9), per_copy_median: pct(perCopy, 0.5) };
    }
    out.sample_values = rows.slice(0, 3).map((r) => Object.fromEntries(fields.map((f) => [f, r[f]]).concat([['product_qty', r.product_qty]])));
  } catch (e) { out.xb_error = e.message; }
  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const c1 = await db.from('custom_products').select('slug', { count: 'exact', head: true }).gt('weight_grams', 0);
    const c2 = await db.from('custom_products').select('slug', { count: 'exact', head: true });
    const c3 = await db.from('catalog_content').select('slug', { count: 'exact', head: true }).gt('weight_grams', 0);
    out.custom_with_weight = c1.error ? c1.error.message : c1.count;
    out.custom_total = c2.error ? c2.error.message : c2.count;
    out.catalog_content_with_weight = c3.error ? c3.error.message : c3.count;
    const w = await db.from('custom_products').select('weight_grams').gt('weight_grams', 0).limit(2000);
    const ws = (w.data || []).map((r) => num(r.weight_grams));
    out.custom_weight_p25_median_p75 = [pct(ws, 0.25), pct(ws, 0.5), pct(ws, 0.75)];
  } catch (e) { out.db_error = e.message; }
  return json(200, out);
};

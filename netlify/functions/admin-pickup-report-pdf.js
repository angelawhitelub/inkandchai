/**
 * Owner endpoint: admin-pickup-report-pdf   (read-only everywhere)
 *
 * Admin Orders → "📄 Pickup Pending Report (PDF)": ONE PDF of every shipment
 * waiting for courier pickup in BOTH panels, last 30 days, laid out like the
 * packing program's order summary (Python/order_summary.py, run by
 * update_orders_and_catalog.py) -- utils/order-summary-pdf.js.
 *
 *   XpressBees  "Ready to Pickup" tab   (admin-xpressbees-labels readyShipments:
 *               pending pickup / pickup reattempt / awaiting scan, reverse pickups left out)
 *   NimbusPost  "Pickups" tab           (v2 /orders order_status=ready_to_ship, has_shipment=true)
 *
 * Books, order date and payment come from our own order record (panel order
 * numbers lose their -R1/-C/-P/-D suffix to find it). Orders that are not ours
 * (Amazon orders pushed to NimbusPost) use the panel's own product lines.
 *
 *   GET                 → { ok, filename, pdf (base64), summary }
 *   GET ?days=N         look back N days (default 30, 1–90)
 *   GET ?format=json    summary only, no PDF
 *   GET ?sample=1       one raw row from each panel (field check)
 *
 * Nothing is booked, cancelled or changed at either courier or here.
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const v2 = require('./utils/nimbuspost-v2');
const { booksOf } = require('./admin-order-items');
const { paymentLabel } = require('./utils/not-picked-up');
const { baseOrderNumber } = require('./utils/booking-guard');
const { buildOrderSummaryPdf } = require('./utils/order-summary-pdf');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const NP_READY = 'ready_to_ship';
const NP_MAX = 3000;
const PAY_NAME = { cod: 'COD', prepaid: 'Prepaid', partial_cod: 'Partial COD', replacement: 'Replacement' };

const istDay = (d) => {
  const t = new Date(d);
  return Number.isFinite(t.getTime()) ? t.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '';
};
/** Panel dates: ISO strings, "YYYY-MM-DD hh:mm", "DD-MM-YYYY" or unix seconds. */
function panelDay(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'number' || /^\d{9,13}$/.test(String(v))) { const n = Number(v); return istDay(n < 1e12 ? n * 1000 : n); }
  const s = String(v).trim();
  const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s.slice(0, 10)) && !/[TZ+]/.test(s.slice(10))) return s.slice(0, 10);
  return istDay(s);
}
const payFromPanel = (v) => {
  const s = String(v || '').toLowerCase();
  if (!s) return '';
  return s.includes('cod') ? 'COD' : s.includes('pre') ? 'Prepaid' : String(v);
};
/** Product lines a panel row carries, whatever it calls them. */
function panelItems(r) {
  const list = [r.products, r.items, r.order_items, r.product_details].find(Array.isArray) || [];
  // XpressBees shipment rows: products is one string, product_qty / products_sku beside it.
  if (!list.length && typeof r.products === 'string' && r.products.trim()) {
    return [{ name: r.products.trim(), sku: String(r.products_sku || '').trim(), qty: Math.max(1, parseInt(r.product_qty, 10) || 1) }];
  }
  return list.map((p) => ({
    name: String(p.name || p.product_name || p.title || p.productName || '').trim(),
    sku: String(p.sku || p.product_sku || '').trim(),
    qty: Math.max(1, parseInt(p.qty ?? p.quantity ?? p.product_quantity ?? 1, 10) || 1),
  })).filter((p) => p.name);
}

/** XpressBees Ready to Pickup rows → common shape. */
async function xpressbeesRows(days, deps) {
  const labels = deps.xbLabels || require('./admin-xpressbees-labels');
  const call = labels.lib.makeCaller(deps.xb || {});
  const rows = await labels._test.readyShipments(call, { days });
  return rows.map((r) => ({
    panel: 'XpressBees', courier: 'XpressBees',
    number: String(r.order_id || r.order_number || '').trim(),
    awb: String(r.awb_number || '').trim(),
    panel_date: panelDay(r.order_date || r.created_at || r.manifested_at || r.created),
    panel_pay: payFromPanel(r.order_payment_type || r.payment_type || r.payment_method),
    items: panelItems(r),
    raw: r,
  }));
}

/** NimbusPost Pickups rows (booked, waiting for pickup) → common shape. */
async function nimbuspostRows(days, deps) {
  const call = deps.npCall || v2.makeV2Caller(deps.np || {});
  const now = Date.now();
  const rows = await v2.listOrders(call, {
    order_status: NP_READY, has_shipment: 'true',
    date_from: new Date(now - days * 86400e3).toISOString(), date_to: new Date(now).toISOString(),
  }, { max: NP_MAX });
  const seen = new Set();
  return rows.filter((r) => {
    const s = v2.toShipment(r);
    if (!s.awb_number || seen.has(s.awb_number)) return false;
    if (s.ship_status && s.ship_status !== NP_READY) return false;
    seen.add(s.awb_number);
    return true;
  }).map((r) => {
    const s = v2.toShipment(r);
    return {
      panel: 'NimbusPost', courier: s.courier_name || 'NimbusPost',
      number: String(r.order_number || r.order_id || '').trim(),
      awb: s.awb_number,
      panel_date: panelDay(r.order_date || s.created),
      panel_pay: payFromPanel(r.payment_type || r.payment_mode || r.payment_method),
      items: panelItems(r),
      raw: r,
    };
  });
}

/** Our order records for these panel numbers (exact first, then without the re-import suffix). */
async function ourOrders(db, numbers) {
  const want = [...new Set(numbers.flatMap((n) => [String(n).toUpperCase(), baseOrderNumber(n)]).filter(Boolean))];
  const map = new Map();
  for (let i = 0; i < want.length; i += 200) {
    const { data, error } = await db.from('orders')
      .select('razorpay_order_id, created_at, status, cart_items, amount_paise, advance_paid_paise, razorpay_payment_id, shipment_payment_type, source')
      .in('razorpay_order_id', want.slice(i, i + 200));
    if (error) throw new Error(`orders lookup failed: ${error.message}`);
    for (const o of data || []) map.set(String(o.razorpay_order_id).toUpperCase(), o);
  }
  return map;
}

/** Joins panel rows to our orders; an order in both panels is listed once and reported. */
function joinRows(panelRows, mine) {
  const out = new Map();
  const both = [];
  let unmatched = 0;
  for (const r of panelRows) {
    const own = mine.get(r.number.toUpperCase()) || mine.get(baseOrderNumber(r.number));
    const id = own ? String(own.razorpay_order_id) : r.number;
    if (!id) continue;
    if (out.has(id)) {
      const prev = out.get(id);
      if (prev.panel !== r.panel || prev.awb !== r.awb) both.push({ order_id: id, first: `${prev.panel} ${prev.awb}`, second: `${r.panel} ${r.awb}` });
      continue;
    }
    if (!own) unmatched += 1;
    const books = own ? booksOf(own) : [];
    const pay = own ? PAY_NAME[paymentLabel(own)] || '' : '';
    out.set(id, {
      order_id: id,
      order_date: own ? istDay(own.created_at) : r.panel_date,
      payment_mode: pay || r.panel_pay || '-',
      panel: r.panel, courier: r.courier, awb: r.awb,
      items: books.length ? books.map((b) => ({ name: b.title, slug: b.slug, qty: b.qty, sku: '' })) : r.items,
    });
  }
  return { orders: [...out.values()], both, unmatched };
}

async function handle(event = {}, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (!deps.skipAuth) { const blocked = requireAdmin(event, CORS); if (blocked) return blocked; }
  if (event.httpMethod !== 'GET') return json(405, { error: 'GET only' });
  const q = event.queryStringParameters || {};
  const days = Math.max(1, Math.min(90, parseInt(q.days, 10) || 30));
  const now = deps.now ? deps.now() : new Date();

  // Both panels at once; one failing does not hide the other, but it is shown.
  const [xb, np] = await Promise.allSettled([xpressbeesRows(days, deps), nimbuspostRows(days, deps)]);
  const errors = [];
  if (xb.status === 'rejected') errors.push(`XpressBees: ${xb.reason && xb.reason.message}`);
  if (np.status === 'rejected') errors.push(`NimbusPost: ${np.reason && np.reason.message}`);
  const xbRows = xb.status === 'fulfilled' ? xb.value : [];
  const npRows = np.status === 'fulfilled' ? np.value : [];

  if (q.sample) {
    const strip = (r) => r && r.raw ? Object.fromEntries(Object.entries(r.raw).filter(([k]) => !/phone|mobile|email|address|name$|customer|consignee|buyer/i.test(k))) : null;
    return json(200, { ok: true, errors, xpressbees: { count: xbRows.length, sample: strip(xbRows[0]), mapped: xbRows[0] && { ...xbRows[0], raw: undefined } },
      nimbuspost: { count: npRows.length, sample: strip(npRows[0]), mapped: npRows[0] && { ...npRows[0], raw: undefined } } });
  }
  if (errors.length === 2) return json(502, { error: errors.join(' | ') });

  try {
    const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const all = [...xbRows, ...npRows];
    const mine = await ourOrders(db, all.map((r) => r.number).filter(Boolean));
    const { orders, both, unmatched } = joinRows(all, mine);
    const summary = {
      days, xpressbees: xbRows.length, nimbuspost: npRows.length, orders: orders.length,
      in_both_panels: both, not_ours: unmatched, errors,
    };
    if (q.format === 'json') return json(200, { ok: true, summary });
    if (!orders.length) return json(200, { ok: true, summary, message: `Nothing is waiting for pickup in either panel (last ${days} days).` });

    const day = istDay(now);
    const notes = [];
    if (both.length) notes.push(`${both.length} order(s) are waiting in BOTH panels (listed once): ${both.slice(0, 12).map((b) => b.order_id).join(', ')}${both.length > 12 ? ', ...' : ''}`);
    if (errors.length) notes.push(`NOT INCLUDED - ${errors.join(' | ')}`);
    const { bytes, summary: pdfSummary } = await buildOrderSummaryPdf({
      orders,
      title: 'Pickup Pending Report',
      subtitle: `XpressBees Ready to Pickup: ${xbRows.length}  |  NimbusPost Pickups: ${npRows.length}  |  last ${days} days`,
      notes,
      now,
    });
    return json(200, {
      ok: true,
      filename: `inkandchai-pickup-pending-${day}.pdf`,
      pdf: Buffer.from(bytes).toString('base64'),
      summary: { ...summary, ...pdfSummary },
    });
  } catch (e) {
    console.error('[admin-pickup-report-pdf]', e.message);
    return json(500, { error: e.message });
  }
}

exports.handler = (event) => handle(event, {});
exports._test = { handle, joinRows, panelDay, panelItems, payFromPanel, xpressbeesRows, nimbuspostRows };

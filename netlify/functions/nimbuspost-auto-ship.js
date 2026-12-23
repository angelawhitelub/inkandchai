/**
 * NimbusPost step of the owner's Auto-ship (in progress, 30 Nov 2026).
 * For now only a read-only owner probe: GET ?probe=1 -> wallet, couriers,
 * warehouses and the shape of orders waiting in New. Changes nothing.
 */
const { requireAdmin } = require('./utils/admin-auth');
const v2 = require('./utils/nimbuspost-v2');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const keysOf = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v && typeof v === 'object' ? (Array.isArray(v) ? `array(${v.length})` : Object.keys(v)) : typeof v])) : o);

async function probe(call) {
  const wallet = await call('/v2/wallet/balance');
  const couriers = await call('/v2/couriers');
  const wh = await call('/v2/warehouses');
  const now = Date.now();
  const rows = await v2.listOrders(call, { order_status: 'all', date_from: new Date(now - 3 * 86400e3).toISOString(), date_to: new Date(now).toISOString() }, { max: 600 });
  const tabs = {};
  for (const r of rows) { const k = `${r.status_tab || ''}|${r.order_status || ''}|${r.shipment && r.shipment.awb ? 'awb' : 'no awb'}`; tabs[k] = (tabs[k] || 0) + 1; }
  const fresh = rows.find((r) => !(r.shipment && r.shipment.awb));
  const whItems = (wh.data && wh.data.data && (wh.data.data.items || wh.data.data)) || [];
  let quote = null;
  if (fresh) {
    const w0 = Array.isArray(whItems) && whItems[0] || {}; const pickup = w0.pincode || w0.pin_code || (w0.address && (w0.address.pincode || w0.address.pin_code)) || '';
    const dest = (fresh.shipping_address && (fresh.shipping_address.pincode || fresh.shipping_address.pin_code)) || (fresh.consignee && fresh.consignee.pincode) || '';
    if (pickup && dest) {
      const q = await call('/v2/serviceability', { method: 'POST', body: { pickupPincode: String(pickup), deliveryPincode: String(dest), paymentMode: String(fresh.payment_mode || fresh.payment_type || 'cod').toLowerCase().includes('pre') ? 'prepaid' : 'cod', packages: [{ weight: 500 }], order_value: Number(fresh.order_amount || fresh.total_amount || 500) } });
      const d = q.data && q.data.data;
      quote = { http: q.httpStatus, available: (d && d.available || []).map((c) => ({ id: c.courierId, code: c.courierCode, name: c.courierName, type: c.courierType, totalPaise: c.result && c.result.totalPaise })), excluded: (d && d.excluded || []).slice(0, 30), raw: d ? undefined : q.raw };
    }
  }
  const avail = await call('/finance/api/v1/remittance/recharge/available');
  const summary = await call('/finance/api/v1/remittance/summary');
  return {
    remit_available: { http: avail.httpStatus, data: avail.data, raw: avail.data ? undefined : avail.raw },
    remit_summary: { http: summary.httpStatus, data: summary.data, raw: summary.data ? undefined : summary.raw },
    warehouse_keys: Array.isArray(whItems) && whItems[0] ? keysOf(whItems[0]) : null,
    wallet: { http: wallet.httpStatus, data: wallet.data && wallet.data.data },
    couriers: { http: couriers.httpStatus, items: ((couriers.data && couriers.data.data && couriers.data.data.items) || []).map((c) => ({ id: c.id, code: c.code, name: c.name, type: c.courierType, active: c.active, enabled: c.enabled, maxWeight: c.maxWeight })) },
    warehouses: { http: wh.httpStatus, items: (Array.isArray(whItems) ? whItems : []).map((w) => ({ id: w.id || w.warehouse_id, name: w.name || w.warehouse_name, pincode: w.pincode || w.pin_code, default: w.is_default || w.default })) },
    orders_3d: rows.length, tabs,
    sample_keys: fresh ? keysOf(fresh) : null,
    sample_shipping_keys: fresh ? keysOf(fresh.shipping_address || fresh.consignee) : null,
    quote,
  };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = requireAdmin(event, CORS); if (block) return block;
  if (!v2.configured()) return json(503, { error: 'NimbusPost v2 key not configured' });
  try {
    if (event.httpMethod === 'GET' && (event.queryStringParameters || {}).probe === '1') return json(200, await probe(v2.makeV2Caller()));
    // Read-only: Amazon channel orders in NimbusPost (last 10 days) and what Auto-ship would do with them.
    if (event.httpMethod === 'GET' && (event.queryStringParameters || {}).amazon === '1') {
      const np = require('./utils/np-auto-ship');
      const call = v2.makeV2Caller();
      const now = Date.now();
      const rows = await v2.listOrders(call, { order_status: 'all', date_from: new Date(now - 10 * 86400e3).toISOString(), date_to: new Date(now).toISOString() }, { max: 3000 });
      const channels = {};
      for (const r of rows) { const k = `${r.channel_type || '-'}|${r.channel_id || '-'}`; channels[k] = (channels[k] || 0) + 1; }
      const amz = rows.filter(np.isAmazonRow);
      const tabs = {};
      for (const r of amz) { const k = `${r.status_tab || ''}|${r.shipment && r.shipment.awb ? (r.shipment.courier_name || 'awb') : 'no awb'}`; tabs[k] = (tabs[k] || 0) + 1; }
      const waiting = amz.filter((r) => String(r.status_tab || '').toLowerCase() === 'new' && !(r.shipment && r.shipment.awb));
      return json(200, {
        rows: rows.length, channels, amazon: amz.length, amazon_by_tab: tabs,
        waiting: waiting.map((r) => ({ number: r.order_number, date: r.order_date, channel: r.channel_type, pay: r.payment_mode, pin: r.shipping_address && r.shipping_address.pincode, from_today: Date.parse(r.order_date || '') >= np.AMAZON_FROM })),
      });
    }
    // Read-only: the price check for one order exactly as Auto-ship sends it, with NimbusPost's reasons.
    const qn = String((event.queryStringParameters || {}).quote || '').trim().toUpperCase();
    if (event.httpMethod === 'GET' && qn) {
      const np = require('./utils/np-auto-ship');
      const call = v2.makeV2Caller();
      const rows = await v2.listOrders(call, { order_number: qn }, { max: 10, pageSize: 10 });
      const r = rows.find((x) => np.slimNp(x).order_id === qn);
      if (!r) return json(404, { error: 'not in NimbusPost', rows: rows.length });
      const s = np.slimNp(r);
      const pickup = await np.pickupPincode(call);
      const body = { pickupPincode: pickup, deliveryPincode: s.pin, paymentMode: s.pay, order_value: s.value, packages: [{ weight: s.g, length: s.l, width: s.w, height: s.h }], courierType: 'surface' };
      const q = await call('/v2/serviceability', { method: 'POST', body });
      const d = q.data && q.data.data;
      return json(200, { status: { tab: r.status_tab || '', order: r.order_status || '', awb: (r.shipment && r.shipment.awb) || '' }, slim: { ...s, pin: s.pin ? s.pin.slice(0, 3) + '***' : '' }, package: r.package, http: q.httpStatus,
        // What booking it would take from the wallet, in our courier order, GST included.
        prices: np.rankCouriers(d && d.available || []).map((c) => ({ key: c.key, name: c.name, rupees: Math.round(c.paise * (1 + np.GST)) / 100 })),
        available: (d && d.available || []).map((c) => c.courierName), excluded: (d && d.excluded || []).filter((c) => /delhivery surface dt$|dtdc surface$|^ekart$/i.test(String(c.courierName || c.name || ''))), raw: d ? undefined : q.raw });
    }
    return json(400, { error: 'not built yet' });
  } catch (e) {
    return json(500, { error: e.message });
  }
};

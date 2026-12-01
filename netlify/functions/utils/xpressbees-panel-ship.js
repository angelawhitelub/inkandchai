/**
 * Ship an order that already sits in the XpressBees panel's Pending list --
 * the row the Sales Channel imported from our feed -- the way the panel's own
 * "Ship →" button does (shipmentv2 bundle Wt.shipOrder, 29 Nov 2026):
 *
 *   GET  {UCP}/order/list?order_ids=<number>&fulfillment=new  -> the row (id, fulfillment_status, awb_numbers)
 *   GET  {UCP}/warehouse/list                                 -> default pickup (is_default 1)
 *   POST {UCP}/ship/api/ship { order_id:[row.id], pickup_warehouse_id, rto_warehouse_id,
 *        is_rto_different:'no', request_auto_pickup:'yes', dg_order:0, essential_order:0,
 *        queue:'0', courier_id }                              -> data.awb_number, data.status 'booked'
 *
 * Why: the Custom API refuses an order number the channel already imported
 * ("Order number already in use"). Tonight's first Auto-ship booked 79 and hit
 * that on 408. Panel courier ids match the API's (1 = Surface Xpressbees 0.5 K.G).
 *
 * request_auto_pickup 'yes' (owner, 1 Dec 2026): with 'no' (the panel button's
 * default) the AWB sat in the panel's Ready to Ship as "Pickup Unscheduled"
 * until someone pressed Mark Ready -- 5 of that night's 308 Auto-ship bookings.
 * The Custom API path already asks for pickup. If the panel refuses the ship
 * with 'yes' and no shipment was created and the row is still Pending with no
 * AWB, it is tried once more with 'no' (the old behaviour) so the order still
 * books; the result then says auto_pickup:false (needs Mark Ready).
 *
 * Only an exact order-number match that is still 'new' with no AWB is shipped;
 * anything else throws and the order is left for the owner.
 */

function rowsOf(out) {
  const d = out && out.data && out.data.data;
  return (d && (d.records || d.data)) || (Array.isArray(d) ? d : []);
}

async function findPendingRow(call, orderNumber) {
  const n = String(orderNumber);
  const out = await call(`/order/list?order_ids=${encodeURIComponent(n)}&fulfillment=new&page=1&limit=10`);
  if (out.httpStatus !== 200) throw new Error(`could not read the XpressBees panel order list (HTTP ${out.httpStatus})`);
  return rowsOf(out).find((r) => String(r.order_id) === n) || null;
}

let warehouseCache = null;
async function defaultWarehouse(call) {
  if (warehouseCache) return warehouseCache;
  const out = await call('/warehouse/list?limit=100&page=1');
  const list = rowsOf(out);
  const w = list.find((x) => String(x.is_default) === '1' || x.is_default === true) || list[0];
  if (!w || !w.id) throw new Error('no pickup warehouse in the XpressBees panel');
  warehouseCache = Number(w.id);
  return warehouseCache;
}

/**
 * The AWB XpressBees holds for this exact order number, from its recent
 * shipments (the list the reconcile reads), or null. 29 Nov: 16 panel Ships
 * answered "Shipment not found" / "Cannot read properties of undefined" yet
 * each had created a real AWB.
 */
async function findShipment(call, orderNumber, { days = 3 } = {}) {
  const n = String(orderNumber);
  const end = Math.floor(Date.now() / 1000);
  const qs = new URLSearchParams({ order_ids: n, search: n, limit: '50', page: '1', start_date: String(end - days * 86400), end_date: String(end) });
  const out = await call(`/shipment/list?${qs}`);
  const recs = (out.data && out.data.data && out.data.data.records) || [];
  const numberOf = (r) => String(r.order_number || r.order_id || r.client_order_id || r.reference_number || r.order_no || '').trim();
  const hit = recs.find((r) => numberOf(r) === n && String(r.awb_number || '').trim()
    && !/cancel/i.test(String(r.ship_status || r.status || '')));
  return hit ? { awb_number: String(hit.awb_number).trim(), courier_name: String(hit.courier_name || ''), status: String(hit.ship_status || hit.status || '') } : null;
}

/** Ship the panel's Pending row of `orderNumber`. Returns { awb_number, courier_name, panel_id }. */
async function shipPendingRow(call, orderNumber, courierId, deps = {}) {
  const row = await findPendingRow(call, orderNumber);
  if (!row) throw new Error(`The XpressBees API says ${orderNumber} is in the panel, but there is no unshipped (Pending) row for it there. Check the panel.`);
  if (String(row.awb_numbers || '').trim()) throw new Error(`Already shipped in the XpressBees panel as ${row.awb_numbers}; not shipped again.`);
  if (String(row.fulfillment_status || '').toLowerCase() !== 'new') throw new Error(`The XpressBees panel row is "${row.fulfillment_status}", not Pending; not shipped.`);
  const wh = await defaultWarehouse(call);
  const wait = deps.wait || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const shipOnce = (autoPickup) => call('/ship/api/ship', {
    method: 'POST', ms: 45000,
    body: { order_id: [Number(row.id)], pickup_warehouse_id: wh, rto_warehouse_id: wh, is_rto_different: 'no',
      request_auto_pickup: autoPickup ? 'yes' : 'no', dg_order: 0, essential_order: 0, queue: '0', courier_id: Number(courierId) || 1 },
  });
  const booked = (out) => {
    const d = out.data || {};
    const dd = (d.data && typeof d.data === 'object') ? d.data : {};
    return ((d.status === true || dd.status === 'booked') && dd.awb_number) ? dd : null;
  };
  const reason = (out) => { const d = out.data || {}; const dd = (d.data && typeof d.data === 'object') ? d.data : {}; return String(d.message || dd.message || d.error || out.raw || 'no reason given').slice(0, 200); };
  // An odd answer is not proof it failed: look for the shipment itself.
  const lookFor = async () => {
    for (const ms of [0, 3000]) {
      if (ms) await wait(ms);
      const found = await findShipment(call, orderNumber).catch(() => null);
      if (found) return found;
    }
    return null;
  };

  let autoPickup = true;
  let out = await shipOnce(true);
  let dd = booked(out);
  if (!dd) {
    const found = await lookFor();
    if (found) return { ...found, panel_id: row.id, recovered: true, auto_pickup: true };
    if (out.httpStatus === 599) throw new Error(`The XpressBees panel did not answer the Ship for ${orderNumber} in time and no shipment shows yet. It may still appear: check the panel before shipping it again.`);
    // Refused with auto pickup: if nothing was created and the row is still a
    // clean Pending row, try once the old way (pickup left to Mark Ready).
    const again = await findPendingRow(call, orderNumber).catch(() => null);
    const clean = again && !String(again.awb_numbers || '').trim() && String(again.fulfillment_status || '').toLowerCase() === 'new';
    if (!clean) throw new Error(`XpressBees panel Ship failed: ${reason(out)}`);
    const first = reason(out);
    autoPickup = false;
    out = await shipOnce(false);
    dd = booked(out);
    if (!dd) {
      const found2 = await lookFor();
      if (found2) return { ...found2, panel_id: row.id, recovered: true, auto_pickup: false };
      if (out.httpStatus === 599) throw new Error(`The XpressBees panel did not answer the Ship for ${orderNumber} in time and no shipment shows yet. It may still appear: check the panel before shipping it again.`);
      throw new Error(`XpressBees panel Ship failed: ${reason(out)}${first !== reason(out) ? ` (with auto pickup: ${first})` : ''}`);
    }
  }
  return { awb_number: String(dd.awb_number), courier_name: dd.courier_name ? String(dd.courier_name) : '', panel_id: row.id, auto_pickup: autoPickup };
}

module.exports = { shipPendingRow, findPendingRow, findShipment, defaultWarehouse, _reset: () => { warehouseCache = null; } };

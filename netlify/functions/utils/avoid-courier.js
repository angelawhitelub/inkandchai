'use strict';

/**
 * A parcel that came back must not go out again with the same courier (owner,
 * 29 Dec 2026: "if xb shipment gets rto then the same agreed to ship again
 * shipment shall be shipped with different courier").
 *
 * The free re-shipment made after an RTO (utils/rto-reship) carries the couriers
 * to avoid on its first line: cart_items[0]._replacement.avoid_couriers, e.g.
 * ['xpressbees']. Every booking path asks here:
 *   - utils/booking-guard        XpressBees, Ekart, Delhivery, DTDC direct; and
 *                                iThink / Shiprocket, which pick the courier themselves
 *   - utils/np-auto-ship         leaves that courier out of NimbusPost's list
 *   - utils/reassign-awb         leaves it out of the couriers the admin can pick
 *   - woo-channel                keeps the order out of that courier's own import
 * No other courier for the pincode = not booked. It never falls back.
 */

// One courier under all its service names: "Delhivery Surface DT" and "DT
// Stressed" are both Delhivery, "Surface Xpressbees 0.5 K.G" is XpressBees.
const FAMILIES = [
  ['xpressbees', /xpress\s*bees|^xb\b/i, 'XpressBees'],
  ['delhivery', /delhivery/i, 'Delhivery'],
  ['dtdc', /dtdc/i, 'DTDC'],
  ['ekart', /ekart/i, 'Ekart'],
  ['shadowfax', /shadow\s*fax/i, 'Shadowfax'],
  ['bluedart', /blue\s*dart/i, 'Blue Dart'],
  ['amazon', /amazon/i, 'Amazon'],
  ['ecom', /ecom\s*express/i, 'Ecom Express'],
  ['indiapost', /india\s*post|speed\s*post/i, 'India Post'],
];
const NAMES = new Map(FAMILIES.map(([key, , name]) => [key, name]));
// Our XpressBees AWBs, when the order carries no courier name.
const XB_AWB = /^1(434|524)\d{8,}$/;

/** 'xpressbees' | 'delhivery' | ... | '' for a courier or service name. Pure. */
function familyOf(name, awb = '') {
  const n = String(name || '').trim();
  const hit = FAMILIES.find(([, re]) => re.test(n));
  if (hit) return hit[0];
  return !n && XB_AWB.test(String(awb || '').trim()) ? 'xpressbees' : '';
}

const linesOf = (v) => {
  if (Array.isArray(v)) return v;
  try { const p = JSON.parse(v || '[]'); return Array.isArray(p) ? p : []; } catch { return []; }
};

/** Couriers this order must not be booked with. Pure. */
function avoidedBy(order) {
  const first = linesOf(order && order.cart_items)[0];
  const list = first && first._replacement && first._replacement.avoid_couriers;
  return Array.isArray(list) ? list.map((x) => String(x || '').toLowerCase()).filter((x) => NAMES.has(x)) : [];
}

/** What a re-shipment of this returned order must avoid: its courier, and any before it. */
function avoidAfterReturn(order) {
  return [...new Set([...avoidedBy(order), familyOf(order && order.courier_name, order && order.tracking_id)].filter(Boolean))];
}

const isAvoided = (list, courierName) => (list || []).includes(familyOf(courierName));
const nameOf = (key) => NAMES.get(key) || key;
const namesOf = (list) => (list || []).map(nameOf).join(' and ');

/** For the admin: why a booking with this courier was refused. */
const reasonFor = (list) => `${namesOf(list)} already returned this customer's parcel once, so it must go with another courier`;

module.exports = { familyOf, avoidedBy, avoidAfterReturn, isAvoided, nameOf, namesOf, reasonFor };

/**
 * XpressBees parcels that are late, stuck or lost: which ones, and the email
 * about them to our XpressBees account manager.
 *
 * Owner, 26 Dec 2026: "auto send an email regarding such issues to [the
 * account manager] tell him and explain that i want this resolved asap."
 *
 * Only parcels where XpressBees has to act:
 *   lost      marked lost
 *   stuck     no scan for QUIET_DAYS days or more
 *   delivery  at the delivery hub or sent out, not delivered: delivery not
 *             attempted, wrong / long pincode, dispute, still at the hub
 *   transit   still moving between hubs
 * and only when the promised date (their own `pdd`) has passed, or when they
 * gave no date (about 1 in 8) and the parcel has been with them NO_DATE_DAYS
 * days. A parcel that waits on the customer (refused, not available, wants
 * another day, address incomplete) with a scan in the last days is left out: their NDR desk
 * already sends us those every day.
 *
 * No customer name, phone or address goes into the email: the AWB is enough.
 */
'use strict';

const { xlsx } = require('./xlsx-lite');

const QUIET_DAYS = 3;
const NO_DATE_DAYS = 9;     // 90% of their parcels are promised within 8 days of pickup
const MIN_DAYS = 3;         // nothing is promised sooner: 1 of 125 late parcels was younger (26 Dec)
const MAX_CHECK = 750;      // one tracking call each; a Worker run may make 1000 calls
const AT_ONCE = 4;
const DAY = 864e5;

const GROUPS = [
  { key: 'lost', title: 'Marked lost', ask: 'Please confirm in writing what happened and what you need from us to settle the claim.' },
  { key: 'stuck', title: `No scan for ${QUIET_DAYS} days or more`, ask: 'Please have the hub find each parcel and send it out for delivery.' },
  { key: 'delivery', title: 'At the delivery hub or sent out, but not delivered', ask: 'Please have these attempted today. Where the scan says wrong or long pincode, please move the parcel to the right hub.' },
  { key: 'transit', title: 'Still moving between hubs after the promised date', ask: 'Please speed these up and give us a new delivery date.' },
];
const CUSTOMER_SIDE = /customer (?:not available|wants|refused|not reachable|not contactable)|refused to accept|future delivery|address incomplete|incomplete address/i;
const MOVING = /^(?:in transit|picked|pickup done|bagged|dispatched|received)/i;

const istDay = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const human = (day) => (day ? `${day.slice(8, 10)} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}` : '');
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** XpressBees writes scan times in Indian time without saying so. */
function scanMs(t) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(String(t || ''));
  return m ? Date.parse(`${m[1]}T${m[2]}:00+05:30`) : NaN;
}

/** Pure: one order + XpressBees' tracking answer -> a row, or null when it is not our list. */
function rowOf(order, live, now) {
  const status = String(live?.status || '').trim().toLowerCase();
  if (!status || /^delivered|rto|return|cancel|pending|booked|manifest/.test(status)) return null;
  const scans = (Array.isArray(live.history) ? live.history : []).map((h) => ({ at: scanMs(h.event_time), text: String(h.message || h.status_code || '').trim(), place: String(h.location || '').trim() }))
    .filter((h) => Number.isFinite(h.at)).sort((a, b) => b.at - a.at);
  const last = scans[0] || null;
  const today = istDay(now);
  const promised = [live.pdd, live.edd].map((v) => String(v || '').slice(0, 10)).find((v) => /^20\d\d-\d\d-\d\d$/.test(v)) || null;
  const picked = Date.parse(order.shipment_moved_at || '');
  const withThem = Number.isFinite(picked) ? Math.floor((now - picked) / DAY) : null;
  const late = promised ? daysBetween(promised, today) : 0;
  const lost = /^lost/.test(status);
  if (!lost && !(late > 0) && !(!promised && withThem != null && withThem >= NO_DATE_DAYS)) return null;
  const quiet = last ? Math.floor((now - last.at) / DAY) : withThem;
  const text = last?.text || status;
  const group = lost ? 'lost'
    : quiet != null && quiet >= QUIET_DAYS ? 'stuck'
      : CUSTOMER_SIDE.test(text) ? null
        : MOVING.test(text) && !/exception|out for delivery/.test(status) ? 'transit' : 'delivery';
  if (!group) return null;
  return {
    order: order.razorpay_order_id || order.id, awb: String(order.tracking_id), group, promised, late: late > 0 ? late : null,
    picked: Number.isFinite(picked) ? istDay(picked) : null, withThem, lastDay: last ? istDay(last.at) : null, quiet,
    scan: text, place: last?.place || '',
  };
}

/** Longest overdue first inside each group; parcels without a date by time with the courier. */
function sortRows(rows) {
  const at = (r) => GROUPS.findIndex((g) => g.key === r.group);
  return rows.slice().sort((a, b) => at(a) - at(b) || (b.late || 0) - (a.late || 0) || (b.withThem || 0) - (a.withThem || 0) || a.awb.localeCompare(b.awb));
}

/** Open XpressBees parcels picked up MIN_DAYS+ days ago, oldest pickup first. */
async function loadOrders(db, now) {
  const { data, error } = await db.from('orders')
    .select('id,razorpay_order_id,tracking_id,courier_name,status,shipment_moved_at,last_courier_status')
    .ilike('courier_name', '%xpressbees%').in('status', ['shipped', 'out_for_delivery'])
    .not('tracking_id', 'is', null).lt('shipment_moved_at', new Date(now - MIN_DAYS * DAY).toISOString())
    .gte('created_at', new Date(now - 150 * DAY).toISOString())
    .is('delivered_at', null).is('cancelled_at', null).is('rto_back_at', null)
    .order('shipment_moved_at', { ascending: true }).limit(1000);
  if (error) throw new Error(error.message);
  return (data || []).filter((o) => String(o.tracking_id || '').trim());
}

/** Ask XpressBees about each parcel. Read-only. */
async function collect(deps, now = Date.now()) {
  const orders = await loadOrders(deps.db, now);
  const todo = orders.slice(0, MAX_CHECK);
  const rows = []; let failed = 0; let i = 0;
  const work = async () => {
    while (i < todo.length) {
      const o = todo[i++];
      try { const r = rowOf(o, await deps.track(String(o.tracking_id).trim()), now); if (r) rows.push(r); } catch { failed++; }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return { rows: sortRows(rows), checked: todo.length - failed, failed, skipped: orders.length - todo.length };
}

/** Adds `first`, the day we first wrote about the parcel. */
function withFirst(rows, seen = {}) { return rows.map((r) => ({ ...r, first: seen[r.awb] || null })); }
/** What to remember after a send: only parcels still on the list. */
function remember(rows, today) { return Object.fromEntries(rows.map((r) => [r.awb, r.first || today])); }

const count = (rows, key) => rows.filter((r) => r.group === key).length;
const shipments = (n) => `${n} ${n === 1 ? 'shipment' : 'shipments'}`;

function subject(rows, now) { return `Urgent: ${shipments(rows.length)} late or stuck | MALKA ENTERPRISES | ${human(istDay(now)).replace(/ /g, '-')}`; }

function sheet(rows) {
  const title = Object.fromEntries(GROUPS.map((g) => [g.key, g.title]));
  return xlsx({
    sheet: 'Late or stuck',
    head: ['AWB', 'Order', 'Problem', 'Picked up', 'Promised date', 'Days late', 'Days with XpressBees', 'Last scan', 'Days since last scan', 'Last scan says', 'Last scan place', 'First reported to you'],
    widths: [18, 24, 34, 13, 14, 10, 13, 13, 13, 34, 34, 16],
    rows: rows.map((r) => [r.awb, r.order, title[r.group], human(r.picked), human(r.promised) || 'Not given', r.late, r.withThem, human(r.lastDay), r.quiet, r.scan, r.place, human(r.first) || 'Today']),
  });
}

/** @param {{rows, now, name}} o  name: the manager's first name */
function emailHtml({ rows, now, name }) {
  const again = rows.filter((r) => r.first).length;
  const noDate = rows.filter((r) => !r.promised && r.group !== 'lost').length;
  const worst = rows.filter((r) => r.group !== 'transit' && !CUSTOMER_SIDE.test(r.scan)).slice(0, 15);
  const p = (t) => `<p style="margin:0 0 14px">${t}</p>`;
  const td = (v, x = '') => `<td style="border:1px solid #ddd;padding:5px 8px;vertical-align:top${x}">${v}</td>`;
  const th = (v) => `<th style="border:1px solid #ddd;padding:5px 8px;text-align:left;background:#f4f1ea">${v}</th>`;
  const table = (head, body) => `<table style="border-collapse:collapse;font-size:13px;margin:0 0 16px"><tr>${head.map(th).join('')}</tr>${body.join('')}</table>`;
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222;max-width:760px">`
    + p(`Hi ${esc(name || 'Team')},`)
    + p(`<strong>${shipments(rows.length)} of ours ${rows.length === 1 ? 'is' : 'are'} late, stuck or lost with XpressBees as of ${human(istDay(now))}.</strong> Our customers are waiting for these orders. Please get them resolved as soon as possible.`)
    + (again ? p(`${again === rows.length ? 'All of these' : `${again} of these`} ${again === 1 ? 'was' : 'were'} already in an earlier email from us and ${again === 1 ? 'is' : 'are'} still not resolved.`) : '')
    + table(['Problem', 'Shipments', 'What we need'], GROUPS.filter((g) => count(rows, g.key)).map((g) => `<tr>${td(esc(g.title))}${td(count(rows, g.key), ';text-align:right')}${td(esc(g.ask))}</tr>`))
    + p('Please reply today with the action taken and a new delivery date for each AWB. All AWBs, with the promised date and last scan, are in the attached Excel sheet.')
    + (noDate ? p(`${noDate} of these ${noDate === 1 ? 'has' : 'have'} no promised date in your tracking. We listed ${noDate === 1 ? 'it' : 'them'} because you have had ${noDate === 1 ? 'it' : 'them'} for ${NO_DATE_DAYS} days or more.`) : '')
    + (worst.length ? p('<strong>Please start with these:</strong>') + table(['AWB', 'Promised', 'Days late', 'Last scan', 'Last scan says'], worst.map((r) => `<tr>${td(esc(r.awb), ';white-space:nowrap')}${td(human(r.promised) || 'Not given', ';white-space:nowrap')}${td(r.late || '', ';text-align:right')}${td(human(r.lastDay), ';white-space:nowrap')}${td(esc(r.scan + (r.place ? `, ${r.place}` : '')))}</tr>`)) : '')
    + p('Shipments that are only waiting on the customer are not in this list. Your NDR team already sends us those.')
    + p('Thank you,<br>MALKA ENTERPRISES (Ink &amp; Chai)')
    + '</div>';
}

module.exports = { QUIET_DAYS, NO_DATE_DAYS, MIN_DAYS, MAX_CHECK, GROUPS, rowOf, sortRows, loadOrders, collect, withFirst, remember, subject, sheet, emailHtml, istDay, human };

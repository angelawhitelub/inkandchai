'use strict';

/**
 * The reply on the shop's own WhatsApp number.
 *
 * Owner, 2 Jan 2027: "web whatsapp shall also reply to customers if they say the
 * order is not being picked that label is being sent to employee order will be
 * picked up either today or tomorrow."
 *
 * The website cannot write there; the daily job on the shop's computer sends the
 * reply in WhatsApp Web and reports back (pickup-complaints-scheduled {replied}).
 * Here it is decided who gets it, so that it is only said where it is true:
 *   - they wrote to that number in the last REPLY_DAYS days that their order is
 *     not picked up, late or not received;
 *   - the order is in line for a label at 4 PM: booked, at most 20 days old, not
 *     cancelled nor asked to be, and the courier still says "not picked up";
 *   - at most MAX_COPIES books: a big order is not packed within a day;
 *   - nothing else is being discussed with them, such as a book we do not have;
 *   - once per order. Somebody who writes again after it is for a person.
 * The job looks once more in the chat itself before it writes: the last message
 * must still be the customer's.
 */

const C = require('./pickup-complaints');

const DAY = 86400e3;
const REPLY_DAYS = 7;
const MAX = 25;            // a day; the rest is answered by people
const MAX_COPIES = 10;
const KEEP = 60 * DAY;

// Talking about something else as well: a person answers. The same words are in reply.js on the shop's computer.
const OTHER = /(?:un|not\s+|n['’]?t\s+)available|out of stock|publisher|separat|two (?:shipment|parcel)|instead|exchange|wrong (?:book|item|product|address)|damag|change (?:the |my )?(?:address|number|phone)|pin ?code/i;

/** One message for one customer, whatever the number of orders. */
function replyText(ids) {
  const one = ids.length === 1;
  const names = one ? ids[0] : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
  return `Hello, we are sorry that your order${one ? '' : 's'} ${names} ${one ? 'has' : 'have'} not been picked up yet. `
    + `${one ? 'Its shipping label is' : 'Their shipping labels are'} being sent to our packing team, and the courier will pick ${one ? 'it' : 'them'} up today or tomorrow. - Ink and Chai`;
}

/**
 * Pure. Who could get the reply: [{ phone, orders: [raw order], at }], the longest
 * wait first. The couriers are asked afterwards. `raw`: everything read today, also
 * the messages that say nothing about an order.
 */
function candidates({ heard, raw = [], orders, rows, marks, replied = {}, now = Date.now() }) {
  const row = new Map((rows || []).map((r) => [r.order_id, r]));
  const by = new Map();
  for (const m of heard || []) if (m.phone && now - m.at < REPLY_DAYS * DAY) by.set(m.phone, [...(by.get(m.phone) || []), m]);
  const person = new Set(raw.filter((m) => m && m.phone && OTHER.test(String(m.text || ''))).map((m) => C.last10(m.phone)));
  const out = [];
  for (const [phone, list] of by) {
    if (person.has(phone) || list.some((m) => OTHER.test(m.text))) continue;
    const said = C.eventsFrom(C.heardSaid(list), orders);
    const mine = (orders || []).filter((o) => {
      const id = o.razorpay_order_id;
      const r = row.get(id);
      return r && C.last10(o.customer_phone) === phone && (said[id] || []).some((e) => e.kind)
        && (r.items || []).reduce((n, i) => n + (Number(i.qty) || 1), 0) <= MAX_COPIES
        && r.bucket === 'awaiting_pickup' && String(r.tracking_id || '').trim() && !r.courier_cancelled
        && !C.tooOld(o.created_at, now) && (marks[id] || {}).cancel !== true && !replied[id];
    });
    if (mine.length) out.push({ phone, orders: mine, at: Math.max(...list.map((m) => m.at)) });
  }
  return out.sort((a, b) => String(a.orders[0].created_at).localeCompare(String(b.orders[0].created_at))).slice(0, MAX);
}

/** The reply list after asking the couriers: an order is named only while it is still not picked up. */
async function due(input, { checkPickups, gentle } = {}) {
  const now = input.now || Date.now();
  const list = candidates(input);
  const all = list.flatMap((c) => c.orders);
  if (!all.length) return [];
  const L = require('./pickup-live');
  const live = await (checkPickups || L.checkPickups)(all, { xb: (gentle || L.gentle)() });
  const row = new Map(input.rows.map((r) => [r.order_id, r]));
  const waits = (o) => {
    const state = (live.get(o.id) || {}).state;
    const r = row.get(o.razorpay_order_id);
    return state === 'waiting' || (state !== 'moved' && state !== 'cancelled' && r.confirmed === true && now - Date.parse(r.checked_at || 0) < DAY);
  };
  return list.map((c) => ({ phone: c.phone, orders: c.orders.filter(waits).map((o) => o.razorpay_order_id) }))
    .filter((c) => c.orders.length).map((c) => ({ ...c, text: replyText(c.orders) }));
}

/** Pure. Remembers who was told: { <order id>: { at, known } }; known = how many messages of theirs we had then. */
function remember(saved, told, heard, now = Date.now()) {
  const keep = Object.fromEntries(Object.entries(saved || {}).filter(([, r]) => now - r.at < KEEP));
  for (const t of Array.isArray(told) ? told : []) {
    const phone = C.last10(t && t.phone);
    if (!phone) continue;
    const known = (heard || []).filter((m) => m.phone === phone).length;
    for (const id of Array.isArray(t.orders) ? t.orders : []) if (/^IC-[A-Z0-9-]{6,40}$/i.test(id) && !keep[id]) keep[id] = { at: now, known };
  }
  return keep;
}

/** Pure. Orders whose customer complained again after the reply: a person should answer now. */
function wroteAgain({ replied = {}, heard, orders }) {
  return (orders || []).filter((o) => {
    const r = replied[o.razorpay_order_id];
    const phone = r && C.last10(o.customer_phone);
    return phone && (heard || []).filter((m) => m.phone === phone).slice(r.known).some((m) => C.readMessage(m.text).kind);
  }).map((o) => o.razorpay_order_id);
}

module.exports = { REPLY_DAYS, MAX, OTHER, replyText, candidates, due, remember, wroteAgain };

'use strict';

/**
 * Book stock health, from what actually happened to orders (owner, 9 Dec 2026):
 * "check the entire order report till date ... how many orders with specific
 * products got delivered, for how many customers raised missing book complaint
 * ... a list of books which actually are in our stock regularly and second
 * which books are mostly out of stock ... notified daily which needs to be
 * ordered from publishers or amazon".
 *
 * Pure functions: callers load the rows (admin-stock-health, the daily
 * restock-alert-scheduled job) and pass them in.
 *
 * Per book, all time:
 *   delivered      orders delivered with this book in them
 *   missing        the customer said this book never came: the book was ticked
 *                  missing on the original (`_missing`, report-missing-books),
 *                  a missing-book replacement carries it, or a "missing item"
 *                  ticket names it (or the order held only this book)
 *   oos_cancel     cancelled as out of stock (admin reason), or cancelled
 *                  because no courier ever picked the parcel up (7-day / 10-day
 *                  unpicked cancels, the stale backlog drain)
 *   part_refund    this book refunded on its own while the rest kept shipping
 *   waiting        open orders with this book that no courier has picked up,
 *                  with the oldest wait
 *
 * fulfilled = delivered - missing. availability = fulfilled / (fulfilled +
 * missing + oos_cancel + part_refund). A book is "in stock regularly" when it
 * has been fulfilled often and rarely failed, "often out of stock" when it
 * fails a lot or orders for it keep waiting.
 */

const DAY = 86400000;
// Open orders older than this are stale rows (no courier update ever came), not
// stock signals -- the same window as the Not Picked Up tab (REPORT_DAYS).
const RECENT_DAYS = 60;
const STUCK_DAYS = 3;

// Orders that never became real orders: nothing about stock can be read off them.
const NOT_PLACED = new Set(['pending', 'payment_failed', 'created', 'abandoned', 'draft', 'failed']);
const CANCELLED = new Set(['cancelled', 'refunded', 'refund_pending', 'refund_failed']);
// Picked up by a courier (or further): the book was physically there.
const MOVED = new Set(['in_transit', 'out_for_delivery', 'delivered', 'rto', 'rto_delivered', 'rto_initiated', 'undelivered', 'lost', 'returned']);
// Statuses an order waits in before a courier takes it.
const OPEN = new Set(['paid', 'confirmed', 'processing', 'cod_pending', 'partial_cod_pending', 'cod_awaiting_confirmation', 'shipped']);

// Cancels that mean "we did not have the book".
const OOS_REASON = /out[ _-]?of[ _-]?stock|no inventory|not in stock|unavailable|stock/i;
const OOS_SOURCE = /no_awb_(?:cod|prepaid)_7_day|stale_backlog_drain|unpicked|auto_cancel_unpicked|not_picked/i;

const MISSING_REPLACEMENT = new Set(['missing_item', 'incomplete_set']);

function lineTitle(item) { return String((item && (item.title || item.name || item.product_name || item.product_title)) || '').replace(/\s+/g, ' ').trim(); }
function lineQty(item) { return Math.max(1, Math.round(Number(item && (item.qty || item.quantity)) || 1)); }
function lineSlug(item) {
  const raw = String((item && (item.slug || item.handle || item.url || item.product_url)) || '').toLowerCase();
  const m = raw.match(/\/product\/([^/?#]+)/);
  return (m ? m[1] : raw.replace(/^\/+|\/+$/g, '')).trim();
}
/** Words only: "Itihasa: A History…" and "itihasa a history…" are one book. */
function titleKey(t) { return String(t || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9ऀ-ॿ؀-ۿ]+/g, ' ').trim(); }

function isReplacement(o) {
  if (String(o && o.source || '').toLowerCase() === 'replacement') return true;
  return (Array.isArray(o && o.cart_items) ? o.cart_items : []).some((i) => i && i._replacement);
}
function replacementReason(o) {
  for (const i of (Array.isArray(o && o.cart_items) ? o.cart_items : [])) if (i && i._replacement) return String(i._replacement.reason || '');
  return '';
}

function isMoved(o) {
  const s = String(o.status || '').toLowerCase();
  if (MOVED.has(s) || o.shipment_moved_at || o.delivered_at) return true;
  const c = String(o.last_courier_status || '').toLowerCase();
  return s === 'shipped' && !!c && !/pending pickup|not picked|awaiting|manifest|booked|pickup (?:scheduled|reattempt|failed)|cancel|lookup failed|ready to ship/.test(c);
}

function oosCancel(o) {
  const s = String(o.status || '').toLowerCase();
  if (!CANCELLED.has(s) || isMoved(o)) return false;
  // The customer's own cancel, in the customer's own words (utils/customer-cancel-reasons).
  if (/^customer/.test(String(o.cancellation_source || ''))) return false;
  return OOS_REASON.test(String(o.cancellation_reason || '')) || OOS_SOURCE.test(String(o.cancellation_source || ''));
}

/** Which of an order's books a missing-item ticket is about. */
function ticketBooks(ticket, lines) {
  if (lines.length === 1) return [lines[0]];
  const text = titleKey(ticket && ticket.message);
  if (!text) return [];
  const named = lines.filter((l) => {
    const words = titleKey(l.title).split(' ').filter((w) => w.length >= 4 && !STOP.has(w));
    if (!words.length) return false;
    const hit = words.filter((w) => text.includes(w)).length;
    return hit >= Math.min(2, words.length);
  });
  return named;
}
const STOP = new Set(['book', 'books', 'novel', 'edition', 'english', 'hindi', 'paperback', 'hardcover', 'with', 'from', 'this', 'that', 'your', 'their', 'about', 'what', 'when', 'have', 'combo', 'roman', 'urdu', 'volume', 'part']);

function refundedTitles(o) {
  const items = Array.isArray(o.refund_items) ? o.refund_items : [];
  return new Set(items.map((i) => titleKey(i && i.title)).filter((t) => t && t !== 'part refund'));
}

/**
 * @param {object} p
 *   orders   rows with: razorpay_order_id, status, created_at, cart_items, tracking_id,
 *            shipment_moved_at, delivered_at, last_courier_status, cancellation_reason,
 *            cancellation_source, refund_items, source
 *   tickets  support tickets with category 'missing_item' (order_id, message)
 *   now      ms
 * @returns {Map<key, book>}
 */
function bookStats({ orders = [], tickets = [], now = Date.now() }) {
  const recentFrom = now - RECENT_DAYS * DAY;
  // A title seen with a slug lends it to bare-title lines (WhatsApp, screenshot orders).
  const slugOfTitle = new Map();
  for (const o of orders) for (const i of (Array.isArray(o.cart_items) ? o.cart_items : [])) {
    const s = lineSlug(i); const t = titleKey(lineTitle(i));
    if (s && t && !slugOfTitle.has(t)) slugOfTitle.set(t, s);
  }
  const keyOf = (i) => { const s = lineSlug(i); const t = titleKey(lineTitle(i)); return s || slugOfTitle.get(t) || (t ? `t:${t}` : ''); };

  const books = new Map();
  const book = (i) => {
    const k = keyOf(i);
    if (!k) return null;
    let b = books.get(k);
    if (!b) {
      b = { key: k, slug: k.startsWith('t:') ? '' : k, titles: new Map(), ordered: 0, copies: 0, delivered: 0, picked: 0, missing: 0, oos_cancel: 0, part_refund: 0,
        waiting_orders: 0, waiting_copies: 0, waiting_oldest_days: 0, waiting_booked: 0, stuck: 0, recent_picked: 0, recent_oos: 0, pickup_days: [], publisher: 0, last_ordered: '', missing_orders: [], oos_orders: [] };
      books.set(k, b);
    }
    const t = lineTitle(i);
    b.titles.set(t, (b.titles.get(t) || 0) + 1);
    if (i && i._publisher_sourced) b.publisher += 1;
    return b;
  };

  const byId = new Map(orders.map((o) => [String(o.razorpay_order_id || ''), o]));
  // Missing-item tickets, per order.
  const ticketsByOrder = new Map();
  for (const t of tickets) {
    if (String(t.category || '') !== 'missing_item' || !t.order_id) continue;
    const list = ticketsByOrder.get(t.order_id) || [];
    list.push(t); ticketsByOrder.set(t.order_id, list);
  }

  for (const o of orders) {
    const s = String(o.status || '').toLowerCase();
    if (NOT_PLACED.has(s) || /payment[ _]?failed/i.test(String(o.cancellation_reason || ''))) continue;
    const lines = (Array.isArray(o.cart_items) ? o.cart_items : []).filter((i) => i && lineTitle(i)).map((i) => ({ item: i, title: lineTitle(i) }));
    if (!lines.length) continue;

    if (isReplacement(o)) {
      // A missing-book replacement names the book that did not come; the
      // original order's own lines are counted when that order is read.
      if (MISSING_REPLACEMENT.has(replacementReason(o))) {
        const orig = String((o.cart_items.find((i) => i && i._replacement) || {})._replacement.original_order_id || '');
        const original = byId.get(orig);
        for (const l of lines) {
          const b = book(l.item); if (!b) continue;
          // Already counted from the original's own `_missing` stamp?
          const stamped = original && (original.cart_items || []).some((i) => i && i._missing === true && keyOf(i) === b.key);
          if (!stamped) { b.missing += 1; b.missing_orders.push(orig || o.razorpay_order_id); }
        }
      }
      continue;
    }

    const moved = isMoved(o);
    const delivered = s === 'delivered' || !!o.delivered_at;
    const oos = oosCancel(o);
    const refunded = refundedTitles(o);
    const created = Date.parse(o.created_at) || 0;
    const recent = created >= recentFrom;
    const open = recent && OPEN.has(s) && !moved && !o.cancellation_requested_at;
    const ageDays = Math.max(0, Math.floor((now - Date.parse(o.created_at)) / DAY)) || 0;
    const tix = ticketsByOrder.get(o.razorpay_order_id) || [];
    const ticketed = new Set();
    for (const t of tix) for (const l of ticketBooks(t, lines)) ticketed.add(l);

    const seen = new Set();
    for (const l of lines) {
      const b = book(l.item); if (!b || seen.has(b.key)) continue;
      seen.add(b.key);
      const qty = lines.filter((x) => keyOf(x.item) === b.key).reduce((n, x) => n + lineQty(x.item), 0);
      b.ordered += 1; b.copies += qty;
      if (!b.last_ordered || String(o.created_at) > b.last_ordered) b.last_ordered = String(o.created_at || '');
      if (moved) {
        b.picked += 1;
        if (recent) b.recent_picked += 1;
        // Order to courier pickup, in days: how long this book usually takes to go out.
        const movedAt = Date.parse(o.shipment_moved_at || o.delivered_at || '') || 0;
        if (movedAt && created && movedAt >= created && recent) b.pickup_days.push((movedAt - created) / DAY);
      }
      const isMissing = l.item._missing === true || ticketed.has(l);
      if (delivered) b.delivered += 1;
      if (isMissing && (delivered || moved)) { b.missing += 1; b.missing_orders.push(o.razorpay_order_id); }
      if (oos) { b.oos_cancel += 1; b.oos_orders.push(o.razorpay_order_id); if (recent) b.recent_oos += 1; }
      if (!oos && refunded.has(titleKey(l.title)) && lines.length > 1) b.part_refund += 1;
      if (open) {
        b.waiting_orders += 1; b.waiting_copies += qty;
        if (String(o.tracking_id || '').trim()) b.waiting_booked += 1;
        b.waiting_oldest_days = Math.max(b.waiting_oldest_days, ageDays);
        if (ageDays >= STUCK_DAYS) b.stuck += 1;
      }
    }
  }

  for (const b of books.values()) {
    b.title = [...b.titles.entries()].sort((x, y) => y[1] - x[1])[0][0];
    delete b.titles;
    b.fulfilled = Math.max(0, b.delivered - b.missing);
    // Missing-book reports per delivered order.
    b.missing_rate = b.delivered ? Math.round((b.missing / b.delivered) * 1000) / 10 : null;
    // The pickup cycle, last 60 days: median days from order to pickup, and the
    // share of recent orders that went out (stuck and stock-cancelled did not).
    const d = b.pickup_days.sort((x, y) => x - y);
    b.pickup_median_days = d.length ? Math.round(d[Math.floor((d.length - 1) / 2)] * 10) / 10 : null;
    b.pickup_samples = d.length;
    delete b.pickup_days;
    const cycle = b.recent_picked + b.stuck + b.recent_oos;
    b.pickup_rate = cycle ? Math.round((b.recent_picked / cycle) * 100) : null;
    const tries = b.fulfilled + b.missing + b.oos_cancel + b.part_refund;
    b.availability = tries ? Math.round((b.fulfilled / tries) * 100) : null;
    b.source = b.publisher > 0 ? 'Publisher' : 'Amazon';
    b.class = classify(b);
  }
  return books;
}

/**
 * Owner, 9 Dec 2026: "often out of stock should be considered via customers
 * reporting missing book and the regular cycle of orders being picked up or
 * getting delivered". So two signals decide:
 *   missing  missing-book reports per delivered order (missing_rate)
 *   cycle    last 60 days: median days from order to courier pickup, and the
 *            share of orders that went out (stuck 3+ days unpicked and
 *            out-of-stock cancels did not)
 *
 * 'short'    missing in 5%+ of deliveries (2+ reports), or the cycle is bad:
 *            under 60% of recent orders went out (2+ not), or pickups usually
 *            take 5+ days
 * 'regular'  delivered 5+ times, missing under 2%, 85%+ of recent orders went
 *            out, and pickup usually within 3 days
 * 'mixed'    in between; 'new' when there is too little to judge
 */
function classify(b) {
  const notOut = b.stuck + (b.recent_oos || 0);
  const badMissing = b.missing >= 2 && b.missing_rate != null && b.missing_rate >= 5;
  const badCycle = (notOut >= 2 && b.pickup_rate != null && b.pickup_rate < 60)
    || (b.pickup_samples >= 3 && b.pickup_median_days >= 5);
  if (badMissing || badCycle) return 'short';
  const enough = b.delivered >= 5;
  if (enough && (b.missing_rate || 0) < 2 && (b.pickup_rate == null || b.pickup_rate >= 85)
    && (b.pickup_median_days == null || b.pickup_median_days <= 3)) return 'regular';
  if (b.delivered + b.missing + notOut < 3) return 'new';
  return 'mixed';
}

/**
 * The daily "order these" list: books in open orders no courier has picked up,
 * where we probably do not hold the copies -- the orders have waited `minDays`+
 * or the book is one we are usually short of. Most copies first.
 */
function restockList(books, { minDays = 2 } = {}) {
  return [...books.values()]
    .filter((b) => b.waiting_copies > 0 && (b.waiting_oldest_days >= minDays || b.class === 'short'))
    .sort((a, b) => (b.waiting_copies - a.waiting_copies) || (b.waiting_oldest_days - a.waiting_oldest_days))
    .map((b) => ({
      title: b.title, slug: b.slug, copies: b.waiting_copies, orders: b.waiting_orders, booked: b.waiting_booked,
      oldest_days: b.waiting_oldest_days, class: b.class, availability: b.availability, delivered: b.delivered,
      failures: b.missing + b.oos_cancel + b.part_refund, stuck: b.stuck, recent_picked: b.recent_picked, pickup_rate: b.pickup_rate, pickup_median_days: b.pickup_median_days, missing: b.missing, missing_rate: b.missing_rate, source: b.source,
    }));
}

const CLASS_LABEL = { regular: 'In stock regularly', short: 'Often out of stock', mixed: 'Sometimes short', new: 'Too little history' };

module.exports = { RECENT_DAYS, STUCK_DAYS, bookStats, restockList, classify, titleKey, isMoved, oosCancel, ticketBooks, CLASS_LABEL };

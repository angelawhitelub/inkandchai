/**
 * Cancel a NimbusPost shipment by AWB.
 *
 * Endpoint: POST https://api.nimbuspost.com/v1/shipments/cancel
 * Auth:     Bearer token from POST /v1/users/login (email + password)
 * Body:     { awb: "<tracking-id>" }
 *
 * Fires when a customer self-cancels an order on the website AFTER we've
 * already pushed it to NimbusPost. Skips if there's no AWB — nothing to cancel
 * upstream (order was still sitting pre-push in our DB).
 *
 * Never throws — cancellation must not be blocked by a NimbusPost hiccup. On
 * failure we log and return a diagnostic result so the caller can attach it to
 * the owner notification email if needed.
 */

const { cancelNimbusOrderForGood } = require('./nimbuspost-order-cancel');

const NP_BASE = 'https://api.nimbuspost.com/v1';

async function npAuthenticate() {
  const email    = process.env.NIMBUSPOST_EMAIL;
  const password = process.env.NIMBUSPOST_PASSWORD;
  if (!email || !password) throw new Error('NIMBUSPOST_EMAIL / NIMBUSPOST_PASSWORD env vars not set');

  const res = await fetch(`${NP_BASE}/users/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  let data; try { data = await res.json(); } catch { data = {}; }
  const token = data.data || data.token;
  if (!res.ok || !token) throw new Error(`NimbusPost auth failed: ${JSON.stringify(data)}`);
  return token;
}

/**
 * @param {string} awb
 * @returns {Promise<{ok:boolean, alreadyCancelled?:boolean, error?:string, data?:any}>}
 */
/**
 * Map a v2 cancel-for-good result onto the { ok, alreadyCancelled, error }
 * shape every caller of this file already reads.
 */
function fromForGood(r) {
  return { ok: !!r.ok, alreadyCancelled: !!r.alreadyCancelled, error: r.ok ? undefined : (r.error || r.message), data: r, forGood: true };
}

/**
 * Stop the NimbusPost order behind this AWB.
 *
 * Since 15 Nov 2026 this cancels the ORDER for good (v2, scope "order", see
 * utils/nimbuspost-order-cancel), plus any re-push of the same order number:
 * a bare shipment cancel puts the order back in New and the next bulk Ship
 * books it again. Falls back to the v1 shipment cancel only when v2 is not set
 * up or does not know the AWB.
 *
 * opts.siblings=false: cancel only the order behind this AWB (stray-AWB tool,
 * where the same order number is live with another booking that must stay).
 */
async function cancelNimbusShipment(awb, opts = {}) {
  const tracking = String(awb || '').trim();
  if (!tracking) return { ok: false, error: 'No AWB provided' };

  const forGood = await cancelNimbusOrderForGood({ awb: tracking, orderNumber: opts.orderNumber, siblings: opts.siblings !== false, reason: opts.reason });
  if (forGood.handled) return fromForGood(forGood);
  if (forGood.error && !/not configured|not found/i.test(forGood.error)) console.warn('[nimbuspost-cancel] v2 cancel unavailable, using v1 shipment cancel:', forGood.error);

  try {
    const token = await npAuthenticate();
    const res = await fetch(`${NP_BASE}/shipments/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ awb: tracking }),
    });
    let data; try { data = await res.json(); } catch { data = {}; }

    // NimbusPost sometimes returns 200 with { status: false, message: "..." }
    // for already-cancelled shipments — treat those as idempotent success.
    const msg = String(data.message || '').toLowerCase();
    if (msg.includes('already') && msg.includes('cancel')) {
      return { ok: true, alreadyCancelled: true, data };
    }
    if (!res.ok || data.status === false) {
      return { ok: false, error: data.message || `HTTP ${res.status}`, data };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Cancel an UNSHIPPED order sitting in the NimbusPost seller panel (no AWB yet).
 *
 * These are created via the seller-panel Orders API
 * (ship.nimbuspost.com/api/orders/create, NP-API-KEY, multipart) when we
 * auto-push a new COD order. A courier-less panel order can't be cancelled via
 * /v1/shipments/cancel (that needs an AWB), so we find the panel row by our own
 * order_number (the IC-… id we sent on create), then cancel by NimbusPost's
 * internal panel order id.
 *
 * The seller-panel Orders cancel endpoint isn't in NimbusPost's public docs, so
 * this is best-effort: on any non-success the caller falls back to alerting the
 * store owner to cancel the order manually in the panel. Never throws.
 *
 * @param {string} orderNumber  the IC-… order id used as order_number on push
 * @returns {Promise<{ok:boolean, alreadyCancelled?:boolean, error?:string, data?:any}>}
 */
const NP_PANEL_BASE = 'https://ship.nimbuspost.com/api';
const NP_PANEL_ORDERS_URL = `${NP_PANEL_BASE}/orders`;
const NP_MAX_PAGE = 50;
const NP_SCAN_PAGES = 5;

function normalizeOrderNumber(value) {
  return String(value ?? '').trim().toUpperCase();
}

function orderRowsFromResponse(payload) {
  const candidates = [
    payload?.data?.data,
    payload?.data?.orders,
    payload?.data,
    payload?.orders,
    payload?.results,
    payload,
  ];
  return candidates.find(Array.isArray) || [];
}

function orderNumberFromRow(row) {
  return normalizeOrderNumber(
    row?.order_number || row?.order_no || row?.channel_order_id ||
    row?.channel_order_number || row?.order_reference ||
    row?.order?.order_number || row?.order_id
  );
}

function orderIdFromRow(row) {
  const id =
    row?.id || row?.order_id || row?.np_order_id || row?.nimbuspost_order_id ||
    row?.order?.id || row?.order?.order_id;
  return id === null || id === undefined ? '' : String(id).trim();
}

function awbFromRow(row) {
  return String(
    row?.awb_number || row?.awb || row?.tracking_number ||
    row?.shipment?.awb_number || row?.shipment?.awb || ''
  ).trim();
}

async function findNimbusOrder(orderNumber, apiKey) {
  const target = normalizeOrderNumber(orderNumber);
  const perPage = 100;
  const lastPage = Math.min(NP_SCAN_PAGES, NP_MAX_PAGE);

  for (let page = 1; page <= lastPage; page++) {
    const url = new URL(NP_PANEL_ORDERS_URL);
    url.searchParams.set('page', String(page));
    url.searchParams.set('per_page', String(perPage));
    url.searchParams.set('sort', 'desc');
    url.searchParams.set('sort_by', 'id');

    const response = await fetch(url, {
      headers: { 'Accept': 'application/json', 'NP-API-KEY': apiKey },
    });
    const text = await response.text();
    let payload;
    try { payload = text ? JSON.parse(text) : {}; } catch (_) { payload = { message: text }; }

    if (!response.ok || payload.status === false || payload.success === false || payload.error) {
      const msg = JSON.stringify(payload).toLowerCase();
      if (response.status === 404 && /(page|sort).*(must|one of|less than)/.test(msg)) break;
      throw new Error(`NimbusPost order lookup failed (${response.status}): ${JSON.stringify(payload).slice(0, 500)}`);
    }

    const rows = orderRowsFromResponse(payload);
    const hit = rows.find(row => orderNumberFromRow(row) === target);
    if (hit) return hit;
    if (rows.length < perPage) break;
  }

  return null;
}

async function cancelNimbusOrder(orderNumber, opts = {}) {
  const num = String(orderNumber || '').trim();
  if (!num) return { ok: false, error: 'No order_number provided' };

  // v2 first: cancels the order for good, booked or not, and every re-push of it.
  const forGood = await cancelNimbusOrderForGood({ orderNumber: num, reason: opts.reason });
  if (forGood.handled) return fromForGood(forGood);
  // v2 looked it up and NimbusPost has no such order: never pushed there (an
  // XpressBees order, or cancelled minutes after it was placed), so there is
  // nothing to cancel. Before 1 Dec 2026 this was mailed to the owner as
  // "auto-cancel failed -- cancel it manually" (IC-20261130-2K1MJ). A failed
  // LOOKUP is still a failure.
  const v2Missing = forGood.error === 'Not found in NimbusPost';
  const notThere = { ok: true, notFound: true, skipped: 'not in NimbusPost',
    message: `${num} is not in NimbusPost, so there was nothing to cancel there.` };
  const key = process.env.NIMBUSPOST_API_KEY;
  if (!key) return v2Missing ? notThere : { ok: false, error: 'NIMBUSPOST_API_KEY not configured' };

  try {
    const panelOrder = await findNimbusOrder(num, key);
    if (!panelOrder) {
      if (v2Missing) return notThere;
      return { ok: false, error: `NimbusPost panel order not found for order_number ${num}` };
    }

    const awb = awbFromRow(panelOrder);
    if (awb) {
      return await cancelNimbusShipment(awb);
    }

    const panelId = orderIdFromRow(panelOrder);
    if (!panelId) {
      return { ok: false, error: `NimbusPost panel order id missing for order_number ${num}`, data: panelOrder };
    }

    // POST /api/orders/cancel accepts ONLY multipart/form-data — NimbusPost
    // rejects JSON and x-www-form-urlencoded with
    // "Invalid Content-Type. Only multipart/form-data; boundary= is allowed."
    // Build a real FormData and let fetch set Content-Type WITH the boundary;
    // setting the header manually strips the boundary and triggers that error.
    // (The earlier "id is required" came from a hand-rolled body without a
    // proper multipart boundary, not from the endpoint disliking multipart.)
    const idNum = Number(panelId);
    const idValue = Number.isFinite(idNum) ? String(idNum) : String(panelId);

    const form = new FormData();
    form.append('id', idValue);

    const res = await fetch(`${NP_PANEL_BASE}/orders/cancel`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'NP-API-KEY': key }, // no Content-Type — fetch adds boundary
      body: form,
    });
    let data; try { data = await res.json(); } catch { data = {}; }

    const msg = String(data.message || '').toLowerCase();
    if (msg.includes('already') && msg.includes('cancel')) {
      return { ok: true, alreadyCancelled: true, data };
    }
    if (!res.ok || data.status === false || data.success === false) {
      return { ok: false, error: data.message || `HTTP ${res.status}`, data };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function shipmentStatusFromRow(row) {
  const candidates = [
    row?.current_status, row?.shipment_status, row?.status_name, row?.order_status,
    row?.shipment?.current_status, row?.shipment?.shipment_status, row?.shipment?.status,
    typeof row?.status === 'string' ? row.status : '',
  ];
  return String(candidates.find(value => value !== null && value !== undefined && String(value).trim()) || '').trim();
}

/**
 * Fail-closed live check used before automatic cancellation. A stale order is
 * cancellable only when the NimbusPost panel itself still reports a pre-pickup
 * state. Unknown/not-found rows are never treated as safe to cancel.
 */
async function inspectNimbusOrder(orderNumber) {
  const key = process.env.NIMBUSPOST_API_KEY;
  if (!key) return { ok: false, found: false, error: 'NIMBUSPOST_API_KEY not configured' };
  try {
    const row = await findNimbusOrder(orderNumber, key);
    if (!row) return { ok: true, found: false, error: 'Order not found in the first 500 NimbusPost panel rows' };
    const status = shipmentStatusFromRow(row);
    const normalized = status.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const moved = /\b(shipped|dispatch|picked|pickup done|in transit|out for delivery|delivered|rto|return to origin|ndr|undelivered|lost)\b/.test(normalized);
    const prePickup = /\b(booked|manifest|pickup scheduled|pickup pending|ready to ship|new|pending|awb assigned)\b/.test(normalized);
    return { ok: true, found: true, status, moved, prePickup, row };
  } catch (error) {
    return { ok: false, found: false, error: error.message };
  }
}

/**
 * Every NimbusPost panel row, newest first, as far back as NP_SCAN_PAGES allows.
 *
 * findNimbusOrder above walks the same pages looking for ONE order and stops as
 * soon as it finds it. The cancelled-orders sweep needs the whole window, so
 * this returns the rows instead of searching them. Same paging, same early
 * break on NimbusPost's "page out of range" 404.
 *
 * @param {string} apiKey
 * @param {number} [pages] how many pages of 100 to pull (default NP_SCAN_PAGES)
 * @returns {Promise<Array<object>>}
 */
async function listNimbusOrders(apiKey, pages = NP_SCAN_PAGES) {
  const perPage = 100;
  const lastPage = Math.min(pages, NP_MAX_PAGE);

  // Pages are fetched in PARALLEL, not in sequence. findNimbusOrder walks pages
  // one at a time because it stops the moment it finds its order; this wants the
  // whole window, and serial paging cost ~1s a page -- 5 pages already used half
  // the function's budget and the deeper scans could not have finished at all.
  const fetchPage = async (page) => {
    const url = new URL(NP_PANEL_ORDERS_URL);
    url.searchParams.set('page', String(page));
    url.searchParams.set('per_page', String(perPage));
    url.searchParams.set('sort', 'desc');
    url.searchParams.set('sort_by', 'id');

    const response = await fetch(url, {
      headers: { 'Accept': 'application/json', 'NP-API-KEY': apiKey },
    });
    const text = await response.text();
    let payload;
    try { payload = text ? JSON.parse(text) : {}; } catch (_) { payload = { message: text }; }

    if (!response.ok || payload.status === false || payload.success === false || payload.error) {
      const msg = JSON.stringify(payload).toLowerCase();
      // Past the last page. Expected when the panel holds fewer rows than asked
      // for, so it ends this page rather than failing the whole scan.
      if (response.status === 404 && /(page|sort).*(must|one of|less than)/.test(msg)) return [];
      throw new Error(`NimbusPost order list failed (${response.status}): ${JSON.stringify(payload).slice(0, 300)}`);
    }
    return orderRowsFromResponse(payload);
  };

  const pageNumbers = Array.from({ length: lastPage }, (_, i) => i + 1);
  const settled = await Promise.all(pageNumbers.map(n => fetchPage(n)));
  return settled.flat();
}

// A panel row NimbusPost itself considers cancelled. Deliberately narrow: this
// drives a money action, so "cancel" must be the actual status word and not a
// substring of something else. "auto cancelled", "cancelled by system" and
// "shipment auto cancelled" all match; "cancellation requested" does not, since
// that is a request and not a completed cancellation.
const NP_CANCELLED_RE = /\b(cancell?ed)\b/i;

function rowIsCancelled(row) {
  const status = shipmentStatusFromRow(row);
  if (!status) return false;
  if (/cancellation\s+requested/i.test(status)) return false;
  return NP_CANCELLED_RE.test(status);
}

/**
 * Bulk-track shipments by AWB.
 *
 * POST /v1/shipments/track/bulk  { awb: [...] }  -- 25 AWBs a call.
 *
 * This is what the cancelled-orders sweep runs on, and it exists because
 * listNimbusOrders cannot answer the question the sweep is actually asking.
 * That one pages the seller panel sorted by id DESC, i.e. newest-CREATED first
 * -- but NimbusPost's nightly job auto-cancels shipments that were never picked
 * up, which are by definition the OLD ones. A shipment booked ten days ago and
 * cancelled last night sits hundreds of rows deep, so a newest-first window
 * structurally cannot see it. Asking about a known list of AWBs has no window
 * at all.
 *
 * Rows come back with awb_number, order_number, status, event_time,
 * courier_name and payment_type. Never throws for a single bad chunk -- a
 * failed chunk yields no rows rather than losing the whole sweep.
 *
 * @param {string[]} awbs
 * @returns {Promise<Array<object>>}
 */
const NP_TRACK_CHUNK = 25;
const NP_TRACK_CONCURRENCY = 8;

async function trackNimbusShipments(awbs) {
  const list = [...new Set((awbs || []).map(a => String(a || '').trim()).filter(Boolean))];
  if (!list.length) return [];

  const token = await npAuthenticate();
  const chunks = [];
  for (let i = 0; i < list.length; i += NP_TRACK_CHUNK) chunks.push(list.slice(i, i + NP_TRACK_CHUNK));

  const fetchChunk = async (chunk) => {
    try {
      const res = await fetch(`${NP_BASE}/shipments/track/bulk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ awb: chunk }),
      });
      let data; try { data = await res.json(); } catch { data = {}; }
      if (!res.ok || data.status === false) return [];
      const rows = data.data;
      if (Array.isArray(rows)) return rows;
      if (rows && typeof rows === 'object') return Object.values(rows);
      return [];
    } catch (_) {
      return [];
    }
  };

  // Bounded concurrency: 60-odd chunks all at once gets throttled, and serial
  // paging would not finish inside the function budget.
  const out = [];
  for (let i = 0; i < chunks.length; i += NP_TRACK_CONCURRENCY) {
    const wave = chunks.slice(i, i + NP_TRACK_CONCURRENCY);
    const settled = await Promise.all(wave.map(fetchChunk));
    out.push(...settled.flat());
  }
  return out;
}

module.exports = {
  npAuthenticate, cancelNimbusShipment, cancelNimbusOrder, inspectNimbusOrder,
  listNimbusOrders, rowIsCancelled, shipmentStatusFromRow, trackNimbusShipments,
  orderNumberFromRow, awbFromRow, orderIdFromRow,
};

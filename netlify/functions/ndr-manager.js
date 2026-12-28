/**
 * NDR manager (owner, 3 Dec 2026). Rules: utils/ndr-manager.js.
 *
 * Admin (owner):
 *   POST {action:'list'}                      every open XpressBees NDR, matched to our
 *                                             order, with the AI read and the action
 *   POST {action:'submit', items:[{awb, action, data}]}
 *                                             sends those actions to XpressBees
 *   POST {action:'settings', auto?}           automatic sending switch (default OFF)
 *   POST {action:'address_asks'}              preview: who would be asked for a full
 *                                             address (utils/ndr-address-ask)
 *   POST {action:'address_asks', send:true, awbs:[..]}  email exactly these now
 *
 * NimbusPost (owner, 5 Dec 2026): its open NDRs (GET /v2/ndr tab=pending_action)
 * join the same list with courier 'nimbuspost', go through the same rules, and
 * are sent one by one to POST /v2/ndr/{awb}/action (re-attempt, with a new
 * phone or address when that is the action). We never send 'rto'.
 *
 * Cron (hourly): reads the NDR list, keeps the AI reads, and only when the
 * switch is ON sends the actions marked automatic, once per AWB per attempt.
 */
'use strict';

const { requireAdmin, getAdminPayload } = require('./utils/admin-auth');
const N = require('./utils/ndr-manager');
const addressAsk = require('./utils/ndr-address-ask');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const MAX_PAGES = 20;
const PER_PAGE = 250;   // XpressBees' most per page
const AI_PER_RUN = 40;
const AI_TTL = 14 * 86400;

function realDeps() {
  const { createClient } = require('@supabase/supabase-js');
  const xb = require('./utils/xpressbees');
  return {
    db: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } }),
    store: require('@netlify/blobs').getStore(N.STORE),
    ndrList: (o) => xb.ndrList(o),
    ndrCreate: (a) => xb.ndrCreate(a),
    aiRead: (a) => N.aiRead(a),
    noteNdrs: (rows) => require('./utils/returned-address').noteNdrs(rows),
    normalizePhone: (p) => require('./utils/whatsapp').normalizePhone(p),
    now: () => Date.now(),
    // Owner, 8 Dec 2026 "further utilise tickets for NDR management": tell
    // the customer on their ticket what we asked the courier to do.
    ticketReply: async (ticketId, message, note) => {
      const A = require('./utils/support-ticket-actions');
      const tdeps = require('./utils/support-ticket-deps').realDeps();
      const res = await A.staffReply(tdeps, { id: ticketId, message, status: 'in_progress' });
      if (res.status === 200 && note) {
        await tdeps.db.from('support_ticket_events').insert({ ticket_id: ticketId, actor: 'system', kind: 'note', internal: true, body: note, attachments: [], created_at: new Date(Date.now() + 1).toISOString() }).then(() => {}, () => {});
      }
      return res;
    },
    ...askDeps(),
    ...npDeps(),
  };
}

/** Sending the full-address question. */
function askDeps() {
  const wa = require('./utils/whatsapp');
  return {
    // The template may have been made as English (en) or English US (en_US).
    sendTemplate: async (m) => {
      const res = await wa.sendWhatsApp({ ...m, lang: 'en' });
      return res && !res.ok && res.data?.error?.code === 132001 ? wa.sendWhatsApp({ ...m, lang: 'en_US' }) : res;
    },
    sendText: wa.sendText,
    sendEmail: (m) => require('./utils/email').sendEmail(m),
    isOptedOut: (db, phone) => require('./utils/bot-optout').isOptedOut(db, wa.normalizePhone(phone)),
    logMessage: async function logMessage(phone, message) {
      await this.db.from('bot_messages').insert({ customer_phone: wa.normalizePhone(phone), role: 'bot', message, created_at: new Date().toISOString() });
    },
  };
}

/** NimbusPost calls, or nothing when its API key is not set. */
function npDeps() {
  const np = require('./utils/nimbuspost-v2');
  if (!np.configured()) return {};
  const call = np.makeV2Caller();
  return {
    npNdrList: (o) => np.ndrList(call, o),
    npNdrAction: (awb, body) => np.ndrAction(call, awb, body),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

const NP_GAP_MS = 1100;   // NimbusPost: 60 requests a minute per key
// NimbusPost reason codes, used when a row has no remark text.
const NP_CODES = {
  UND01: 'Address Incomplete/Incorrect', UND02: 'COD amount not ready', UND03: 'Customer not Available', UND04: 'Customer not Contactable',
  UND05: 'Customer Refused Delivery', UND06: 'Customer requested future delivery', UND07: 'Door/Premises/Office Closed', UND08: 'Entry Restricted Area',
  UND09: 'Out of Delivery Area', UND10: 'Payment/Qty/Bill Dispute', UND11: 'Customer did not show ID card', UND12: 'Customer Requested Open Delivery',
  UND13: 'Customer Requested Self Pickup', UND14: 'Customer Refused Delivery - OTP Verified', UND15: 'Delivery Exception', UND16: 'Local Holiday',
  UND17: 'Act of God/Natural Calamity', UND18: 'Not Attempted', UND19: 'OTP Not Available',
};

const npName = (v) => (v && typeof v === 'object' ? String(v.name || v.courier_name || v.display_name || '') : String(v || ''));

/** A NimbusPost NDR row in the XpressBees shape the rules read. */
function npToNdr(r) {
  const hist = Array.isArray(r && r.reason_history) ? r.reason_history : [];
  const lastCode = hist.length ? String(hist[hist.length - 1].remarks_code || hist[0].remarks_code || '') : String(r?.remarks_code || r?.failure_reason || '');
  const when = Date.parse(r?.last_attempt_date || '') || null;
  return {
    awb_number: String(r?.awb || r?.awb_number || '').trim(),
    event_date: when ? N.istDate(when) : '',
    courier_remarks: String(r?.remarks || NP_CODES[lastCode] || lastCode || ''),
    total_attempts: Number(r?.attempt_count) || 0,
    courier: 'nimbuspost',
    courier_name: npName(r?.courier_name) || npName(r?.courier) || npName(r?.shipment && r.shipment.courier_name),
    np_actions: Array.isArray(r?.available_actions) ? r.available_actions.map(String) : null,
    np_order: String(r?.order_id || r?.order_number || ''),
  };
}

async function allNdrs(deps, meta = {}) {
  const seen = new Map();
  try {
    await xbNdrs(deps, meta, seen);
  } catch (e) {
    // XpressBees down: still manage NimbusPost's, and say so on the page.
    if (!deps.npNdrList) throw e;
    meta.xb_error = String(e.message || e).slice(0, 200);
  }
  if (deps.npNdrList) {
    try {
      let added = 0;
      for (const r of await deps.npNdrList({})) {
        const n = npToNdr(r);
        if (!n.awb_number || seen.has(n.awb_number)) continue;
        seen.set(n.awb_number, n); added += 1;
      }
      meta.np = { count: added };
    } catch (e) {
      meta.np = { error: String(e.message || e).slice(0, 200) };
    }
  }
  if (!meta.xb_error) await xbNdrsBackstop(deps, meta, seen);
  return [...seen.values()];
}

async function xbNdrs(deps, meta, seen) {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const rows = await deps.ndrList({ page, perPage: PER_PAGE });
    meta.pages = page;
    let fresh = 0;
    for (const r of rows || []) {
      const awb = String(r.awb_number || '').trim();
      if (!awb) continue;
      if (!seen.has(awb)) fresh += 1;
      // Several rows for one AWB: the latest attempt wins.
      const prev = seen.get(awb);
      if (!prev || (Number(r.total_attempts) || 0) >= (Number(prev.total_attempts) || 0)) seen.set(awb, { ...r, awb_number: awb });
    }
    // A full page that adds nothing new: the page number is being ignored and
    // there may be more than one page holds. Shown on the admin page.
    if (rows && rows.length >= PER_PAGE && !fresh) meta.capped = seen.size;
    if (!rows || rows.length < PER_PAGE || !fresh) break;
  }
}

async function xbNdrsBackstop(deps, meta, seen) {
  // The plain list stops at 250 (3 Dec 2026), so also ask by AWB for our own
  // XpressBees parcels that look stuck at delivery and the list did not show.
  if (deps.db) {
    try {
      const mine = (await ourOpenAwbs(deps.db, deps.now())).filter((a) => !seen.has(a));
      const extra = await ndrsFor(deps, mine);
      for (const r of extra) seen.set(r.awb_number, r);
      meta.by_awb = { asked: mine.length, found: extra.length };
    } catch (e) {
      console.warn('[ndr] AWB lookup skipped:', e.message);
      meta.by_awb = { error: String(e.message || e).slice(0, 160) };
    }
  }
  return [...seen.values()];
}

const AWB_BATCH = 50;
const FAILED_SCAN = /exception|undeliver|ndr|fail|not deliver|refus|attempt|reschedul|future delivery|not available|door ?lock/i;

/** Our XpressBees AWBs of the last 30 days that may carry an NDR. */
async function ourOpenAwbs(db, now) {
  const since = new Date(now - 30 * 86400000).toISOString();
  const { data, error } = await db.from('orders').select('tracking_id,courier_name,status,last_courier_status')
    .in('status', ['out_for_delivery', 'shipped', 'in_transit']).gte('created_at', since).not('tracking_id', 'is', null).limit(5000);
  if (error) throw new Error(`orders lookup failed: ${error.message}`);
  return [...new Set((data || []).filter((o) => /xpress/i.test(String(o.courier_name || '')))
    .filter((o) => o.status === 'out_for_delivery' || FAILED_SCAN.test(String(o.last_courier_status || '')))
    .map((o) => String(o.tracking_id).trim()).filter(Boolean))];
}

/** NDR rows for exactly these AWBs (anything else XpressBees sends back is dropped). */
async function ndrsFor(deps, awbs) {
  const out = new Map();
  for (let i = 0; i < awbs.length; i += AWB_BATCH) {
    const want = new Set(awbs.slice(i, i + AWB_BATCH));
    const rows = await deps.ndrList({ awbNumbers: [...want], perPage: PER_PAGE });
    for (const r of rows || []) {
      const awb = String(r.awb_number || '').trim();
      if (!want.has(awb)) continue;
      const prev = out.get(awb);
      if (!prev || (Number(r.total_attempts) || 0) >= (Number(prev.total_attempts) || 0)) out.set(awb, { ...r, awb_number: awb });
    }
  }
  return [...out.values()];
}

/** The latest record for an AWB, including ones kept under the old per-attempt keys. */
async function readRecord(store, awb) {
  const keys = [N.recordKey(awb), ...N.legacyKeys(awb)];
  let best = null;
  for (const r of await Promise.all(keys.map((k) => store.get(k, { type: 'json' }).catch(() => null)))) {
    if (r && (!best || String(r.at || '') > String(best.at || ''))) best = r;
  }
  return best;
}

async function ordersByAwb(db, awbs) {
  const map = new Map();
  for (let i = 0; i < awbs.length; i += 150) {
    const { data, error } = await db.from('orders').select('*').in('tracking_id', awbs.slice(i, i + 150));
    if (error) throw new Error(`orders lookup failed: ${error.message}`);
    for (const o of data || []) map.set(String(o.tracking_id).trim(), o);
  }
  return map;
}

async function messagesByPhone(deps, phones, sinceIso) {
  const map = new Map();
  const list = [...new Set(phones.filter(Boolean))];
  for (let i = 0; i < list.length; i += 150) {
    const { data, error } = await deps.db.from('bot_messages').select('customer_phone,message,created_at')
      .in('customer_phone', list.slice(i, i + 150)).eq('role', 'user').gte('created_at', sinceIso).order('created_at', { ascending: true }).limit(2000);
    if (error) { console.warn('[ndr] messages unreadable:', error.message); return map; }
    for (const m of data || []) {
      if (!map.has(m.customer_phone)) map.set(m.customer_phone, []);
      map.get(m.customer_phone).push(m);
    }
  }
  return map;
}

// Ticket messages count from a few days BEFORE the failure: customers often
// write first ("my mobile number is …", TKT-T98G25, 7 Dec) and the courier
// fails the next day.
const RTO_ONLY = /only '?rto'? (instruction|action)s? (is |are )?allowed/i;
const TICKET_LOOKBACK_DAYS = 5;

/** order id -> customer messages on its support tickets, as { message, created_at, ticket_id, ticket_no, ticket_status }. */
async function ticketMessagesByOrder(deps, orderIds, sinceIso) {
  const map = new Map();
  const ids = [...new Set(orderIds.filter(Boolean))];
  try {
    const tickets = [];
    for (let i = 0; i < ids.length; i += 150) {
      const { data, error } = await deps.db.from('support_tickets').select('id,ticket_no,order_id,status')
        .in('order_id', ids.slice(i, i + 150)).limit(2000);
      if (error) throw new Error(error.message);
      tickets.push(...(data || []));
    }
    if (!tickets.length) return map;
    const byId = new Map(tickets.map((t) => [t.id, t]));
    const tids = [...byId.keys()];
    for (let i = 0; i < tids.length; i += 150) {
      const { data, error } = await deps.db.from('support_ticket_events').select('ticket_id,actor,kind,body,created_at')
        .in('ticket_id', tids.slice(i, i + 150)).eq('actor', 'customer').in('kind', ['created', 'message'])
        .gte('created_at', sinceIso).order('created_at', { ascending: true }).limit(3000);
      if (error) throw new Error(error.message);
      for (const e of data || []) {
        const t = byId.get(e.ticket_id);
        if (!t || !e.body) continue;
        if (!map.has(t.order_id)) map.set(t.order_id, []);
        map.get(t.order_id).push({ message: `[ticket ${t.ticket_no}] ${String(e.body).slice(0, 500)}`, created_at: e.created_at, ticket_id: t.id, ticket_no: t.ticket_no, ticket_status: t.status });
      }
    }
  } catch (e) { console.warn('[ndr] ticket messages unreadable:', e.message); }
  return map;
}

/** Every NDR with its order, AI read, decision and what was already sent. */
async function build(deps, { aiBudget = AI_PER_RUN } = {}) {
  const now = deps.now();
  const meta = {};
  const ndrs = await allNdrs(deps, meta);
  const orders = await ordersByAwb(deps.db, ndrs.map((n) => n.awb_number));
  const oldest = ndrs.reduce((m, n) => (n.event_date && n.event_date < m ? n.event_date : m), N.istDate(now));
  const msgs = await messagesByPhone(deps, [...orders.values()].map((o) => deps.normalizePhone(o.customer_phone)), `${oldest}T00:00:00Z`);
  const lookback = TICKET_LOOKBACK_DAYS * 86400e3;
  const tmsgs = await ticketMessagesByOrder(deps, [...orders.values()].map((o) => o.razorpay_order_id),
    new Date((Date.parse(`${oldest}T00:00:00Z`) || now) - lookback).toISOString());
  const rows = [];
  let aiCalls = 0;
  for (const ndr of ndrs) {
    const order = orders.get(ndr.awb_number) || null;
    const rec = await readRecord(deps.store, ndr.awb_number);
    // Shown when it covers this failure, or when it was refused (so it can be retried).
    const sent = rec && (N.covers(rec, ndr, now) || !rec.ok) ? rec : null;
    const asked = order && N.ruleReason(ndr.courier_remarks) === 'address_issue' ? await addressAsk.read(deps, ndr.awb_number) : null;
    const phone = order ? deps.normalizePhone(order.customer_phone) : null;
    const since = Date.parse(`${ndr.event_date}T00:00:00Z`) || 0;   // the failure day onwards
    const onTickets = order ? (tmsgs.get(order.razorpay_order_id) || []).filter((m) => Date.parse(m.created_at) >= since - lookback) : [];
    const mine = [...(msgs.get(phone) || []).filter((m) => Date.parse(m.created_at) >= since), ...onTickets]
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    // The newest unresolved ticket on the order: where we tell the customer what we did.
    const ticket = order ? [...(tmsgs.get(order.razorpay_order_id) || [])].reverse().find((m) => m.ticket_status !== 'closed') : null;
    // The AI reads only what changed: new customer messages or a new attempt.
    const aiKey = `ai:${ndr.awb_number}:${Number(ndr.total_attempts) || 0}:${mine.length}`;
    let ai = await deps.store.get(aiKey, { type: 'json' }).catch(() => null);
    const worthAsking = order && !sent && (mine.length || N.ruleReason(ndr.courier_remarks) === 'other');
    if (!ai && worthAsking && aiCalls < aiBudget) {
      aiCalls += 1;
      ai = await deps.aiRead({ ndr, order, messages: mine, now });
      if (ai) await deps.store.setJSON(aiKey, ai, { ttl: AI_TTL }).catch(() => {});
    }
    let d = N.decide({ ndr, order, ai: { ...(ai || {}), ...(asked && asked.address ? { address: asked.address } : {}) }, now, addressConfirmed: !!asked && asked.state === 'confirmed' });
    // NimbusPost says per row what it will take; no re-attempt offered = nothing to send.
    if (d.action && ndr.np_actions && !ndr.np_actions.includes('reattempt')) {
      d = { action: null, why: `NimbusPost offers no re-attempt for this one (${ndr.np_actions.join(', ') || 'no actions'})`, auto: false, reason: d.reason };
    }
    // The courier already said it will only return this parcel (e.g. Delhivery after 3 attempts): asking again just gets refused.
    if (d.action && rec && !rec.ok && RTO_ONLY.test(rec.message || '')) {
      d = { action: null, why: `Courier allows only a return now: ${String(rec.message).slice(0, 120)}`, auto: false, reason: d.reason };
    }
    rows.push({
      awb: ndr.awb_number, courier: ndr.courier || 'xpressbees', courier_name: ndr.courier_name || '', event_date: ndr.event_date, remark: ndr.courier_remarks || '', attempts: Number(ndr.total_attempts) || 0,
      order_id: order ? (order.razorpay_order_id || order.id) : null,
      customer: order ? String(order.customer_name || '') : '', phone: order ? N.last10(order.customer_phone) : '',
      address: order ? String(order.customer_address || '').slice(0, 300) : '',
      status: order ? order.status : null, payment: order ? (order.payment_method || order.payment_mode || '') : '',
      asked: order ? { choice: order.delivery_failed_choice || '', reason: order.delivery_failed_reason || '', date: order.delivery_failed_future_date || '', alt: order.delivery_failed_alt_phone || '', state: order.delivery_failed_state || '' } : null,
      said: mine.slice(-3).map((m) => String(m.message).slice(0, 300)),
      ticket: ticket ? { id: ticket.ticket_id, no: ticket.ticket_no } : null,
      ai: ai ? { reason: ai.reason, summary: ai.summary, wants: ai.customer_wants || '' } : null,
      reason: d.reason, reason_label: N.REASONS[d.reason] || d.reason,
      action: d.action, data: d.data || null, why: d.why, auto: !!d.auto, wait: !!d.wait, needs_owner: !!d.needs_owner,
      address_ask: asked ? { state: asked.state, at: asked.asked_at } : null,
      sent,
    });
  }
  return { rows, orders, ai_calls: aiCalls, capped: meta.capped || null, by_awb: meta.by_awb || null, np: meta.np || null, xb_error: meta.xb_error || null };
}

/** Checks one requested action before it goes to XpressBees. */
function validItem(item, today) {
  const awb = String(item.awb || '').trim();
  if (!/^\w{8,20}$/.test(awb)) return 'bad AWB';
  const d = item.data || {};
  if (item.action === 're-attempt') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d.re_attempt_date || ''))) return 'needs a date';
    if (d.re_attempt_date <= today || d.re_attempt_date > N.addDays(today, N.MAX_FUTURE_DAYS)) return `date must be after today and within ${N.MAX_FUTURE_DAYS} days`;
    return null;
  }
  if (item.action === 'change_phone') return /^[6-9]\d{9}$/.test(String(d.phone || '')) ? null : 'needs a 10-digit mobile';
  if (item.action === 'change_address') return String(d.address_1 || '').trim().length >= 10 && String(d.name || '').trim() ? null : 'needs a name and the address';
  return 'unknown action';
}

async function submit(deps, items, { by }) {
  const now = deps.now();
  const today = N.istDate(now);
  const awbs = [...new Set(items.map((it) => String(it.awb || '').trim()).filter(Boolean))];
  const live = new Map();
  let xbErr = null;
  try { for (const n of await ndrsFor(deps, awbs)) live.set(n.awb_number, n); } catch (e) { xbErr = e; }
  const rest = awbs.filter((a) => !live.has(a));
  if (rest.length && deps.npNdrList) {
    for (const r of await deps.npNdrList({ awbs: rest })) { const n = npToNdr(r); if (rest.includes(n.awb_number)) live.set(n.awb_number, n); }
  }
  if (xbErr && !live.size) throw xbErr;
  const results = [];
  const send = [];
  const npSend = [];
  for (const it of items) {
    const ndr = live.get(String(it.awb || '').trim());
    const bad = !ndr ? 'not in the courier\'s NDR list any more' : validItem(it, today);
    if (bad) { results.push({ awb: it.awb, ok: false, message: bad }); continue; }
    const prior = await readRecord(deps.store, ndr.awb_number);
    // The list's attempt count: the AWB-filter reply above often leaves it out.
    const attempts = Number(it.attempts) || Number(ndr.total_attempts) || 0;
    if (N.covers(prior, { ...ndr, total_attempts: attempts }, now)) { results.push({ awb: it.awb, ok: false, message: `already sent (${prior.action}) after this failed attempt` }); continue; }
    const data = it.action === 're-attempt' ? { re_attempt_date: it.data.re_attempt_date }
      : it.action === 'change_phone' ? { phone: String(it.data.phone) }
      : { name: String(it.data.name).slice(0, 80), address_1: String(it.data.address_1).slice(0, 120), address_2: String(it.data.address_2 || '').slice(0, 120) };
    if (ndr.courier === 'nimbuspost') { npSend.push({ ndr, action: it.action, data, attempts }); continue; }
    send.push({ ndr, attempts, payload: { awb: ndr.awb_number, action: it.action, action_data: data } });
  }
  for (let i = 0; i < send.length; i += 100) {
    const chunk = send.slice(i, i + 100);
    let answers = [];
    try { answers = await deps.ndrCreate(chunk.map((s) => s.payload)); } catch (e) {
      for (const s of chunk) results.push({ awb: s.ndr.awb_number, ok: false, message: String(e.message || e).slice(0, 200) });
      continue;
    }
    const byAwb = new Map((answers || []).map((a) => [String(a.awb || '').trim(), a]));
    for (const s of chunk) {
      const a = byAwb.get(s.ndr.awb_number) || {};
      const ok = a.status === true;
      const rec = { ok, action: s.payload.action, data: s.payload.action_data, message: String(a.message || (ok ? 'submitted' : 'no answer for this AWB')).slice(0, 200), at: new Date(now).toISOString(), by };
      // A refusal is kept too (so the page shows it) but does not block a retry.
      await deps.store.setJSON(N.recordKey(s.ndr.awb_number), { ...rec, event_date: s.ndr.event_date || null, attempts: s.attempts }, { ttl: 30 * 86400 }).catch(() => {});
      results.push({ awb: s.ndr.awb_number, ...rec });
    }
  }
  // NimbusPost: one call per AWB, kept under its 60-a-minute limit.
  for (let i = 0; i < npSend.length; i += 1) {
    const s = npSend[i];
    if (i && deps.sleep) await deps.sleep(NP_GAP_MS);
    let a;
    try { a = await deps.npNdrAction(s.ndr.awb_number, npBody(s.action, s.data, today)); } catch (e) { a = { ok: false, message: String(e.message || e).slice(0, 200) }; }
    const rec = { ok: !!a.ok, action: s.action, data: s.data, message: String(a.message || '').slice(0, 200), at: new Date(now).toISOString(), by, courier: 'nimbuspost' };
    await deps.store.setJSON(N.recordKey(s.ndr.awb_number), { ...rec, event_date: s.ndr.event_date || null, attempts: s.attempts }, { ttl: 30 * 86400 }).catch(() => {});
    results.push({ awb: s.ndr.awb_number, ...rec });
  }
  return results;
}

/** Our action in NimbusPost's words. Every one is a re-attempt; we never send 'rto'. */
function npBody(action, data, today) {
  if (action === 're-attempt') return { action: 'reattempt', preferred_date: data.re_attempt_date };
  if (action === 'change_phone') return { action: 'reattempt', preferred_date: N.addDays(today, 1), updated_phone: data.phone };
  return { action: 'reattempt', preferred_date: N.addDays(today, 1), updated_address: { address: data.address_1, ...(data.address_2 ? { address_2: data.address_2 } : {}) }, remarks: `Deliver to ${data.name}` };
}

async function readSettings(deps) {
  return (await deps.store.get(N.SETTINGS_KEY, { type: 'json' }).catch(() => null)) || { auto: false };
}

/** What we asked the courier to do, in the customer's words. */
function ticketText(row, result) {
  const courier = row.courier === 'nimbuspost' ? (row.courier_name || 'the courier') : 'Xpressbees';
  const first = String(row.customer || '').trim().split(/\s+/)[0] || 'there';
  const d = result.data || row.data || {};
  const day = (iso) => { const t = Date.parse(`${iso}T00:00:00Z`); return t ? new Date(t).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }) : iso; };
  if (result.action === 'change_phone') {
    return `Hi ${first}, thank you. We have given ${courier} your number ${d.phone} and asked them to deliver your order ${row.order_id} (AWB ${row.awb}) again. Please keep that phone reachable so the delivery person can call you.`;
  }
  if (result.action === 're-attempt') {
    return `Hi ${first}, we have asked ${courier} to try delivering your order ${row.order_id} (AWB ${row.awb}) again on ${day(d.re_attempt_date)}. Please keep your phone ${N.last10(row.phone) ? `(${N.last10(row.phone)}) ` : ''}reachable that day. If you need a different day or number, just reply here.`;
  }
  return '';
}

/** After the courier accepted an action: tell the customer on their open ticket (once per action). */
async function replyOnTickets(deps, rows, results) {
  if (!deps.ticketReply) return 0;
  const byAwb = new Map(rows.map((r) => [r.awb, r]));
  let n = 0;
  for (const res of results || []) {
    const row = byAwb.get(res.awb);
    if (!res.ok || !row || !row.ticket) continue;
    const text = ticketText(row, res);
    if (!text) continue;
    try {
      const r = await deps.ticketReply(row.ticket.id, text, `🤖 NDR: sent ${res.action} to the courier for AWB ${row.awb} (${row.why}).`);
      if (r && r.status === 200) n += 1;
    } catch (e) { console.warn('[ndr] ticket reply failed:', e.message); }
  }
  return n;
}

async function cronRun(deps) {
  const settings = await readSettings(deps);
  const { rows, orders, ai_calls } = await build(deps);
  // Kept for the COD check: whose fault it was if this parcel comes back.
  if (deps.noteNdrs) await deps.noteNdrs(rows);
  const ready = rows.filter((r) => r.action && r.auto && !(r.sent && r.sent.ok));
  if (!settings.auto) return { auto: false, ndrs: rows.length, np_ndrs: rows.filter((r) => r.courier === 'nimbuspost').length, ready: ready.length, ai_calls };
  const results = ready.length ? await submit(deps, ready.map((r) => ({ awb: r.awb, action: r.action, data: r.data, attempts: r.attempts })), { by: 'auto' }) : [];
  const ticketed = await replyOnTickets(deps, rows, results);
  const asks = await addressAsk.sendAsks(deps, rows, orders);
  return { auto: true, ticket_replies: ticketed, address_asked: asks.asked, address_ask_failed: asks.failed, ndrs: rows.length, np_ndrs: rows.filter((r) => r.courier === 'nimbuspost').length, sent: results.filter((r) => r.ok).length, refused: results.filter((r) => !r.ok), ai_calls };
}

exports.handler = async (event = {}, ctx, depsIn) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  // The Worker's cron calls carry no rawUrl; every HTTP request does.
  const fromCron = !event.rawUrl;
  const deps = depsIn || realDeps();
  if (fromCron) {
    const started = Date.now();
    const mark = (rec) => deps.store.setJSON('last_run', { at: new Date(started).toISOString(), ms: Date.now() - started, ...rec }).catch(() => {});
    await mark({ state: 'running' });
    try {
      const out = await cronRun(deps);
      const brief = { ...out, refused: (out.refused || []).length, refusals: (out.refused || []).slice(0, 5).map((r) => `${r.awb}: ${r.message}`) };
      console.log('[ndr]', JSON.stringify(brief));
      await mark({ state: 'done', ...brief });
      return json(200, { ok: true, ...out });
    } catch (e) {
      console.error('[ndr]', e);
      await mark({ state: 'error', error: String(e.message || e).slice(0, 300) });
      return json(500, { ok: false, error: e.message });
    }
  }
  const block = requireAdmin(event, CORS); if (block) return block;
  // An employee needs the “Failed deliveries” box (utils/staff-permissions).
  const p = getAdminPayload(event);
  const by = p && p.role && p.role !== 'owner' ? String(p.sub || '').replace(/^email:/, '') : 'admin';
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  try {
    if (!body.action || body.action === 'list') {
      const { rows, ai_calls, capped, by_awb, np, xb_error } = await build(deps);
      const lastRun = await deps.store.get('last_run', { type: 'json' }).catch(() => null);
      return json(200, { ok: true, settings: await readSettings(deps), rows, ai_calls, capped, by_awb, np, xb_error, last_run: lastRun, reasons: N.REASONS });
    }
    if (body.action === 'address_asks') {
      const only = body.send === true ? new Set((Array.isArray(body.awbs) ? body.awbs : []).map(String)) : null;
      if (only && !only.size) return json(400, { error: 'awbs required' });
      const { rows, orders } = await build(deps, { aiBudget: 0 });
      if (only) return json(200, { ok: true, ...(await addressAsk.sendAsks(deps, rows, orders, { only, emailOnly: true })) });
      return json(200, { ok: true, enabled: addressAsk.enabled(), ...(await addressAsk.sendAsks(deps, rows, orders, { dryRun: true })) });
    }
    if (body.action === 'settings') {
      const cur = await readSettings(deps);
      if (body.auto === undefined) return json(200, { ok: true, settings: cur });
      const next = { ...cur, auto: body.auto === true, changed_at: new Date(deps.now()).toISOString() };
      await deps.store.setJSON(N.SETTINGS_KEY, next);
      return json(200, { ok: true, settings: next });
    }
    if (body.action === 'submit') {
      const items = Array.isArray(body.items) ? body.items.slice(0, 300) : [];
      if (!items.length) return json(400, { error: 'Nothing to send' });
      return json(200, { ok: true, results: await submit(deps, items, { by }) });
    }
    return json(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('[ndr]', e);
    return json(500, { error: e.message });
  }
};

exports._lib = { ticketText, replyOnTickets, ticketMessagesByOrder, build, submit, validItem, cronRun, allNdrs, ndrsFor, ourOpenAwbs, npToNdr, npBody };

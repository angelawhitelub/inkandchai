'use strict';

/**
 * The question behind an RTO refund: what was sent to the customer, on which
 * channel, and which older returns are on hold. Owner, 29 Dec 2026: "customer
 * shall be asked on the whatsapp and email ... if there is no response from
 * customer system shall auto issue refund".
 *
 * The answer lives on the order row (utils/rto-reship). This is the rest, in KV
 * store `rto-ask`:
 *   <ORDER NO>  { email_at, email_tries, wa_at, wa_via, wa_tries, wa_none, email_none,
 *                 answer: { choice, via, at }, owner_told }
 *   _backlog    { at, ids: [...], released_at }
 *
 * WHY SILENCE NEEDS THE RECORD
 *   No answer means a refund less the courier charge. That is only fair when the
 *   customer was really asked, so it counts only once BOTH channels are settled:
 *   sent, or impossible (no number / no address / opted out). While the WhatsApp
 *   template is not set up, silence after the email alone refunds nobody.
 *
 * WHY A BACKLOG
 *   The day this went live, months of old returns were still open. They are
 *   listed once, on the first run, and left alone (not asked, not paid) until the
 *   owner releases them in admin -> RTO Refunds.
 *
 * A read that fails throws: "could not check" is never "asked" or "not old".
 */

const sd = require('./stock-delay');

const STORE = 'rto-ask';
const BACKLOG_KEY = '_backlog';
const EMAIL_TRIES = 3;
const WA_TRIES = 5;

const upper = (s) => String(s || '').trim().toUpperCase();
const kv = (deps = {}) => deps.askStore || require('@netlify/blobs').getStore(STORE);

async function getRecord(orderId, deps) { return (await kv(deps).get(upper(orderId), { type: 'json' })) || null; }
async function putRecord(orderId, rec, deps) { await kv(deps).setJSON(upper(orderId), rec); return rec; }
async function patchRecord(orderId, patch, deps) {
  return putRecord(orderId, { ...((await getRecord(orderId, deps)) || {}), ...patch }, deps);
}

// ── Older returns, on hold ─────────────────────────────────────────────────

/** Order numbers on hold: a Set (empty once released). Lists them on the first call ever. */
async function heldBacklog(supabase, deps = {}) {
  const store = kv(deps);
  let b = await store.get(BACKLOG_KEY, { type: 'json' });
  if (!b) {
    if (deps.dryRun) return new Set(await openReturns(supabase, deps));
    b = { at: new Date(deps.now ? deps.now() : Date.now()).toISOString(), ids: await openReturns(supabase, deps) };
    await store.setJSON(BACKLOG_KEY, b);
    console.log(`[rto-ask] ${b.ids.length} older returns put on hold until the owner releases them`);
  }
  return new Set(b.released_at ? [] : (b.ids || []).map(upper));
}

/** Every open online-paid return at this moment. */
async function openReturns(supabase, { now } = {}) {
  const since = new Date((now ? now() : Date.now()) - 365 * 86400e3).toISOString();
  const ids = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('orders').select('razorpay_order_id')
      .eq('status', 'rto').is('refund_id', null).is('refund_state', null).is('rto_offer_state', null)
      .not('razorpay_payment_id', 'is', null)
      .gte('created_at', since).order('created_at', { ascending: true }).range(from, from + 999);
    if (error) throw new Error(`older returns: ${error.message}`);
    ids.push(...(data || []).map((o) => upper(o.razorpay_order_id)).filter(Boolean));
    if (!data || data.length < 1000) return ids;
  }
}

async function releaseBacklog(deps = {}) {
  const store = kv(deps);
  const b = await store.get(BACKLOG_KEY, { type: 'json' });
  if (!b) {
    // Released before the first hourly run listed them: then none are held.
    const at = new Date().toISOString();
    await store.setJSON(BACKLOG_KEY, { at, ids: [], released_at: at });
    return { released: 'all' };
  }
  if (b.released_at) return { released: 0, already: b.released_at };
  await store.setJSON(BACKLOG_KEY, { ...b, released_at: new Date().toISOString() });
  return { released: (b.ids || []).length };
}

// ── Was the customer really asked? ─────────────────────────────────────────

/** '' when both channels are settled and at least one went out, else what is missing. Pure. */
function notFullyAsked(rec) {
  if (!rec || (!rec.email_at && !rec.wa_at)) return 'the customer has not been asked yet';
  if (!rec.wa_at && !rec.wa_none) {
    return (rec.wa_tries || 0) >= WA_TRIES ? 'asked by email only; the WhatsApp message could not be sent' : 'asked by email only; WhatsApp not sent yet';
  }
  return '';   // an email that is missing or keeps failing does not hold back a WhatsApp that went out
}

// ── The answer page's signed link ──────────────────────────────────────────
// Its own purpose, so an out-of-stock link never opens it, or the other way round.
const signed = (orderId) => `RTO:${upper(orderId)}`;
const linkFor = (orderId) => {
  const site = String(process.env.URL || 'https://inkandchai.in').replace(/\/+$/, '');
  return `${site}/rto-answer/?o=${encodeURIComponent(upper(orderId))}&k=${sd.linkToken(signed(orderId))}`;
};
const verifyLink = (orderId, token) => !!orderId && sd.verifyToken(signed(orderId), token);

module.exports = {
  STORE, BACKLOG_KEY, EMAIL_TRIES, WA_TRIES,
  getRecord, putRecord, patchRecord, heldBacklog, releaseBacklog, notFullyAsked, linkFor, verifyLink,
};

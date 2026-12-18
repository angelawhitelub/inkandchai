/**
 * Scheduled function: pay-later-offer-scheduled   (own slot, jobs.toml)
 *
 * Offers Pay Later to people who left checkout 48 hours ago and have not
 * ordered since (utils/pay-later-offer), by WhatsApp and email. Sends only
 * while the owner has BOTH switches on in admin → 💳 Pay Later, and only
 * 10:00-20:00 IST. An admin GET is a preview: it sends and saves nothing.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const PL = require('./utils/pay-later');
const O = require('./utils/pay-later-offer');

const CORS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const MAX_PER_RUN = 25;      // ~18 subrequests each, well under the Worker's 1000
const MAX_LOOKED_AT = 150;
// Same floor as the cart reminder (auto-recover-carts): below it a
// marketing-rate WhatsApp costs more than it brings back. Email still goes.
const waMinRs = () => (process.env.WHATSAPP_RECOVERY_MIN_PAISE !== undefined ? Math.max(0, Number(process.env.WHATSAPP_RECOVERY_MIN_PAISE) || 0) / 100 : 400);

function daytimeIST(now) {
  const h = new Date(now + 5.5 * 3600000).getUTCHours();
  return h >= 10 && h < 20;
}

async function pages(build) {
  const rows = [];
  for (let from = 0; from < 10000; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

async function loadLeads(db, now) {
  const iso = (h) => new Date(now - h * 3600000).toISOString();
  const span = O.HOURS + O.WINDOW_HOURS;
  const [rows, orders] = await Promise.all([
    pages(() => db.from('abandoned_checkouts')
      .select('id,customer_name,customer_email,customer_phone,status,last_seen_at')
      .or('source.is.null,source.neq.paperbound')
      .gte('last_seen_at', iso(span)).order('last_seen_at', { ascending: true }).order('id')),
    pages(() => db.from('orders').select('customer_phone,customer_email,created_at')
      .gte('created_at', iso(span + 24)).order('created_at', { ascending: true }).order('id')),
  ]);
  return O.pickLeads(rows, orders, { now });
}

/** The lead's cart as an offer, or why it cannot have one. */
async function offerFor(db, lead, cfg, now, deps) {
  const { data, error } = await db.from('abandoned_checkouts').select('cart_items').eq('id', lead.id).maybeSingle();
  if (error) throw new Error(error.message);
  let raw = data && data.cart_items;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = []; } }
  raw = Array.isArray(raw) ? raw.filter(Boolean) : [];
  if (!raw.length) return { skip: 'empty cart' };
  const priced = await (deps.resolveCartPrices || require('./utils/pricing').resolveCartPrices)(raw, db);
  if (!priced.cart.length || priced.dropped.length) return { skip: 'a book is no longer listed' };
  const { findSoldOut } = require('./utils/shipping-restrictions');
  if (findSoldOut(priced.cart).blocked) return { skip: 'a book is sold out' };
  const amount = Math.round(priced.subtotal + (deps.orderShipping || require('./utils/free-delivery').orderShipping)(priced.cart, priced.subtotal, 'cod'));
  if (amount > cfg.abandoned.max_rs) return { skip: `over your ₹${cfg.abandoned.max_rs.toLocaleString('en-IN')} limit`, amount };
  // Blocklist, a refused COD parcel, bulk copies, the same book already on order.
  const gate = await (deps.codGate || require('./utils/cod-risk').codGate)(db, { cart: priced.cart, phone: lead.phone, email: lead.email, mode: 'partial' });
  if (gate.blocked) return { skip: 'Cash on Delivery is blocked for them', amount };
  return { offer: { ...O.buildOffer(priced.cart, amount, { now, leftAt: lead.last_seen_at }), phone_end: lead.phone.slice(-4) } };
}

async function sendTemplate(to, params, token) {
  const { sendWhatsApp } = require('./utils/whatsapp');
  const name = process.env.WHATSAPP_PAY_LATER_TEMPLATE || O.TEMPLATE;
  let r = null;
  for (const lang of ['en', 'en_US']) {
    r = await sendWhatsApp({ to, template: name, params, lang, urlButtonParam: token, marketing: true });
    if (!(r && !r.ok && r.data && r.data.error && r.data.error.code === 132001)) break;
  }
  return r || { ok: false };
}
/** Meta refuses a template that is missing, paused or unapproved: 1320xx. */
const templateProblem = (r) => { const c = Number(r && r.data && r.data.error && r.data.error.code); return c >= 132000 && c < 133000; };

async function run({ dryRun }, deps = {}) {
  const now = deps.now || Date.now();
  const cfg = await (deps.readConfig || PL.readConfig)();
  const out = { on: cfg.enabled && cfg.abandoned.on, enabled: cfg.enabled, offers_on: cfg.abandoned.on, max_rs: cfg.abandoned.max_rs, offered: [], failed: [], skipped: {}, whatsapp: 'ok', waiting: 0 };
  if (!dryRun && !out.on) return { ...out, idle: 'switched off' };
  if (!dryRun && !daytimeIST(now)) return { ...out, idle: 'outside 10:00-20:00 IST' };

  const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const { leads, skipped } = await (deps.loadLeads || loadLeads)(db, now);
  out.skipped = skipped;
  const skip = (why) => { out.skipped[why] = (out.skipped[why] || 0) + 1; };
  if (!leads.length) return out;

  // Both lists must be readable: never message someone who said stop.
  const U = require('./utils/email-unsub');
  const { optedOutPhoneSet, phoneKey } = require('./utils/bot-optout');
  const stopped = await (deps.optedOutPhoneSet || optedOutPhoneSet)(db);
  const unsub = await (deps.unsubscribedHashes || U.unsubscribedHashes)();
  const s = { store: deps.store, now };
  const kv = deps.store || require('@netlify/blobs').getStore(O.STORE);
  const logRows = [];
  let looked = 0;

  for (const lead of leads) {
    if (out.offered.length + out.failed.length >= MAX_PER_RUN || looked >= MAX_LOOKED_AT) { out.waiting += 1; continue; }
    looked += 1;
    try {
      const had = await kv.get(O.phoneKey(lead.phone), { type: 'json' });
      if (had) { skip(had.skip ? `${had.skip}` : 'already offered'); continue; }
      const canWa = !stopped.has(phoneKey(lead.phone));
      const canEmail = !!lead.email && !unsub.has(U.hashEmail(lead.email));
      if (!canWa && !canEmail) { skip('asked us to stop messages'); continue; }
      const r = await offerFor(db, lead, cfg, now, deps);
      if (r.skip) { skip(r.skip); if (!dryRun) await O.markSkipped(lead.phone, r.skip, s); continue; }
      const offer = r.offer;
      const wantWa = canWa && offer.amount >= waMinRs();
      const row = { at: new Date(now).toISOString(), name: String(lead.customer_name || '').slice(0, 60), phone: lead.phone, amount: offer.amount, books: O.booksLabel(offer.lines), left_at: lead.last_seen_at, until: offer.expires_at };
      if (dryRun) { out.offered.push({ ...row, whatsapp: wantWa, email: canEmail }); continue; }
      if (!wantWa && !canEmail) { skip('small cart, no email'); await O.markSkipped(lead.phone, 'small cart, no email', s); continue; }

      // Saved before anything is sent: the link must work when they tap it,
      // and a crash after sending must not message them again.
      await O.saveOffer(lead.phone, offer, s);
      let wa = false;
      let mail = false;
      if (wantWa && out.whatsapp === 'ok') {
        const sent = await (deps.sendTemplate || sendTemplate)(lead.phone, O.templateParams(lead.customer_name, offer), offer.token);
        wa = !!(sent && sent.ok);
        if (!wa && templateProblem(sent)) out.whatsapp = `template ${process.env.WHATSAPP_PAY_LATER_TEMPLATE || O.TEMPLATE} is not approved in Meta yet`;
      }
      if (canEmail) {
        const sent = await (deps.sendOfferEmail || require('./utils/pay-later-notify').offer)({ to: lead.email, name: lead.customer_name, phone: lead.phone, offer, unsubscribe: U.unsubscribeUrl(lead.email) });
        mail = !!(sent && sent.sent);
      }
      if (!wa && !mail) { await O.dropOffer(lead.phone, offer, s); out.failed.push(row); continue; }
      const done = { ...row, whatsapp: wa, email: mail };
      out.offered.push(done); logRows.push(done);
    } catch (e) {
      console.error('[pay-later-offer] lead failed', lead.id, e.message);
      out.failed.push({ phone: lead.phone, error: e.message });
    }
  }
  if (!dryRun) await O.appendLog(logRows, s);
  console.log(`[pay-later-offer] ${dryRun ? 'preview' : 'run'} offered=${out.offered.length} failed=${out.failed.length} waiting=${out.waiting} whatsapp=${out.whatsapp}`);
  return out;
}

exports.handler = async (event = {}) => {
  const fromCron = !event.rawUrl;
  if (!fromCron) {
    const blocked = requireAdmin(event, CORS);
    if (blocked) return blocked;
  }
  try { return json(200, { ok: true, preview: !fromCron, ...(await run({ dryRun: !fromCron })) }); }
  catch (e) { console.error('[pay-later-offer]', e); return json(500, { ok: false, error: e.message }); }
};
exports._test = { run, daytimeIST, offerFor };

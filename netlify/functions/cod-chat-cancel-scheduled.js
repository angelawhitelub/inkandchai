/**
 * Scheduled: cod-chat-cancel-scheduled -- hourly, 9:50 to 20:50 IST (jobs.toml)
 *
 * Owner, 2 Jan 2027: "cod orders shall be cancelled if customer says on whatsapp
 * (provided order is not in transit) (as bot already works) but some may say on
 * [the shop's own number]".
 *
 * Takes the orders whose customer wrote about cancelling (the marks of
 * pickup-complaints-scheduled: the bot's chats, and the shop's own number as read
 * on the shop's computer), lets an AI read each conversation and name the exact
 * order (utils/cod-chat-cancel), and cancels it the way the bot does
 * (cancelUnpickedOrder): the courier is asked first, and a parcel it already has
 * is not cancelled. The customer gets the usual cancellation message.
 *
 * Only Cash on Delivery orders with nothing paid. Paid and part-paid orders and
 * unclear chats stay for the owner and are listed in the 4 PM email
 * (complaint-labels-scheduled). Only in the daytime, because customers are told.
 *
 * KV store `pickup-complaints`, key `cod-cancel`:
 *   people  { <phone>: { fp, at, cancel, left } }   the last reading of each chat;
 *                       a chat is read again only when somebody writes
 *   done    { <order id>: { at, outcome, words, via, amount_rs, books, note? } }
 *
 * Owner over HTTP:
 *   GET              what it would do; cancels and saves nothing
 *   POST {check:true} the same, and keeps the readings for the next run
 *   POST {run:true}   run now
 */

const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { listNotPicked, REPORT_DAYS } = require('./utils/not-picked-up-list');
const { isUnpaidCod } = require('./utils/unpicked-cancel');
const C = require('./utils/pickup-complaints');
const A = require('./utils/cod-chat-cancel');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const DAY = 86400e3;
const KEY = 'cod-cancel';
const KEEP = 60 * DAY;
const PER_RUN = 12;
const READ_MAX = 60;               // chats the AI reads in one run
const AT_ONCE = 6;
const GAP_MS = 2500;               // XpressBees blocks the shop when asked faster than about once a second

/** Cancelling writes to the customer: between 9 in the morning and 9 in the evening only. */
const daytime = (now) => { const h = new Date(now + 5.5 * 3600e3).getUTCHours(); return h >= 9 && h < 21; };

/** Who wrote about cancelling, by phone: only with an unpaid COD order nobody has picked up. */
function people(orders, marks) {
  const by = new Map();
  for (const o of orders) {
    const m = C.bothMarks((marks.orders || {})[o.razorpay_order_id], (marks.heard || {})[o.razorpay_order_id]);
    const phone = A.last10(o.customer_phone);
    if (m && m.cancel === true && phone && isUnpaidCod(o)) by.set(phone, [...(by.get(phone) || []), o]);
  }
  return by;
}

const forms = (ten) => [ten, `91${ten}`, `+91${ten}`];

/** Everything needed to judge one customer: all their orders and both conversations. */
async function load(db, phone, heard, now) {
  const { data: orders, error } = await db.from('orders').select('*')
    .or(forms(phone).map((p) => `customer_phone.eq.${p}`).join(',')).order('created_at', { ascending: false }).limit(15);
  if (error) throw new Error(`orders: ${error.message}`);
  const can = A.cancellable(orders, now);
  if (!can.length) return { orders, can, talk: [] };
  const since = Math.min(...can.map((o) => Date.parse(o.created_at))) - DAY;
  const { data: chat, error: e } = await db.from('bot_messages').select('role,message,created_at')
    .in('customer_phone', forms(phone)).gte('created_at', new Date(since).toISOString()).order('created_at', { ascending: false }).limit(150);
  if (e) throw new Error(`chats: ${e.message}`);
  return { orders, can, talk: A.talkOf(chat, heard.filter((m) => m.phone === phone && m.at >= since)) };
}

async function inParts(list, n, fn) {
  for (let i = 0; i < list.length; i += n) await Promise.all(list.slice(i, i + n).map(fn));
}

async function run({ mode, now = Date.now() }, deps = {}) {
  const dry = mode === 'look' || mode === 'check';
  if (!dry && !daytime(now)) return { mode, error: 'customers are told, so nothing is cancelled at night' };
  const kv = deps.kv || C.store();
  const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const [marks, team, saved] = await Promise.all([C.readJSON(kv, 'marks'), C.readJSON(kv, 'heard'), C.readJSON(kv, KEY)]);
  const { orders } = await (deps.listNotPicked || listNotPicked)(db, { minHours: 0, days: REPORT_DAYS, now });
  const asked = people(orders, marks);
  const doc = { people: {}, done: Object.fromEntries(Object.entries(saved.done || {}).filter(([, d]) => now - d.at < KEEP)) };
  const errors = [];
  let read = 0;
  const due = [];
  const soon = [];

  await inParts([...asked.keys()], AT_ONCE, async (phone) => {
    const had = (saved.people || {})[phone];
    try {
      const { orders: all, can, talk } = await load(db, phone, team.list || [], now);
      if (!can.length || !A.hasCancelWord(talk)) return;     // settled since, or asked by email or ticket
      const fp = A.fingerprint(talk, can);
      let p = had && had.fp === fp ? had : null;
      if (!p) {
        if (read >= READ_MAX) { if (had) doc.people[phone] = had; return; }
        read += 1;
        p = { fp, at: now, ...A.accept(await (deps.askAI || A.askAI)({ orders: all, can, talk, now }), { talk, can }) };
      }
      doc.people[phone] = p;
      const quiet = now - talk[talk.length - 1].at >= A.SETTLED;
      for (const c of p.cancel) (quiet && !(c.wait_until > now) ? due : soon).push({ ...c, order: can.find((o) => A.idOf(o) === c.order_id) });
    } catch (e) {
      errors.push(String((e && e.message) || e).slice(0, 160));
      if (had) doc.people[phone] = had;
    }
  });

  const save = () => kv.setJSON(KEY, { ...doc, run_at: now });
  if (mode !== 'look') await save();
  due.sort((a, b) => a.at - b.at);
  const brief = (c) => ({ order_id: c.order_id, words: c.words, asked_at: new Date(c.at).toISOString(), via: c.via, ...(c.wait_until ? { wait_until: new Date(c.wait_until).toISOString() } : {}) });
  const out = { mode, asked: asked.size, read_now: read, errors, left: Object.assign({}, ...Object.values(doc.people).map((p) => p.left)) };
  if (dry) return { ...out, would_cancel: due.map(brief), waiting: soon.map(brief) };

  const sleep = deps.sleep || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  const results = [];
  for (const c of due.slice(0, PER_RUN)) {
    if (results.length) await sleep(GAP_MS);
    const order = c.order;
    let r;
    try {
      r = await (deps.cancelUnpickedOrder || require('./cancel-unpicked-order').cancelUnpickedOrder)(db, order, {
        codNow: true, untilShipped: false, stockNotice: false, reason: c.words,
        ...(c.via === C.TEAM ? { where: "the shop's own WhatsApp number" } : {}),
        // Listed in the 4 PM email instead of a message for each order.
        alertOwner: async (_, line) => { c.note = String(line).split('\n')[0].slice(0, 200); },
      });
    } catch (e) { r = { status: 500, body: { error: e.message } }; }
    const b = r.body || {};
    // Anything else (being booked right now, claimed elsewhere, database busy) is tried again next hour.
    const outcome = b.outcome || (b.reason === 'moved' ? 'moved' : 'not_done');
    if (outcome !== 'not_done') doc.done[c.order_id] = { at: now, outcome, words: c.words, asked_at: c.at, via: c.via, amount_rs: Math.round(Number(order.amount_paise || 0) / 100), books: A.booksOf(order).slice(0, 160), ...(c.note ? { note: c.note } : {}) };
    results.push({ order_id: c.order_id, outcome, ...(outcome === 'not_done' ? { error: b.error } : {}), ...(c.note ? { note: c.note } : {}) });
    await save();
  }
  return { ...out, results, more: Math.max(0, due.length - PER_RUN), waiting: soon.map(brief) };
}

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const fromCron = !!(event.headers && event.headers['x-cloudflare-cron']);
  if (!fromCron) { const block = requireAdmin(event, CORS); if (block) return block; }
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch { body = {}; }
  const post = event.httpMethod === 'POST';
  const mode = fromCron ? 'cron' : post && body.run === true ? 'run' : post && body.check === true ? 'check' : 'look';
  try {
    const r = await run({ mode });
    console.log('[cod-chat-cancel]', JSON.stringify({ mode, asked: r.asked, read: r.read_now, results: r.results, errors: r.errors }));
    return json(200, r);
  } catch (e) {
    console.error('[cod-chat-cancel]', e);
    return json(500, { error: e.message });
  }
};

exports._test = { run, people, PER_RUN };

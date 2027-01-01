'use strict';

/**
 * Payment links made by hand in the admin (owner, 2 Jan 2027: "payment link
 * generator … for me and my employee via which any amount value link could be
 * generated for any customer").
 *
 * They are Cashfree's own links (utils/cashfree createLink). Not Razorpay: its
 * account was under review with payouts on hold, and its webhook turns a paid
 * link into a new order. Cashfree needs the customer's mobile number.
 *
 * A link stands on its own: being paid changes no order and no sales report. The
 * order number on it only says what the money is for.
 *
 * Cashfree alone decides whether a link is paid. A webhook, or the page being
 * opened, only makes us ask. Every link is remembered with who made it, in one
 * strongly consistent document, because two people may make links at once.
 */
const crypto = require('crypto');
const cf = require('./cashfree');
const { indianMobile } = require('./indian-mobile');
const { docList } = require('./doc-list');

const WEBHOOK = 'https://inkandchai.in/.netlify/functions/cashfree-webhook';
const DAYS = [1, 3, 7, 15, 30];
const KEEP = 1500;                 // the newest; Cashfree's dashboard has them all
const ASK = 30;                    // open links asked about when the page is opened
const DAY = 86400000;
const IST = 5.5 * 3600000;

const list = docList('payment-links', (doc) => (Array.isArray(doc && doc.items) ? doc.items : []), { mirror: false });

const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const dateIST = (ms) => new Date(ms).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric' });

/** "1,299.50" → 129950. 0 when it is not an amount. */
function paiseOf(raw) {
  const m = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(String(raw == null ? '' : raw).replace(/[₹,\s]/g, ''));
  return m ? Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0')) : 0;
}
/** 11:59 PM in India, that many days from today. */
const endsAt = (days, now) => (Math.floor((now + IST) / DAY) + days + 1) * DAY - IST - 60000;

/** Cashfree's id for the link. Random, so nobody can guess one and ask about it. */
function newId(now) {
  const day = new Date(now + IST).toISOString().slice(0, 10).replace(/-/g, '');
  const abc = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  return `PL-${day}-${Array.from({ length: 10 }, () => abc[crypto.randomInt(abc.length)]).join('')}`;
}

/** What was typed → { link } or { error }. */
function parse(body, now) {
  const amount = paiseOf(body.amount);
  if (amount < 100) return { error: 'Enter the amount in rupees, for example 499 or 499.50. The smallest is ₹1.' };
  const phone = indianMobile(body.phone);
  if (!phone) return { error: 'Enter the customer’s 10-digit mobile number. Cashfree does not make a link without it.' };
  const email = clean(body.email, 100);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: 'That email address does not look right. Correct it or leave it empty.' };
  const order = clean(body.order, 40).toUpperCase();
  if (order && !/^IC-[A-Z0-9-]+$/.test(order)) return { error: 'That order number does not look right. Correct it or leave it empty.' };
  const what = clean(body.purpose, 200);
  const days = DAYS.includes(Number(body.days)) ? Number(body.days) : 7;
  return { link: {
    amount, phone, name: clean(body.name, 100), email, order,
    purpose: what ? (order ? `${what} (order ${order})` : what) : order ? `Order ${order}` : 'Payment to Ink and Chai',
    until: endsAt(days, now),
  } };
}

/** The message to paste into WhatsApp. */
function message(l) {
  const first = l.name.split(' ')[0];
  return `Hi${first ? ` ${first}` : ''}, here is your secure payment link from Ink and Chai:\n${l.url}\n\n`
    + `Amount: ${rupees(l.amount)}\nFor: ${l.purpose}\nPlease pay by ${dateIST(l.until)}.`;
}
/** A link as the admin page shows it. */
const view = (l) => ({ ...l, rs: rupees(l.amount), text: message(l) });

async function create(body, by, deps = {}) {
  const now = deps.now || Date.now();
  const p = parse(body || {}, now);
  if (p.error) return p;
  const id = newId(now);
  const made = await cf.createLink({ linkId: id, amountPaise: p.link.amount, notifyUrl: WEBHOOK, ...p.link, sms: body.sms === true, mail: body.mail === true && !!p.link.email });
  const link = { id, url: made.url, state: 'open', at: now, by, ...p.link };
  try { await list.update((all) => [link, ...all].slice(0, KEEP)); }
  catch (e) {
    // The link already works, so hand it over and say that the list does not have it.
    console.error('[payment-links] made but not saved:', id, e.message);
    return { link, unsaved: true };
  }
  return { link };
}

function ownerEmail(l) {
  const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const row = (k, v) => (v ? `<tr><td style="padding:5px 16px 5px 0;color:#6b6257">${k}</td><td style="padding:5px 0"><strong>${esc(v)}</strong></td></tr>` : '');
  return {
    subject: `${rupees(l.amount)} received by payment link${l.name ? ` from ${l.name}` : ''}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;color:#2b2118;font-size:15px;line-height:1.5">
<p>A payment link was paid.</p><table style="border-collapse:collapse;font-size:15px">${row('Amount', rupees(l.amount))}${row('Customer', [l.name, l.phone].filter(Boolean).join(', '))}${row('For', l.purpose)}${row('Link made by', l.by === 'owner' ? 'you' : l.by)}${row('Cashfree payment', l.paid && l.paid.payment)}${row('Bank reference', l.paid && l.paid.utr)}</table>
<p style="color:#6b6257">${l.order ? 'The order itself was not changed. ' : ''}All links: inkandchai.in/admin/#paylinks</p></div>`,
  };
}

/** found: { [link id]: { state, … } } as Cashfree says. Tells the owner once per paid link. */
async function save(found, deps = {}) {
  if (!Object.keys(found).length) return null;
  let paid = [];
  const items = await list.update((all) => {
    paid = [];
    return all.map((l) => {
      const f = found[l.id];
      // Paid is final. Money can still arrive on a link that had just closed.
      if (!f || l.state === 'paid' || l.state === f.state || (l.state !== 'open' && f.state !== 'paid')) return l;
      const next = { ...l, ...f };
      if (f.state === 'paid') paid.push(next);
      return next;
    });
  });
  const to = process.env.STORE_OWNER_EMAIL;
  for (const l of to ? paid : []) {
    try { await (deps.sendEmail || require('./email').sendEmail)({ to, ...ownerEmail(l) }); }
    catch (e) { console.error('[payment-links] owner email:', l.id, e.message); }
  }
  return items;
}

/** Asks Cashfree about these links and saves what changed. One it cannot read stays as it was. */
async function refresh(links, deps = {}) {
  const now = deps.now || Date.now();
  const found = {};
  const left = [...links];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let l = left.shift(); l; l = left.shift()) {
      try {
        const s = await cf.getLink(l.id);
        if (s.state === l.state) continue;
        found[l.id] = { state: s.state, ended: now };
        if (s.state === 'paid') {
          const paid = await cf.linkPayment(l.id).catch(() => null);
          Object.assign(found[l.id], { paid, ended: (paid && paid.at) || now });
        }
      } catch (e) { console.warn('[payment-links] could not check', l.id, e.message); }
    }
  }));
  return save(found, deps);
}

/** Every link, newest first, with the open ones just checked. */
async function readAll(deps = {}) {
  const all = await list.readList();
  const open = all.filter((l) => l.state === 'open').slice(0, ASK);
  return (open.length && await refresh(open, deps)) || all;
}

/** A webhook named this link: ask about it. null = not one of ours. */
async function checkOne(id, deps = {}) {
  const l = (await list.readList()).find((x) => x.id === id);
  if (!l) return null;
  const all = l.state === 'paid' ? null : await refresh([l], deps);
  return (all || []).find((x) => x.id === id) || l;
}

/** Stops a link that is still open. */
async function cancel(id, by, deps = {}) {
  const l = (await list.readList()).find((x) => x.id === id);
  if (!l) return { error: 'This link is not in the list.' };
  if (l.state === 'open') {
    let failed = null;
    try { await cf.cancelLink(id); } catch (e) { failed = e; }
    // Refused usually means it was paid or ran out a moment ago: show that instead.
    const all = failed ? await refresh([l], deps) : await save({ [id]: { state: 'cancelled', ended: deps.now || Date.now(), cancelled_by: by } }, deps);
    const now = (all || []).find((x) => x.id === id);
    if (!now || now.state === 'open') return { error: `Cashfree did not cancel it: ${failed ? failed.message : 'please try again'}` };
    return { link: now };
  }
  return { link: l };
}

/** Does this account have links switched on? Makes one for ₹1 and nobody, and cancels it. */
async function probe({ phone = '9999999999', days = 1 } = {}, now = Date.now()) {
  const id = newId(now);
  const made = await cf.createLink({ linkId: id, amountPaise: 100, purpose: 'Link check', name: 'Link check', phone, until: endsAt(days, now), notifyUrl: WEBHOOK });
  const seen = await cf.getLink(id);
  const after = await cf.cancelLink(id);
  return { id, host: new URL(made.url).host, states: [made.state, seen.state, after.state] };
}

module.exports = { DAYS, parse, message, view, create, cancel, readAll, checkOne, probe, endsAt, paiseOf, newId, ownerEmail };

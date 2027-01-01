/**
 * Netlify Function: pay-link   (PUBLIC, behind a signed link)
 *   GET  /pay/<order id>/<signature>          the order and a Pay button
 *   POST same address                         opens a PhonePe page and goes there
 *   GET  …?back=1                             the customer returning from PhonePe
 *
 * GET never opens a PhonePe page: link previews and mail scanners fetch links.
 * All the rules are in utils/phonepe-link.js.
 *
 *   /pay/PL-…/<signature>   a link made in the admin: any amount, by Cashfree, no
 *                           order behind it. Rules: utils/payment-links.js. POST
 *                           gives the page's script the Cashfree page to open.
 *
 *   POST /.netlify/functions/pay-link {probe:true} (admin): does PhonePe accept a
 *        link's order id? Opens a ₹1 page for no order and never uses it.
 */
const { createClient } = require('@supabase/supabase-js');
const L = require('./utils/phonepe-link');
const P = require('./utils/payment-links');
const cf = require('./utils/cashfree');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN')}`;

const page = (title, inner, { status = 200, refresh = '', referrer = 'no-referrer' } = {}) => ({
  statusCode: status,
  headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': referrer },
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Ink &amp; Chai</title><meta name="robots" content="noindex">${refresh ? `<meta http-equiv="refresh" content="5;url=${esc(refresh)}">` : ''}
<style>body{margin:0;background:#f7f3ec;color:#2b2118;font:16px/1.6 Georgia,serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
.card{background:#fff;border:1px solid #e6dccb;border-radius:14px;max-width:440px;width:100%;padding:28px;text-align:center;box-sizing:border-box}
.shop{color:#8a6a2f;font-size:15px;margin:0 0 14px}h1{font-weight:400;font-size:22px;margin:0 0 10px}p{color:#6b5a48;margin:0 0 16px;overflow-wrap:anywhere}
.amt{font-size:34px;color:#2b2118;margin:4px 0 12px}.note{background:#fbf3e0;border-radius:10px;padding:10px 12px;font-size:14px}
button{background:#5f259f;color:#fff;border:0;border-radius:10px;padding:14px 22px;font:600 17px/1.3 system-ui,sans-serif;cursor:pointer;width:100%;display:flex;align-items:center;justify-content:center;gap:12px}button img{border-radius:50%;box-shadow:0 0 0 2px #fff;flex:none}
button.cf{background:#000;font-size:18px}button.cf img{box-shadow:none}button:disabled{opacity:.6;cursor:default}
.small{font-size:13px;margin:14px 0 0}a{color:#8a6a2f}</style></head><body><main class="card"><p class="shop">Ink &amp; Chai</p>${inner}</main></body></html>`,
});
const HELP = '<p class="small">Need help? Reply to us on WhatsApp or write to <a href="mailto:support@inkandchai.in">support@inkandchai.in</a>.</p>';

const payForm = (t, note) => page(`Pay for order ${t.id}`, `
<h1>${t.kind === 'pay_later' ? 'Pay for your Pay Later order' : 'Complete your order'}</h1>
<div class="amt">${rupees(t.due)}</div>
<p>Order ${esc(t.id)}<br>${esc(String(t.books || '').slice(0, 300))}</p>
${note ? `<p class="note">${esc(note)}</p>` : ''}
<form method="post"><button type="submit"><img src="/images/pay/phonepe.webp?v=2" width="30" height="30" alt="">Pay ${rupees(t.due)} with PhonePe</button></form>
<p class="small">UPI, cards, wallets and net banking.</p>${HELP}`);
const paidPage = (t) => page('Payment received', `<h1>✅ Payment received</h1><div class="amt">${rupees(t.due)}</div>
<p>Thank you! Order ${esc(t.id)} is paid.${t.kind === 'bot' ? ' We will send your tracking link on WhatsApp once it ships.' : ''}</p>
<p><a href="https://inkandchai.in/track/?id=${encodeURIComponent(t.id)}">Track your order</a></p>${HELP}`);
const waitPage = (t, self, tries, whom = `PhonePe to confirm order ${t.id}`) => page('Checking your payment', `<h1>Checking your payment</h1>
<p>We are waiting for ${esc(whom)}. ${tries < 12 ? 'This page updates by itself.' : 'This can take a few minutes. Please open this link again later.'}</p>
<p class="note">If money has left your account, please do not pay again.</p>
<p><a href="${esc(self)}">Back to payment</a></p>${HELP}`, { refresh: tries < 12 ? `${self}?back=${tries + 1}` : '' });

// ── A link made in the admin ────────────────────────────────────────────────
// Cashfree's page is opened by its own script, which must see that it is our
// website that opens it: the name of the site, never the link itself.
const OPENER = `<script>(function(){
var b=document.getElementById('pay'),m=document.getElementById('msg'),label=b.innerHTML,sdk;
function load(){return sdk||(sdk=new Promise(function(ok,bad){var s=document.createElement('script');s.src='https://sdk.cashfree.com/js/v3/cashfree.js';
s.onload=function(){typeof Cashfree==='function'?ok(Cashfree):bad(new Error('no script'))};s.onerror=function(){sdk=null;s.remove();bad(new Error('no script'))};document.head.appendChild(s)}))}
function idle(t){b.disabled=false;b.innerHTML=label;m.textContent=t||'';m.hidden=!t}
load().catch(function(){});
b.onclick=async function(){b.disabled=true;b.textContent='Opening…';m.hidden=true;
try{var C=await load(),r=await fetch(location.pathname,{method:'POST'}),d=await r.json();
if(!d.session){location.replace(location.pathname+'?back=1');return}
var x=await C({mode:d.mode}).checkout({paymentSessionId:d.session,redirectTarget:'_self'});if(x&&x.error)throw new Error(x.error.message)}
catch(e){idle('The payment page did not open. Please check your internet connection and try again.')}};
addEventListener('pageshow',function(e){if(e.persisted)idle()})})()</script>`;

async function adminLink(event, id, self, back, deps) {
  if (event.httpMethod === 'POST') {
    const r = await P.press(id, deps);
    return { statusCode: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(r && r.session ? { session: r.session, mode: cf.mode() } : {}) };
  }
  const r = await P.look(id, deps);
  if (!r) return page('Link not valid', `<h1>This link is no longer in use</h1><p>Please message us and we will help.</p>${HELP}`, { status: 404 });
  const l = r.link; const amount = P.rupees(l.amount); const until = P.dateIST(l.until);
  if (r.where === 'paid') {
    return page('Payment received', `<h1>✅ Payment received</h1><div class="amt">${amount}</div><p>Thank you! ${esc(l.purpose)}</p>
${l.payment ? `<p class="small">Payment number ${esc(l.payment)}</p>` : ''}${HELP}`);
  }
  if (r.where === 'pending') return waitPage(l, self, back || 1, 'Cashfree to confirm your payment');
  if (r.where === 'cancelled') return page('Link cancelled', `<h1>This payment link was cancelled</h1><p>Please message us if you still want to pay.</p>${HELP}`);
  if (r.where === 'expired') return page('Link expired', `<h1>This payment link has expired</h1><p>It worked until ${until}. Please message us and we will send you a new one.</p>${HELP}`);
  return page(`Pay ${amount}`, `<h1>${esc(l.purpose)}</h1><div class="amt">${amount}</div>
<p class="note" id="msg"${back ? '' : ' hidden'}>${back ? 'That payment did not go through. You can try again.' : ''}</p>
<button type="button" id="pay" class="cf"><img src="/images/pay/cashfree.svg?v=2" width="30" height="30" alt="">Pay ${amount}</button>
<p class="small">UPI, cards, wallets and net banking, through Cashfree Payments.<br>This link works until ${until}.</p>${HELP}${OPENER}`, { referrer: 'strict-origin' });
}

async function probe(event, deps) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const blocked = require('./utils/admin-auth').requireAdmin(event, headers);
  if (blocked) return blocked;
  const moid = `PROBE-${Date.now()}_L1`;
  try {
    const url = await (deps.createPage || L.createPage)({ moid, amountPaise: 100, message: 'Ink & Chai link check', returnUrl: 'https://inkandchai.in/' });
    const s = await L.pageStatus(moid, deps);
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, page: new URL(url).host, state: s.state, signed: !!L.sign('X') }) };
  } catch (e) { return { statusCode: 200, headers, body: JSON.stringify({ ok: false, error: e.message }) }; }
}

async function handle(event = {}, deps = {}) {
  if (event.httpMethod === 'POST' && /^\/\.netlify\/functions\/pay-link\/?$/.test(String(event.path || ''))) return probe(event, deps);
  const m = /^\/pay\/([^/]+)\/([^/]+)\/?$/.exec(String(event.path || ''));
  let id = '';
  try { id = m ? decodeURIComponent(m[1]) : ''; } catch { id = ''; }
  if (!id || !L.verify(id, m[2])) return page('Link not valid', `<h1>This link is not valid</h1><p>It may have been cut short. Please open it again from our message.</p>${HELP}`, { status: 404 });
  const self = `/pay/${encodeURIComponent(id)}/${m[2]}`;
  const back = Math.max(0, Math.min(99, parseInt((event.queryStringParameters || {}).back, 10) || 0));
  try {
    if (P.isLink(id)) return await adminLink(event, id, self, back, deps);
    const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const t = await L.loadTarget(db, id, deps);
    if (!t) return page('Link not valid', `<h1>This link is no longer in use</h1><p>Please message us and we will help.</p>${HELP}`, { status: 404 });
    if (t.paid) return paidPage(t);
    const review = () => page('We are checking', `<h1>We are checking your payment</h1><p>Our team will confirm order ${esc(id)} shortly. Please do not pay again.</p>${HELP}`);
    const closed = () => page('Nothing to pay', `<h1>${esc(t.closed)}</h1><p>Message us if you still want these books.</p>${HELP}`);

    if (event.httpMethod === 'POST') {
      if (t.closed) {
        // A page opened before it closed may have been paid since.
        const w = await L.check(db, t, deps);
        return w === 'paid' ? paidPage(t) : w === 'review' ? review() : closed();
      }
      const r = await L.openPage(db, t, deps);
      if (r.redirect) return { statusCode: 303, headers: { Location: r.redirect, 'Cache-Control': 'no-store' }, body: '' };
      if (r.paid) return paidPage(t);
      return r.review ? review() : waitPage(t, self, 1);
    }

    const where = await L.check(db, t, deps);
    if (where === 'paid') return paidPage(t);
    if (where === 'review') return review();
    if (back && where === 'pending') return waitPage(t, self, back);
    if (t.closed) return closed();
    return payForm(t, back && where === 'failed' ? 'That payment did not go through. You can try again.' : '');
  } catch (e) {
    console.error('[pay-link]', id, e.message);
    return page('Try again', `<h1>We could not open the payment page</h1><p>Please try again in a minute. If money has left your account, please do not pay again: message us.</p><p><a href="${esc(self)}">Try again</a></p>${HELP}`, { status: 503 });
  }
}

exports.handler = (event) => handle(event);
exports._test = { handle };

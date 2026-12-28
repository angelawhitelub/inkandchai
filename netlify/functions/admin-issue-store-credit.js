/**
 * Netlify Function: admin-issue-store-credit   (admin: the owner, or a login ticked “Give store credit”)
 * POST /.netlify/functions/admin-issue-store-credit
 *   { order_id: "IC-…" or its last 5 letters, amount: 534, reason: "…",
 *     email: false, dry_run = true }
 *
 * Owner, 16 Dec 2026: "add feature in admin panel to issue store credit for
 * specific orders" (first for IC-CW-20261126-JST80, a wrong-book return that
 * was cancelled before any credit came out). Mints a ready-to-use SCRATCH-
 * code for the order's customer, exactly like a store-credit return does
 * (utils/return-refund mintWalletCredit: 6 months, usable on an order of at
 * least its own value).
 *
 * Dry run by default: it shows what the customer paid, the credits already
 * minted for this order and the code that would be made, and changes nothing.
 * One order gets one store credit (owner, 25 Dec 2026), whoever gave it and
 * whether by hand or for a return: a second is refused, with no way round it
 * (utils/store-credit-guard). If the check cannot be made, nothing is issued.
 * The customer is emailed only when email:true; the reply always carries a
 * message the owner can paste into WhatsApp.
 */

const { createClient } = require('@supabase/supabase-js');
const refundLog = require('./utils/refund-log');
const { requireAdmin, getAdminPayload } = require('./utils/admin-auth');
const staffPermissions = require('./utils/staff-permissions');
const guard = require('./utils/store-credit-guard');
const { mintWalletCredit, refundBasePaise, WALLET_EXPIRY_DAYS } = require('./utils/return-refund');
const { sendEmail } = require('./utils/email');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
const MAX_RUPEES = 20000;            // a typo guard, not a policy

const rupees = (paise) => Math.round(Number(paise || 0) / 100);

async function findOrder(supabase, raw) {
  const id = String(raw || '').toUpperCase().replace(/\s+/g, '').trim();
  if (!id) return { error: 'Send the order number.' };
  if (/^[A-Z0-9]{5}$/.test(id)) {
    const { data, error } = await supabase.from('orders').select('*')
      .ilike('razorpay_order_id', `%-${id}`).order('created_at', { ascending: false }).limit(3);
    if (error) return { error: 'Could not read the order.' };
    if (!data || !data.length) return { error: `No order ends in ${id}.` };
    if (data.length > 1) return { error: `More than one order ends in ${id}: ${data.map((o) => o.razorpay_order_id).join(', ')}. Use the full number.` };
    return { order: data[0] };
  }
  const { data, error } = await supabase.from('orders').select('*').eq('razorpay_order_id', id).maybeSingle();
  if (error) return { error: 'Could not read the order.' };
  if (!data) return { error: `Order ${id} not found.` };
  return { order: data };
}

function pasteMessage(order, code, valueRs) {
  const first = String(order.customer_name || '').trim().split(/\s+/)[0] || 'there';
  return `Hi ${first}, we've added ₹${valueRs} Ink & Chai store credit for your order ${order.razorpay_order_id}. `
    + `Your code is ${code}. Enter it in the coupon box at checkout on inkandchai.in (valid for 6 months, `
    + `on an order of ₹${valueRs} or more).`;
}

function emailHtml(order, code, valueRs, reason) {
  const first = String(order.customer_name || '').trim().split(/\s+/)[0] || 'there';
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#2a2018;background:#faf7f2;">
    <h2 style="font-family:Georgia,serif;font-weight:400;color:#8a6a1f;">Your store credit is ready</h2>
    <p>Hi ${esc(first)}, we've added Ink &amp; Chai store credit for your order ${esc(order.razorpay_order_id)}${reason ? ` (${esc(reason)})` : ''}:</p>
    <div style="margin:16px 0;padding:16px;background:#f4ecd9;border:1px dashed #c9a84c;text-align:center;">
      <div style="font-family:monospace;font-size:22px;color:#8a3a1f;margin:4px 0;">${esc(code)}</div>
      <div style="font-size:20px;color:#4a9d4a;font-weight:600;">₹${valueRs.toLocaleString('en-IN')}</div>
      <div style="font-size:12px;color:#8a7a62;">valid 6 months</div>
    </div>
    <p style="font-size:13px;">Enter the code in the coupon box at checkout on your next order of ₹${valueRs.toLocaleString('en-IN')} or more.</p>
    <p style="font-size:12px;color:#8a7a62;margin-top:20px;">Ink &amp; Chai · inkandchai.in</p>
  </div>`;
}

function alreadyText(order, credits) {
  const list = credits.map((c) => `${c.code} ₹${c.value} (${c.used_on ? `used on ${c.used_on}` : c.status}${c.order_id && c.order_id !== order.razorpay_order_id ? `, given on ${c.order_id}` : ''})`).join(', ');
  return `Store credit was already given for this order: ${list}. A second one cannot be issued.`;
}

async function issueStoreCredit(supabase, body = {}, deps = {}) {
  const mint = deps.mintWalletCredit || mintWalletCredit;
  const mail = deps.sendEmail || sendEmail;
  const dryRun = body.dry_run !== false;

  const found = await findOrder(supabase, body.order_id);
  if (found.error) return { status: found.order === undefined && /not found|No order/.test(found.error) ? 404 : 400, error: found.error };
  const order = found.order;

  const paidRs = rupees(refundBasePaise(order));
  let checked;
  try {
    checked = await Promise.all([
      (deps.creditsFor || guard.creditsFor)(supabase, order),
      supabase.from('return_requests').select('status, refund_method, refund_status, refund_amount_paise').eq('order_id', order.id).limit(5),
    ]);
    if (checked[1].error) throw new Error(checked[1].error.message);
  } catch (e) {
    console.error('[admin-issue-store-credit] check failed:', e.message);
    return { status: 503, error: 'Could not check whether this order already has store credit, so nothing was issued. Please try again.' };
  }
  const credits = checked[0].map((c) => ({
    code: c.code, value: rupees(c.value_paise), status: c.status, order_id: c.source_order_id,
    created_at: c.created_at, used_on: c.redeemed_order_id || null,
  }));
  // A return that will give its own credit when the courier picks it up.
  const due = (checked[1].data || []).find((r) => r.refund_method === 'wallet' && r.refund_status === 'awaiting_return_delivery'
    && !['rejected', 'cancelled'].includes(String(r.status || '').toLowerCase()));

  const info = {
    order_id: order.razorpay_order_id,
    customer: order.customer_name || '',
    has_email: !!order.customer_email,
    order_status: order.status,
    paid: paidRs,
    existing_credits: credits,
    return_credit_due: due ? rupees(due.refund_amount_paise) : 0,
  };

  const hasAmount = body.amount !== undefined && body.amount !== null && String(body.amount).trim() !== '';
  const amount = Math.round(Number(body.amount));
  if (!hasAmount) {
    if (dryRun) return { status: 200, dry_run: true, ...info, suggested_amount: paidRs };
    return { status: 400, error: 'Send the amount in rupees.', ...info };
  }
  if (!Number.isFinite(amount) || amount < 1) return { status: 400, error: 'The amount must be at least ₹1.', ...info };
  if (amount > MAX_RUPEES) return { status: 400, error: `₹${amount} looks like a typo (the most is ₹${MAX_RUPEES}).`, ...info };
  if (!order.customer_phone && !order.customer_email) return { status: 409, error: 'This order has no phone or email, so the credit could not be tied to the customer.', ...info };
  if (credits.length) return { status: 409, error: alreadyText(order, credits), already: true, ...info };

  const reason = String(body.reason || '').trim().slice(0, 120);
  const preview = { ...info, amount, reason, email: body.email === true && !!order.customer_email, valid_days: WALLET_EXPIRY_DAYS };
  if (dryRun) return { status: 200, dry_run: true, ...preview };

  let minted;
  try { minted = await mint(supabase, { order, valuePaise: amount * 100, already: 0 }); }
  catch (e) {
    if (e && e.code === 'ALREADY_ISSUED') return { status: 409, error: `${e.message} Nothing more was issued.`, already: true, ...info };
    throw e;
  }
  const valueRs = rupees(minted.value_paise);
  await refundLog.note({ kind: 'refund', order, amount: minted.value_paise, gateway: 'Store credit', refund_id: minted.code, how: 'Store credit given', reason });
  let emailed = false;
  if (preview.email) {
    try {
      await mail({ to: order.customer_email, subject: `Your ₹${valueRs} store credit is ready (${order.razorpay_order_id})`, html: emailHtml(order, minted.code, valueRs, reason) });
      emailed = true;
    } catch (e) { console.warn('admin-issue-store-credit email:', e && e.message); }
  }
  console.log(`[admin-issue-store-credit] ${order.razorpay_order_id}: ${minted.code} ₹${valueRs}${reason ? ` (${reason})` : ''}${emailed ? ', emailed' : ''}`);
  return {
    status: 200, issued: true, ...preview,
    code: minted.code, value: valueRs, expires_at: minted.expires_at, emailed,
    message: pasteMessage(order, minted.code, valueRs),
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };
  const blocked = requireAdmin(event, CORS); if (blocked) return blocked;

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const { status, ...out } = await issueStoreCredit(supabase, body);
    // The owner sees in Admin Access what employees gave.
    const who = getAdminPayload(event);
    if (out.issued && staffPermissions.isStaff(who)) {
      await staffPermissions.logStaffCredit({
        at: new Date().toISOString(), by: staffPermissions.normEmail(who.sub),
        order_id: out.order_id, amount: out.value, code: out.code, reason: out.reason || '',
      }).catch((e) => console.error('[admin-issue-store-credit] staff log:', e.message));
    }
    return { statusCode: status, headers: CORS, body: JSON.stringify(out) };
  } catch (err) {
    console.error('admin-issue-store-credit:', err && err.message);
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: 'Something went wrong; check the order before trying again.' }) };
  }
};

exports._test = { issueStoreCredit, findOrder, pasteMessage };

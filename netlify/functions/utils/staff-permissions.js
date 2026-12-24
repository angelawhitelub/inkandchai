/**
 * What each employee login may do (owner, 24 Dec 2026: "add different
 * permissions to add for employee like store credit, refund issuance,
 * replacement creation etc").
 *
 * utils/admin-auth still decides which FUNCTIONS a staff login can reach at
 * all. This file narrows that per employee: the owner ticks boxes in Admin
 * Access, the ticks are kept in KV by email, and the Worker hands them to every
 * function call made with a staff token (event.staffAccess, set in
 * worker/index.js; it is not a header, so a browser cannot send it).
 *
 * A login with no saved ticks has the defaults below, which are exactly what
 * customer care could do before the boxes existed. Anything newly possible
 * starts off.
 */

const STORE = 'admin';
const KEY = 'staff-permissions';
const KV_KEY = `${STORE}:${KEY}`;           // what the blobs shim writes in KV
const CREDITS_KEY = 'staff-credits';        // store credit given by employees
const CREDITS_KEPT = 100;

const store = () => require('@netlify/blobs').getStore(STORE);

const PERMISSIONS = [
  { id: 'refunds', label: 'Issue refunds', on: true, hint: 'Full and part refunds, UPI refunds, and paying a received return' },
  { id: 'store_credit', label: 'Give store credit', on: false, hint: 'The 🎟️ Store credit button: they choose the amount' },
  { id: 'replacements', label: 'Create replacements', on: true, hint: 'Send a book again free or paid, and change the books in it' },
  { id: 'clone_orders', label: 'Clone orders', on: true, hint: 'Copy an order as a new order' },
  { id: 'returns', label: 'Handle returns', on: true, hint: 'Approve, reject, book the pickup or cancel a return' },
  { id: 'cancel_orders', label: 'Cancel orders', on: true, hint: 'An order paid online also needs “Issue refunds”, because cancelling pays it back' },
  { id: 'edit_orders', label: 'Edit orders', on: true, hint: 'Name, phone, address, books, status, COD or prepaid' },
  { id: 'tickets', label: 'Answer tickets', on: true, hint: 'The Tickets tab' },
  { id: 'close_quietly', label: 'Close a ticket without telling the customer', on: false, hint: 'Otherwise every close sends an email and WhatsApp' },
  { id: 'bot_inbox', label: 'WhatsApp Bot Inbox', on: true, hint: 'Read and answer WhatsApp chats' },
  { id: 'reels', label: 'Reels', on: true, hint: 'Add and change the reels on the website' },
];
const BY_ID = Object.fromEntries(PERMISSIONS.map((p) => [p.id, p]));

// What an endpoint needs. Every group must be met; inside a group any one is
// enough. Endpoints not listed need nothing beyond utils/admin-auth.
const all = (...ids) => () => ids.map((id) => [id]);
const NEEDS = {
  'update-order-status': (b) => (b.status === 'cancelled' ? [['cancel_orders']]
    : b.status === 'refunded' ? [['edit_orders'], ['refunds']] : [['edit_orders']]),
  'courier-cancel-shipment': all('cancel_orders'),
  // These cancel the order AND pay it back in one go.
  'courier-void-stuck': all('cancel_orders', 'refunds'),
  'admin-not-picked-up-cancel': all('cancel_orders', 'refunds'),
  'cancel-replacement': all('cancel_orders', 'refunds'),
  'admin-reship-voided': all('edit_orders'),
  'update-order-details': all('edit_orders'),
  'admin-fix-address': all('edit_orders'),
  'set-order-payment-type': all('edit_orders'),
  'phonepe-refund': all('refunds'),
  'razorpay-refund': all('refunds'),
  'phonepe-retry-refunds-background': all('refunds'),
  'request-refund-upi': all('refunds'),
  'mark-refund-upi-paid': all('refunds'),
  'submit-refund-upi': all('refunds'),
  'process-return': (b) => {
    if (b.action === 'refund_phonepe' || b.action === 'mark_refunded') return [['returns'], ['refunds']];
    if (b.action === 'issue_wallet') return [['returns'], ['refunds', 'store_credit']];
    return [['returns']];
  },
  'admin-create-replacement': all('replacements'),
  'update-replacement-items': all('replacements'),
  'admin-clone-order': all('clone_orders'),
  'admin-issue-store-credit': all('store_credit'),
  'admin-apply-store-credit': all('store_credit'),
  'admin-support-tickets': (b) => (b.action === 'close' && b.quiet ? [['tickets'], ['close_quietly']] : [['tickets']]),
  'bot-inbox': all('bot_inbox'),
  'retry-missed-bot-replies': all('bot_inbox'),
  'admin-site-reels': all('reels'),
  'upload-site-reel': all('reels'),
  'sign-product-video-upload': all('reels'),
};

const normEmail = (e) => String(e || '').replace(/^email:/, '').trim().toLowerCase();

/** Every permission as true/false: the saved ticks over the defaults. */
function effective(saved) {
  const s = saved && typeof saved === 'object' ? saved : {};
  return Object.fromEntries(PERMISSIONS.map((p) => [p.id, typeof s[p.id] === 'boolean' ? s[p.id] : p.on]));
}

/** Only known ids, only true/false. */
function clean(input) {
  const out = {};
  for (const p of PERMISSIONS) if (input && typeof input[p.id] === 'boolean') out[p.id] = input[p.id];
  return out;
}

/**
 * Worker side: what to attach to the event for these staff emails.
 * `map` is the saved KV value; undefined means it could not be read.
 */
function accessFor(emails, map) {
  if (map === undefined) return { unreadable: true };
  return { byEmail: Object.fromEntries(emails.map((e) => [e, effective((map || {})[e])])) };
}

/** This verified staff payload's permissions, or null when they are not known. */
function permissionsOf(payload, event) {
  const a = event && event.staffAccess;
  if (!a) return effective(null);           // in-process and tests: the defaults
  return (!a.unreadable && a.byEmail && a.byEmail[normEmail(payload.sub)]) || null;
}

const isStaff = (payload) => !!(payload && payload.role && payload.role !== 'owner');

/** May the person behind this request do `id`? The owner may do everything. */
function allowed(payload, event, id) {
  if (!isStaff(payload)) return true;
  const p = permissionsOf(payload, event);
  return !!(p && p[id]);
}

/** Why this staff request is refused, or '' when it may go on. */
function refusal(payload, name, event) {
  if (!isStaff(payload)) return '';
  const need = NEEDS[name];
  if (!need) return '';
  let body = {};
  // A body the handler cannot read either is refused there with its own 400.
  try { body = JSON.parse((event && event.body) || '{}') || {}; } catch { body = {}; }
  const mine = permissionsOf(payload, event);
  if (!mine) return 'Could not check what your login may do. Please try again in a minute.';
  const missing = need(body).find((group) => !group.some((id) => mine[id]));
  if (!missing) return '';
  return `Your login is not allowed to do this (${missing.map((id) => BY_ID[id].label).join(' or ')}). The owner can turn it on in Admin Access.`;
}

/** Throws when storage cannot be read, so a save never wipes the other logins. */
async function readAll(st = store()) {
  return (await st.get(KEY, { type: 'json' })) || {};
}

async function savePermissions(email, input, st = store()) {
  const e = normEmail(email);
  const map = await readAll(st);
  // The full set is stored, so a later change of a default never moves a login the owner has set.
  map[e] = { ...effective(map[e]), ...clean(input) };
  await st.setJSON(KEY, map);
  return map[e];
}

/** A line for the owner each time an employee gives store credit. */
async function logStaffCredit(entry, st = store()) {
  const list = (await st.get(CREDITS_KEY, { type: 'json' })) || [];
  await st.setJSON(CREDITS_KEY, [entry, ...(Array.isArray(list) ? list : [])].slice(0, CREDITS_KEPT));
}
async function readStaffCredits(st = store()) {
  const list = await st.get(CREDITS_KEY, { type: 'json' }).catch(() => null);
  return Array.isArray(list) ? list : [];
}

module.exports = {
  STORE, KEY, KV_KEY, PERMISSIONS, NEEDS,
  effective, clean, accessFor, permissionsOf, isStaff, allowed, refusal, normEmail,
  readAll, savePermissions, logStaffCredit, readStaffCredits,
};

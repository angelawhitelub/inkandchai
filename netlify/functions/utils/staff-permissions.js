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
 * starts off, except payment links: the owner asked for those "for me and my
 * employee" (2 Jan 2027). They bring money in and can send none out.
 */

const STORE = 'admin';
const KEY = 'staff-permissions';
const KV_KEY = `${STORE}:${KEY}`;           // what the blobs shim writes in KV
const CREDITS_KEY = 'staff-credits';        // store credit given by employees
const CREDITS_KEPT = 100;

const store = () => require('@netlify/blobs').getStore(STORE);

const PERMISSIONS = [
  { group: 'Orders', id: 'edit_orders', label: 'Edit orders', on: true, hint: 'Name, phone, address, books, status, COD or prepaid' },
  { group: 'Orders', id: 'cancel_orders', label: 'Cancel orders', on: true, hint: 'An order paid online also needs “Issue refunds”, because cancelling pays it back' },
  { group: 'Orders', id: 'clone_orders', label: 'Clone orders', on: true, hint: 'Copy an order as a new order' },
  { group: 'Orders', id: 'replacements', label: 'Create replacements', on: true, hint: 'Send a book again free or paid, and change the books in it' },
  { group: 'Orders', id: 'new_orders', label: 'Create new orders', on: false, hint: 'From a chat screenshot or copied text, and “Push to Orders” in Book Requests' },
  { group: 'Orders', id: 'cod_block', label: 'Block a customer from COD', on: false, hint: 'The 🚫 Block COD button on an order. They can still pay online' },

  { group: 'Money', id: 'refunds', label: 'Issue refunds', on: true, hint: 'Full and part refunds, UPI refunds, and paying a received return' },
  { group: 'Money', id: 'payment_links', label: 'Create payment links', on: true, hint: 'A Cashfree link for any amount to any customer, and the list of who paid' },
  { group: 'Money', id: 'store_credit', label: 'Give store credit', on: false, hint: 'The 🎟️ Store credit button: they choose the amount' },
  { group: 'Money', id: 'refund_notice', label: 'Send a refund notice', on: false, hint: 'Tells the customer about a refund you made by hand. Sends no money' },

  { group: 'Shipping and packing', id: 'print_labels', label: 'Download shipping labels', on: false, hint: 'One label, or all labels waiting for pickup, and the pickup pending report' },
  { group: 'Shipping and packing', id: 'book_couriers', label: 'Book couriers', on: false, hint: 'Ship one order at a time, reassign its AWB or split it. Every booking uses your courier wallet' },
  { group: 'Shipping and packing', id: 'warehouse', label: 'Warehouse app', on: false, hint: 'Count the shelf by photo, print labels for books on it, mark returns damaged or missing' },
  { group: 'Shipping and packing', id: 'returns', label: 'Handle returns', on: true, hint: 'Approve, reject, book the pickup or cancel a return' },
  { group: 'Shipping and packing', id: 'ndr', label: 'Failed deliveries (NDR)', on: false, hint: 'Tell the courier to try again, or give a new phone number or address' },

  { group: 'Customers', id: 'tickets', label: 'Answer tickets', on: true, hint: 'The Tickets tab' },
  { group: 'Customers', id: 'close_quietly', label: 'Close a ticket without telling the customer', on: false, hint: 'Otherwise every close sends an email and WhatsApp' },
  { group: 'Customers', id: 'bot_inbox', label: 'WhatsApp Bot Inbox', on: true, hint: 'Read and answer WhatsApp chats' },
  { group: 'Customers', id: 'book_requests', label: 'Book Requests', on: false, hint: 'See books customers asked for, and mark them contacted, added or closed' },
  { group: 'Customers', id: 'reviews', label: 'Reviews', on: false, hint: 'Approve, edit and add reviews. Rejecting one deletes it for good' },
  { group: 'Customers', id: 'abandoned', label: 'Abandoned carts', on: false, hint: 'See customers who left checkout, and email them one at a time' },
  { group: 'Customers', id: 'feedback', label: 'Feedback and bug reports', on: false, hint: 'Read what customers wrote about the website' },

  { group: 'Books and website', id: 'edit_books', label: 'Edit books', on: false, hint: 'Price, stock, sold out, details, photos, and per-book settings such as COD off' },
  { group: 'Books and website', id: 'add_books', label: 'Add new books', on: false, hint: 'Create Listing, and Copy Listing in the product editor when “Edit books” is on' },
  { group: 'Books and website', id: 'reels', label: 'Reels', on: true, hint: 'Add and change the reels on the website' },
];

// Never tickable. Shown to the owner under the boxes.
const OWNER_ONLY = [
  'Revenue, profit, sales reports and visitor figures',
  'Downloading the full order or customer list, and bulk WhatsApp or email to customers',
  'Booking, pushing or cancelling many parcels at once, and courier wallets',
  'Deleting orders or product pages, redirects, blocked countries and bulk price changes',
  'Coupons, promotions, banners, bundles, eBooks and Pay Later',
  'Automatic switches (Tools), bot instructions and Ink AI',
  'RTO refunds approval, copyright reports, passkeys and Admin Access',
];
const BY_ID = Object.fromEntries(PERMISSIONS.map((p) => [p.id, p]));

// What an endpoint needs. Every group must be met; inside a group any one is
// enough. Endpoints not listed need nothing beyond utils/admin-auth.
const all = (...ids) => () => ids.map((id) => [id]);
const any = (...ids) => () => [ids];
// A part of an endpoint that no tick opens.
const OWNER = Object.freeze(['owner']);
const unless = (ownerPart, id) => (b) => (ownerPart(b) ? [OWNER] : [[id]]);
// One order, booked by the normal rules: no lists, background jobs or overrides.
const oneOrder = (b) => typeof b.order_id === 'string' && !!b.order_id && !['order_ids', 'force', 'cancel_existing', 'released_elsewhere', 'panel_ship', 'suffix', 'courier_id'].some((k) => b[k])
  && (!b.action || b.action === 'serviceability');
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
    if (['refund_phonepe', 'mark_refunded', 'mark_received'].includes(b.action)) return [['returns'], ['refunds']];
    if (b.action === 'issue_wallet') return [['returns'], ['refunds', 'store_credit']];
    return [['returns']];
  },
  'admin-create-replacement': all('replacements'),
  'update-replacement-items': all('replacements'),
  'admin-clone-order': all('clone_orders'),
  'admin-issue-store-credit': all('store_credit'),
  'admin-apply-store-credit': all('store_credit'),
  'admin-payment-links': unless((b) => b.action === 'probe', 'payment_links'),
  'admin-support-tickets': (b) => (b.action === 'close' && b.quiet ? [['tickets'], ['close_quietly']] : [['tickets']]),
  'bot-inbox': all('bot_inbox'),
  'retry-missed-bot-replies': all('bot_inbox'),
  'admin-site-reels': all('reels'),
  'upload-site-reel': all('reels'),
  'sign-product-video-upload': any('reels', 'reviews', 'edit_books'),

  // Added 26 Dec 2026 ("add more permissions for employee"). All start off.
  'admin-screenshot-order': all('new_orders'),
  'push-book-request': all('new_orders'),
  'admin-cod-block': unless((b) => ['address_rule', 'fake_rule'].includes(b.action), 'cod_block'),
  'admin-refund-notice': all('refund_notice'),

  'admin-order-label': any('print_labels', 'book_couriers', 'warehouse'),
  'admin-xpressbees-labels': all('print_labels'),
  'admin-nimbuspost-labels': all('print_labels'),
  'admin-pickup-report-pdf': all('print_labels'),
  'xpressbees-ship': unless((b) => !oneOrder(b), 'book_couriers'),
  'nimbuspost-ship': unless((b) => !oneOrder(b), 'book_couriers'),
  'admin-reassign-awb': all('book_couriers'),
  'admin-split-order': all('book_couriers'),
  'admin-warehouse': unless((b) => b.action === 'clear', 'warehouse'),
  // The automatic sending switch, and emailing customers in bulk, stay with the owner.
  'ndr-manager': unless((b) => b.action === 'settings' || (b.action === 'address_asks' && b.send === true), 'ndr'),

  'get-book-requests': all('book_requests'),
  'site-book-request': all('book_requests'),
  'get-reviews': all('reviews'),
  'moderate-review': all('reviews'),
  'add-review': all('reviews'),
  'admin-update-review': all('reviews'),
  'get-abandoned-checkouts': all('abandoned'),
  'send-abandoned-email': all('abandoned'),
  'site-feedback': all('feedback'),
  'bug-report': all('feedback'),

  'create-product-listing': (b) => [[b.mode === 'create' || !b.slug ? 'add_books' : 'edit_books']],
  'admin-amazon-listing': all('add_books'),
  'generate-listing-copy': any('add_books', 'edit_books'),
  'update-product-override': all('edit_books'),
  'update-catalog-content': all('edit_books'),
  'update-product-shipping-rules': all('edit_books'),
  'update-aplus-content': all('edit_books'),
  'restore-listing': all('edit_books'),
  'admin-cod-rules': all('edit_books'),
  'admin-free-delivery': all('edit_books'),
  'admin-search-hidden': all('edit_books'),
  'admin-qty-limits': all('edit_books'),
  'admin-no-returns': all('edit_books'),
  'admin-marketplace-links': all('edit_books'),
  'admin-product-sample': all('edit_books'),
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
  if (missing === OWNER) return 'Only the owner can do this.';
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
  STORE, KEY, KV_KEY, PERMISSIONS, OWNER_ONLY, NEEDS,
  effective, clean, accessFor, permissionsOf, isStaff, allowed, refusal, normEmail,
  readAll, savePermissions, logStaffCredit, readStaffCredits,
};

/**
 * Centralised admin authentication.
 *
 * Why this exists:
 *   - Previously every admin function did its own ad-hoc check, half of them
 *     `if (adminKey && sent !== adminKey)` which is fail-OPEN if ADMIN_SECRET
 *     is unset (already burned us once).
 *   - Passkey login was returning the raw ADMIN_SECRET to the browser, so any
 *     stored-XSS on /admin would hand an attacker permanent god-mode.
 *
 * New model:
 *   1. Successful login (password OR passkey) returns a *signed token* —
 *      HMAC-SHA256({iat, exp, sub}) using ADMIN_TOKEN_SECRET (falls back to
 *      ADMIN_SECRET if the dedicated env var isn't set).
 *   2. Browser sends it as `X-Admin-Token` on every protected request.
 *   3. Tokens expire after `TOKEN_TTL_MS` (default 8 h) — server enforces.
 *   4. For transition we also accept the legacy `X-Admin-Key: <ADMIN_SECRET>`
 *      header, compared with `timingSafeEqual` so equality leaks no timing.
 *   5. `requireAdmin(event)` is a one-liner gate: returns null when OK, or
 *      an HTTP 401/503 response when not. Use at the top of every handler.
 */

const crypto = require('crypto');
const staffPermissions = require('./staff-permissions');

const TOKEN_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
const TOKEN_VERSION = 'v1';
const ADMIN_COOKIE_NAME = 'iac_admin_session';

// Limited staff access is intentionally narrow. Anything not listed here is
// owner-only, even if a staff member manually calls the function URL.
const STAFF_ENDPOINT_PERMISSIONS = {
  'get-orders': 'orders.read',
  'admin-wa-status': 'orders.read',
  'admin-order-report-pdf': 'orders.read',
  'admin-nimbuspost-cancelled': 'orders.read',
  'admin-bundle': 'products.write',
  'update-order-status': 'orders.manage',
  'courier-cancel-shipment': 'orders.manage',
  'courier-void-stuck': 'orders.manage',
  'admin-reship-voided': 'orders.manage',
  'admin-product-sample': 'products.write',
  'admin-support-tickets': 'support.inbox',
  'update-order-details': 'orders.manage',
  'admin-fix-address': 'orders.manage',
  'set-order-payment-type': 'orders.manage',
  'get-return-requests': 'returns.read',
  'process-return': 'returns.manage',
  'cancel-return': 'returns.manage',
  'update-replacement-items': 'replacements.manage',
  'request-refund-upi': 'replacements.manage',
  'mark-refund-upi-paid': 'replacements.manage',
  'submit-refund-upi': 'replacements.manage',
  'admin-site-reels': 'content.reels',
  'upload-site-reel': 'content.reels',
  'sign-product-video-upload': 'content.reels',
  'bot-inbox': 'support.inbox',
  // NOT whatsapp-broadcast: that is a marketing blast to every customer of the
  // last 60-90 days, never a support action (removed 16 Nov 2026).
  'retry-missed-bot-replies': 'support.inbox',
  // Customer care screens that refused staff until 16 Nov 2026 although their
  // tabs were open to staff: Not Picked Up, Missing Books, replacements' book
  // picker, returns' live tracking (GET only; the function refuses a staff POST).
  'admin-not-picked-up': 'orders.read',
  'admin-pickup-live': 'orders.read',
  'admin-product-search': 'orders.read',
  'get-products-admin': 'orders.read',
  'resend-confirmation': 'orders.manage',
  'admin-create-replacement': 'replacements.manage',
  // Clone order from the ticket's order window (owner, 24 Dec 2026).
  'admin-clone-order': 'replacements.manage',
  'return-tracking-scheduled': 'returns.read',
  'admin-not-picked-up-cancel': 'refunds.issue',
  // A staff member's own password.
  'admin-change-password': 'self.password',
  'phonepe-refund': 'refunds.issue',
  'razorpay-refund': 'refunds.issue',
  'cancel-replacement': 'refunds.issue',
  'phonepe-retry-refunds-background': 'refunds.issue',
  // Reachable, but off until the owner ticks “Give store credit” for that login.
  'admin-issue-store-credit': 'store_credit.issue',
  'admin-apply-store-credit': 'store_credit.issue',
  'phonepe-reconcile': 'refunds.issue',
  'razorpay-reconcile': 'refunds.issue',
  // Opened by the owner's box for that login, which starts off for all but
  // payment links. Every one of these must have a rule in
  // utils/staff-permissions NEEDS (tested).
  'admin-payment-links': 'ticked',
  'admin-screenshot-order': 'ticked',
  'push-book-request': 'ticked',
  'admin-cod-block': 'ticked',
  'admin-refund-notice': 'ticked',
  'admin-order-label': 'ticked',
  'admin-xpressbees-labels': 'ticked',
  'admin-nimbuspost-labels': 'ticked',
  'admin-pickup-report-pdf': 'ticked',
  'xpressbees-ship': 'ticked',
  'nimbuspost-ship': 'ticked',
  'admin-reassign-awb': 'ticked',
  'admin-split-order': 'ticked',
  'admin-warehouse': 'ticked',
  'ndr-manager': 'ticked',
  'get-book-requests': 'ticked',
  'site-book-request': 'ticked',
  'get-reviews': 'ticked',
  'moderate-review': 'ticked',
  'add-review': 'ticked',
  'admin-update-review': 'ticked',
  'get-abandoned-checkouts': 'ticked',
  'send-abandoned-email': 'ticked',
  'site-feedback': 'ticked',
  'bug-report': 'ticked',
  'create-product-listing': 'ticked',
  'admin-amazon-listing': 'ticked',
  'generate-listing-copy': 'ticked',
  'update-product-override': 'ticked',
  'update-catalog-content': 'ticked',
  'update-product-shipping-rules': 'ticked',
  'update-aplus-content': 'ticked',
  'restore-listing': 'ticked',
  'admin-cod-rules': 'ticked',
  'admin-free-delivery': 'ticked',
  'admin-search-hidden': 'ticked',
  'admin-qty-limits': 'ticked',
  'admin-no-returns': 'ticked',
  'admin-marketplace-links': 'ticked',
  'admin-product-sample': 'ticked',
};

const STAFF_ROLE_PERMISSIONS = {
  support: new Set([
    'orders.read', 'orders.manage', 'returns.read', 'returns.manage',
    'replacements.manage', 'support.inbox', 'refunds.issue', 'content.reels',
    'store_credit.issue', 'self.password', 'ticked',
  ]),
};

function getSigningSecret() {
  // Prefer a dedicated env var so rotating signing keys doesn't lock people
  // out of admin endpoints that gate on ADMIN_SECRET equality.
  return process.env.ADMIN_TOKEN_SECRET || process.env.ADMIN_SECRET || '';
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  str = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64');
}

function sign(payloadObj, secret) {
  const body = b64url(JSON.stringify(payloadObj));
  const mac  = crypto.createHmac('sha256', secret).update(body).digest();
  return `${TOKEN_VERSION}.${body}.${b64url(mac)}`;
}

/**
 * Issue a signed admin token. Optional sub identifies the principal
 * (e.g. "passkey:cred_xyz" or "password").
 */
function signAdminToken({ sub = 'admin', role = 'owner', ttlMs = TOKEN_TTL_MS } = {}) {
  const secret = getSigningSecret();
  if (!secret) throw new Error('No signing secret configured');
  const now = Date.now();
  return sign({ iat: now, exp: now + ttlMs, sub, role }, secret);
}

/** Returns the payload object if valid, otherwise null. */
function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') return null;
  const secret = getSigningSecret();
  if (!secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return null;
  const [, body, mac] = parts;
  const expected = b64url(crypto.createHmac('sha256', secret).update(body).digest());
  // Constant-time compare on equal-length strings only.
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(b64urlDecode(body).toString('utf8')); }
  catch { return null; }
  if (typeof payload?.exp !== 'number' || Date.now() > payload.exp) return null;
  return payload;
}

function parseCookies(header = '') {
  return String(header || '').split(';').reduce((out, part) => {
    const i = part.indexOf('=');
    if (i < 0) return out;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key) out[key] = value;
    return out;
  }, {});
}

function getAdminToken(event) {
  const headers = event.headers || {};
  const headerToken =
    headers['x-admin-token'] || headers['X-Admin-Token'] ||
    headers['x-admin-Token'] || '';
  if (headerToken) return headerToken;
  const cookies = parseCookies(headers.cookie || headers.Cookie || '');
  return cookies[ADMIN_COOKIE_NAME] || '';
}

function getAdminPayload(event) {
  return verifyAdminToken(getAdminToken(event));
}

function endpointName(event) {
  const path = String(event?.path || event?.requestContext?.functionName || '');
  const match = path.match(/(?:^|\/)\.netlify\/functions\/([^/?]+)/);
  return match ? match[1] : '';
}

function isOwnerPayload(payload) {
  return payload && (payload.role === 'owner' || String(payload.sub || '').startsWith('email:')) && payload.role !== 'support';
}

function hasStaffPermission(payload, event) {
  if (!payload || payload.role === 'owner' || !payload.role) return true;
  const permission = STAFF_ENDPOINT_PERMISSIONS[endpointName(event)];
  return !!permission && !!STAFF_ROLE_PERMISSIONS[payload.role]?.has(permission);
}

function legacyKeyOk(sent) {
  const expected = process.env.ADMIN_SECRET || '';
  if (!expected || !sent) return false;
  const a = Buffer.from(String(sent));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch { return false; }
}

/**
 * Returns true if the request carries a valid admin token (preferred)
 * OR the legacy admin key. Constant-time comparison throughout.
 */
function isAdminAuthed(event) {
  const headers = event.headers || {};
  if (getAdminPayload(event)) return true;
  const key =
    headers['x-admin-key'] || headers['X-Admin-Key'] || '';
  return legacyKeyOk(key);
}

/**
 * Drop-in gate: returns null when authed, or a finished 401/503 response.
 *
 *   exports.handler = async (event) => {
 *     const block = requireAdmin(event); if (block) return block;
 *     // ... rest of handler
 *   };
 */
function requireAdmin(event, cors = {}) {
  const headers = { 'Content-Type': 'application/json', ...cors };
  if (!getSigningSecret()) {
    return { statusCode: 503, headers, body: JSON.stringify({ error: 'Admin auth not configured' }) };
  }
  const payload = getAdminPayload(event);
  const legacyKey = (event.headers || {})['x-admin-key'] || (event.headers || {})['X-Admin-Key'] || '';
  const authed = !!payload || legacyKeyOk(legacyKey);
  if (!authed) {
    return { statusCode: 401, headers, body: JSON.stringify({ error: 'Unauthorized' }) };
  }
  // Legacy shared-key requests are owner access. Signed staff tokens are
  // restricted by endpoint.
  if (payload && !hasStaffPermission(payload, event)) {
    return { statusCode: 403, headers, body: JSON.stringify({ error: 'This account is not allowed to use this admin feature.' }) };
  }
  // The owner's tick boxes for this employee (Admin Access).
  const refused = payload && staffPermissions.refusal(payload, endpointName(event), event);
  if (refused) return { statusCode: 403, headers, body: JSON.stringify({ error: refused }) };
  return null;
}

/** May this request do one named thing (utils/staff-permissions)? Owner: always. */
function staffMay(event, id) {
  return staffPermissions.allowed(getAdminPayload(event), event, id);
}

module.exports = {
  getSigningSecret,
  staffMay,
  TOKEN_TTL_MS,
  ADMIN_COOKIE_NAME,
  signAdminToken,
  verifyAdminToken,
  getAdminToken,
  getAdminPayload,
  endpointName,
  STAFF_ENDPOINT_PERMISSIONS,
  STAFF_ROLE_PERMISSIONS,
  isAdminAuthed,
  requireAdmin,
  legacyKeyOk,
};

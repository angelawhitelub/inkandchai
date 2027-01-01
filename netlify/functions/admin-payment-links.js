/**
 * Netlify Function: admin-payment-links   (admin: the owner, or a login ticked “Create payment links”)
 *   GET                                                                       → { links }, newest first
 *   POST { action:'create', amount, phone, name, purpose, order, days }       → { link }
 *   POST { action:'cancel', id }                                              → { link }
 *   POST { action:'remove', id }   a cancelled or expired link, off the list  → { removed }
 *
 * The rules are in utils/payment-links; the customer's page is pay-link.js.
 */
const { requireAdmin, getAdminPayload } = require('./utils/admin-auth');
const { personOf } = require('./utils/ticket-team');
const cf = require('./utils/cashfree');
const L = require('./utils/payment-links');

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });

/** What went wrong, in words for whoever is making the link. */
function plain(message) {
  if (/max order amount/i.test(message)) return 'This is more than your Cashfree account allows in one payment. Make two smaller links, or ask Cashfree to raise the limit.';
  if (/^(The list changed|doc store)/.test(message)) return 'That could not be saved. Please try again.';
  return `Cashfree: ${message}`;
}

exports.handler = async (event) => {
  const refused = requireAdmin(event, HEADERS);
  if (refused) return refused;
  if (!cf.configured()) return json(503, { error: 'Cashfree is not set up.' });
  const by = personOf(getAdminPayload(event)) || 'owner';
  try {
    if (event.httpMethod === 'GET') return json(200, { links: (await L.readAll()).map((l) => L.view(l)) });
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
    let body;
    try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
    const id = String(body.id || '');
    const act = { create: () => L.create(body, by), cancel: () => L.cancel(id, by), remove: () => L.remove(id) }[body.action];
    if (!act) return json(400, { error: 'Unknown action' });
    const out = await act();
    return json(out.error ? 400 : 200, out.link ? { link: L.view(out.link) } : out);
  } catch (e) {
    console.error('[admin-payment-links]', e.message);
    return json(502, { error: plain(e.message) });
  }
};

/**
 * Netlify Function: admin-payment-links   (admin: the owner, or a login ticked “Create payment links”)
 *   GET                         { links }, newest first; open ones are checked with Cashfree first
 *   POST { action:'create', amount, phone, name, email, purpose, order, days, sms, mail }   → { link }
 *   POST { action:'cancel', id }                                                            → { link }
 *   POST { action:'probe' }     owner only: does Cashfree let this account make links?
 *
 * The rules are in utils/payment-links.
 */
const { requireAdmin, getAdminPayload } = require('./utils/admin-auth');
const { personOf } = require('./utils/ticket-team');
const cf = require('./utils/cashfree');
const L = require('./utils/payment-links');

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });

exports.handler = async (event) => {
  const refused = requireAdmin(event, HEADERS);
  if (refused) return refused;
  if (!cf.configured()) return json(503, { error: 'Cashfree is not set up.' });
  const by = personOf(getAdminPayload(event)) || 'owner';
  try {
    if (event.httpMethod === 'GET') return json(200, { links: (await L.readAll()).map(L.view) });
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
    let body;
    try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
    if (body.action === 'probe') return json(200, { ok: true, ...(await L.probe({ phone: body.phone, days: body.days })) });
    if (body.action !== 'create' && body.action !== 'cancel') return json(400, { error: 'Unknown action' });
    const out = body.action === 'create' ? await L.create(body, by) : await L.cancel(String(body.id || ''), by);
    return out.error ? json(400, { error: out.error }) : json(200, { ...out, link: L.view(out.link) });
  } catch (e) {
    console.error('[admin-payment-links]', e.message);
    return json(502, { error: /not enabled|not approved/i.test(e.message)
      ? 'Cashfree has not switched on payment links for your account yet. Ask Cashfree support to enable the Payment Links API.'
      : `Cashfree: ${e.message}` });
  }
};

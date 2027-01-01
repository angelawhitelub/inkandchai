/**
 * Netlify Function: cashfree-create-order   (PUBLIC)
 *   GET   { enabled, offer }               should checkout offer Cashfree, and the
 *         Paytm cashback it runs right now (utils/pay-offer; also read by the homepage)
 *   POST  same body as phonepe-create-order → { order_id, payment_session_id, mode }
 *   POST  { probe: true } (admin)          opens a Rs 1 page for no order, to
 *         check the keys and that Cashfree has approved this website.
 *         + order: 'IC-…'  instead reads that order's payment and refunds at Cashfree
 *         + hooks: true    instead lists the webhook events that have reached us
 *         + offers: 499    instead lists the offers Cashfree shows on a payment of that many rupees
 *
 * Prices, coupons, address and COD rules are phonepe-create-order's own code, so
 * the two gateways can never charge different totals.
 */
const cf = require('./utils/cashfree');

const HEADERS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HEADERS, body: '' };
  if (event.httpMethod === 'GET') {
    const intl = require('./utils/international');
    const offer = cf.checkoutOn() ? await require('./utils/pay-offer').current() : null;
    return json(200, { enabled: cf.checkoutOn(), razorpay: intl.razorpayOn(), international: intl.accepting(), ...(offer && { offer }) });
  }
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  if (body && body.probe) {
    const blocked = require('./utils/admin-auth').requireAdmin(event, HEADERS);
    if (blocked) return blocked;
    if (!cf.configured()) return json(200, { ok: false, error: 'CASHFREE_APP_ID / CASHFREE_SECRET_KEY are not set' });
    try {
      if (body.hooks) return json(200, { ok: true, hooks: await cf.hooksSeen() });
      if (body.offers) {
        const r = await cf.offersFor(Number(body.offers) || 499);
        return json(200, { ok: r.ok, status: r.status, offers: r.data });
      }
      if (body.order) {
        const s = await cf.getOrderStatus(String(body.order));
        if (!s.ok) return json(200, { ok: false, error: s.data.message || `HTTP ${s.status}` });
        return json(200, { ok: true, state: s.data.state, amount_paise: s.data.amount, payment: s.data.paymentDetails, refunds: await cf.listRefunds(String(body.order)) });
      }
    } catch (e) { return json(200, { ok: false, error: e.message }); }
    const id = `PROBE-${Date.now()}`;
    try {
      const o = await cf.createOrder({ orderId: id, amountPaise: 100, name: 'Link check', phone: '9999999999', returnUrl: 'https://inkandchai.in/', notifyUrl: 'https://inkandchai.in/.netlify/functions/cashfree-webhook' });
      const s = await cf.getOrderStatus(id);
      return json(200, { ok: true, order_id: id, state: s.data.state, detail: s.data.detail, mode: o.mode, payment_session_id: o.sessionId });
    } catch (e) { return json(200, { ok: false, error: e.message }); }
  }
  if (!cf.checkoutOn()) return json(400, { error: 'Cashfree is not available right now. Please pay with PhonePe.', code: 'cashfree_off' });
  return require('./phonepe-create-order').checkout(event, 'cashfree');
};

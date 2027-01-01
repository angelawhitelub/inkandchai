'use strict';

/**
 * Scheduled: pay-offer-scheduled -- every 15 minutes (jobs.toml).
 * Asks Cashfree whether the Paytm cashback offer still runs, for the card on
 * product pages, the homepage and the checkout (utils/pay-offer.js).
 *
 * Over HTTP it is the owner's only: GET asks now and answers what the card does.
 */

const { requireAdmin } = require('./utils/admin-auth');
const payOffer = require('./utils/pay-offer');

const HEADERS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });

exports.handler = async (event = {}) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HEADERS, body: '' };
  if (!(event.headers && event.headers['x-cloudflare-cron'])) {
    const blocked = requireAdmin(event, HEADERS);
    if (blocked) return blocked;
  }
  try {
    const doc = await payOffer.refresh();
    if (!doc.offer) console.warn('[pay-offer] Cashfree does not list the Paytm offer on the conditions the card states: no card');
    return json(200, { ok: true, card: !!payOffer.live(doc), switched_on: payOffer.on(), ...doc });
  } catch (e) {
    console.error('[pay-offer]', e.message);
    return json(502, { ok: false, error: e.message });
  }
};

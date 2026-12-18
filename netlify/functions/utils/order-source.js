'use strict';
/**
 * Where each order came from: Instagram, Google search, Google ads, WhatsApp...
 * (owner, 18 Dec 2026: "separate breakdown of all orders to check from where did
 * they actually ordered, via google or instagram").
 *
 * public/js/ad-click.js remembers the visitor's last real source for 30 days and
 * checkout sends it with the order (order_src). It is kept in the VISITOR_LOG
 * Durable Object beside the visits, so the orders table needs no new column.
 * Nothing here can fail or delay an order.
 *
 * BEFORE 18 Dec 2026 only Google Ads clicks were saved (orders.ad_click, since
 * 18 Nov): such orders read 'Google ads' or NOT_GOOGLE_ADS, never a guess.
 */
const { call, sourceOf, deviceOf, istDay, cleanPath } = require('./visitor-log');
const { cleanAdClick } = require('./ad-click');

const DIRECT = 'Typed the address / unknown';
const NOT_GOOGLE_ADS = 'Before recording: not a Google ad';
const UNKNOWN = 'Not recorded';
const PAID = /\butm_medium=(cpc|ppc|paid[\w-]*|ads?|display)\b|\butm_id\b/i;

/** One remembered touch { r: referring site, t: tags, a: in-app browser } -> a name. */
function nameOf(touch) {
  const t = touch && typeof touch === 'object' ? touch : {};
  const tags = String(t.t || '').slice(0, 400);
  const app = ['Instagram', 'Facebook'].includes(t.a) ? t.a : '';
  let name = sourceOf(String(t.r || ''), tags);
  // Instagram's own browser: its clicks also carry Facebook's fbclid, and often no referrer.
  if (app && (name === DIRECT || name === 'Facebook')) name = app;
  if ((name === 'Instagram' || name === 'Facebook') && PAID.test(tags)) name += ' ads';
  return name;
}

/** The row to keep for an order, from what checkout sent. */
function describeSource(orderId, headers, body, now = Date.now()) {
  const s = body && body.order_src && typeof body.order_src === 'object' ? body.order_src : {};
  const ua = String((headers && (headers['user-agent'] || headers['User-Agent'])) || '');
  const last = s.l && typeof s.l === 'object' ? s.l : { a: /Instagram/.test(ua) ? 'Instagram' : /FBAN|FBAV|FB_IAB/.test(ua) ? 'Facebook' : '' };
  let src = nameOf(last);
  // A Google Ads click is remembered for 90 days; it speaks only when nothing later did.
  if (src === DIRECT && /^(gclid|gbraid|wbraid):/.test(cleanAdClick(body && body.ad_click) || '')) src = 'Google ads';
  const campaign = (/\butm_campaign=([\w.-]{1,60})/i.exec(String(last.t || '')) || [])[1] || '';
  return {
    order_id: String(orderId || '').trim().toUpperCase(), day: istDay(now), at: now, src: src.slice(0, 80), campaign,
    landing: cleanPath(last.p), first_src: s.f ? nameOf(s.f).slice(0, 80) : '', device: ua ? deviceOf(ua) : '',
  };
}

async function recordOrderSource(orderId, event, body) {
  try {
    if (!orderId) return;
    await call({ op: 'origin', row: describeSource(orderId, event && event.headers, body) }, 1500);
  } catch (e) { console.warn('[order-source] not recorded', orderId, e.message); }
}

/** The source to show for an order row, given its recorded origin (or none). */
function sourceForOrder(order, origin) {
  const id = String(order.razorpay_order_id || '').toUpperCase();
  if (id.startsWith('IC-W-')) return 'WhatsApp bot';
  if (origin && origin.src) return origin.src;
  if (/^(gclid|gbraid|wbraid):/.test(order.ad_click || '')) return 'Google ads';
  return order.ad_click === 'none' ? NOT_GOOGLE_ADS : UNKNOWN;
}

module.exports = { nameOf, describeSource, recordOrderSource, sourceForOrder, DIRECT, NOT_GOOGLE_ADS, UNKNOWN };

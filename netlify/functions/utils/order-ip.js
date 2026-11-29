/**
 * The shopper's IP address on every website order (owner, 29 Nov 2026: "add ip
 * address recording for such type of cases such shubham pal so that we can
 * block them via ip blocking"). Kept in KV, not on the order row, so no table
 * change is needed:
 *
 *   catalog `order-ip:<ORDER NO>`  { ip, ua, phone, at }        180 days
 *   catalog `ip-orders:<ip>`       { orders: [{ order_id, phone, at }] }  newest 100
 *
 * Written by cod-order, phonepe-create-order, verify-payment (Razorpay, the
 * browser's own callback) and pay-later-order. Bot / admin-made orders have no
 * shopper IP. Never throws and never holds an order up.
 *
 * The IP is Cloudflare's cf-connecting-ip (the address that reached our edge;
 * the shopper cannot set it). Indian mobile data puts many people behind one
 * address (CGNAT), so an IP block is short-lived and COD-only -- see cod-risk.
 */
const TTL_SECONDS = 180 * 86400;
const MAX_PER_IP = 100;

const IP_RE = /^[0-9a-f:.]{3,45}$/i;

/** Pure: the shopper's IP from request headers, or ''. */
function clientIp(headers) {
  const h = headers || {};
  const get = (k) => h[k] || h[k.toLowerCase()] || '';
  const raw = String(get('cf-connecting-ip') || String(get('x-forwarded-for')).split(',')[0] || get('x-real-ip') || '').trim();
  return IP_RE.test(raw) ? raw.toLowerCase() : '';
}

const storeOf = (deps) => deps.store || require('@netlify/blobs').getStore('catalog');
const norm = (id) => String(id || '').trim().toUpperCase();

async function recordOrderIp(orderId, event, { phone = '' } = {}, deps = {}) {
  try {
    const ip = clientIp(event && event.headers);
    const id = norm(orderId);
    if (!ip || !id) return null;
    const store = storeOf(deps);
    const at = new Date(deps.now || Date.now()).toISOString();
    const ua = String((event.headers && (event.headers['user-agent'] || event.headers['User-Agent'])) || '').slice(0, 160);
    const p = String(phone || '').replace(/\D/g, '').slice(-10);
    await store.setJSON(`order-ip:${id}`, { ip, ua, phone: p, at }, { ttl: TTL_SECONDS });
    const cur = await store.get(`ip-orders:${ip}`, { type: 'json' }).catch(() => null);
    const list = (cur && Array.isArray(cur.orders) ? cur.orders : []).filter((o) => o && o.order_id !== id);
    await store.setJSON(`ip-orders:${ip}`, { orders: [{ order_id: id, phone: p, at }, ...list].slice(0, MAX_PER_IP) }, { ttl: TTL_SECONDS });
    return ip;
  } catch (e) {
    console.warn('[order-ip] not recorded', orderId, e.message);
    return null;
  }
}

async function readOrderIp(orderId, deps = {}) {
  try { return await storeOf(deps).get(`order-ip:${norm(orderId)}`, { type: 'json' }); } catch { return null; }
}

async function ordersFromIp(ip, deps = {}) {
  const k = String(ip || '').trim().toLowerCase();
  if (!IP_RE.test(k)) return [];
  try {
    const v = await storeOf(deps).get(`ip-orders:${k}`, { type: 'json' });
    return v && Array.isArray(v.orders) ? v.orders : [];
  } catch { return []; }
}

module.exports = { clientIp, recordOrderIp, readOrderIp, ordersFromIp, IP_RE, TTL_SECONDS };

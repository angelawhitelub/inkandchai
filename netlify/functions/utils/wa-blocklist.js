/**
 * WhatsApp numbers we never message (owner rule 2026-11-30: a removed
 * employee's number). Enforced in worker/index.js's global fetch patch, so
 * every WhatsApp send leaving the Worker is covered: utils/whatsapp.js, the
 * bot's replies, Bot Inbox, owner alerts, label and report sends, and any
 * sender written later. Env lists such as LABEL_PHONES / NPU_REPORT_PHONES
 * may still name the number; this stops the message regardless.
 *
 * List: KV catalog `wa-blocked` = { phones: ['9811690850', ...] } (last 10
 * digits). Cached 60 s per isolate. A failed read keeps the last list it had.
 */
const KEY = 'wa-blocked';
const TTL_MS = 60 * 1000;
let cache = { at: 0, set: null };

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);

/** The `to` of a WhatsApp Cloud API send, or '' when this is not one. */
function recipientOf(input, init) {
  try {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'graph.facebook.com' || !/\/(marketing_)?messages\/?$/.test(url.pathname)) return '';
    const method = String((init && init.method) || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
    if (method !== 'POST' || !init || typeof init.body !== 'string') return '';
    return last10(JSON.parse(init.body).to);
  } catch { return ''; }
}

async function blockedSet(store, now = Date.now()) {
  if (cache.set && now - cache.at < TTL_MS) return cache.set;
  try {
    const s = store || require('@netlify/blobs').getStore('catalog');
    const v = await s.get(KEY, { type: 'json' });
    cache = { at: now, set: new Set(((v && v.phones) || []).map(last10).filter((p) => p.length === 10)) };
  } catch (e) {
    console.error('[wa-blocklist] read failed:', e.message);
    if (!cache.set) return new Set();
    cache.at = now;   // keep the last good list, try again in a minute
  }
  return cache.set;
}

/** A refusal Response when this fetch is a WhatsApp send to a blocked number, else null. */
async function refuse(input, init, { store } = {}) {
  const to = recipientOf(input, init);
  if (!to) return null;
  if (!(await blockedSet(store)).has(to)) return null;
  console.warn(`[wa-blocklist] WhatsApp send to …${to.slice(-4)} refused (number is blocked)`);
  return new Response(JSON.stringify({ error: { message: 'Recipient is on the WhatsApp blocklist', code: 'wa_blocked' } }), {
    status: 403, headers: { 'Content-Type': 'application/json' },
  });
}

module.exports = { refuse, recipientOf, blockedSet, last10, KEY, _reset: () => { cache = { at: 0, set: null }; } };

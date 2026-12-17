/**
 * Public scratch card endpoint.
 *   GET  ?order_id=IC-XXXXX   → returns unscratched card created for that order, or null
 *   POST { action: 'scratch', code } → marks card scratched, returns the revealed value
 *   POST { action: 'validate', code, subtotal_paise } → validates a code for redemption at checkout
 *   GET  ?offer=1                → the prepaid cashback offer (utils/cashback) for checkout
 *   POST { action: 'mine', phone, email } → this customer's cashback: ready to use / waiting for delivery
 */

const { createClient } = require('@supabase/supabase-js');
const { earningOrderGone, rewardCardBlock, freeIfAbandoned } = require('./utils/scratch-cards');
const cashback = require('./utils/cashback');
const bindings = require('../../worker/shims/runtime-bindings');
const { clientIp } = require('./utils/order-ip');

// 'mine' hands out codes, so cap it per IP (same limiter as check-duplicate-order).
async function overLimit(ip) {
  const ns = bindings.get('INK_AI_LIMIT');
  if (!ns || typeof ns.idFromName !== 'function' || !ip) return false;
  try {
    const key = `cashback:${ip}`;
    const res = await ns.get(ns.idFromName(key)).fetch(`https://dup-limit/?key=${encodeURIComponent(key)}&limit=30&window=3600`);
    return (await res.json()).allowed === false;
  } catch (e) {
    return false;
  }
}

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

function ok(body)   { return { statusCode: 200, headers: CORS, body: JSON.stringify(body) }; }
function bad(code, msg) { return { statusCode: code, headers: CORS, body: JSON.stringify({ error: msg }) }; }

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // ── GET ?offer=1: the prepaid cashback offer, for checkout ─────────────────
  if (event.httpMethod === 'GET' && event.queryStringParameters?.offer) {
    const offer = cashback.offerSummary(await cashback.readOffer());
    return { statusCode: 200, headers: { ...CORS, 'Cache-Control': 'public, max-age=300' }, body: JSON.stringify({ cashback: offer }) };
  }

  // ── GET: fetch card for an order ───────────────────────────────────────────
  if (event.httpMethod === 'GET') {
    const orderId = (event.queryStringParameters?.order_id || '').trim();
    if (!orderId) return bad(400, 'Missing order_id');

    // An order can also have return store credit minted FROM it later: show
    // its cashback / reward card, never that.
    const { data: rows, error } = await supabase
      .from('scratch_cards')
      .select('code,value_paise,min_subtotal_paise,status,expires_at,source_order_id,created_at')
      .eq('source_order_id', orderId)
      .order('created_at', { ascending: true });

    if (error) return bad(500, error.message);
    const card = (rows || []).find((c) => cashback.isCashback(c))
      || (rows || []).find((c) => Number(c.min_subtotal_paise) !== Number(c.value_paise));
    if (!card) return ok({ card: null });
    // A cancelled or refunded order has no card to offer (utils/scratch-cards).
    if (card.status !== 'redeemed' && await earningOrderGone(supabase, card)) return ok({ card: null });

    // Don't reveal the value if still unscratched — only after they scratch
    return ok({
      card: {
        kind: cashback.isCashback(card) ? 'cashback' : 'reward',
        code: card.code,
        status: card.status,
        // hide the prize until scratched
        value_paise: card.status === 'unscratched' ? null : card.value_paise,
        min_subtotal_paise: card.min_subtotal_paise,
        expires_at: card.expires_at,
      },
    });
  }

  // ── POST ───────────────────────────────────────────────────────────────────
  if (event.httpMethod !== 'POST') return bad(405, 'Method not allowed');

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return bad(400, 'Bad JSON'); }

  const action = String(body.action || '').toLowerCase();

  // ── Action: mine — this customer's cashback (checkout offers it) ─────────
  if (action === 'mine') {
    const phone = String(body.phone || '');
    if (phone.replace(/\D/g, '').length < 10) return ok({ ready: [], waiting: [] });
    if (await overLimit(clientIp(event.headers || {}))) return ok({ ready: [], waiting: [] });
    try {
      const out = await cashback.cashbackFor(supabase, { phone, email: body.email });
      return { statusCode: 200, headers: { ...CORS, 'Cache-Control': 'no-store' }, body: JSON.stringify(out) };
    } catch (e) {
      console.warn('[scratch-card] mine:', e.message);
      return ok({ ready: [], waiting: [] });
    }
  }

  // ── Action: scratch ──────────────────────────────────────────────────────
  if (action === 'scratch') {
    const code = String(body.code || '').trim().toUpperCase();
    if (!code) return bad(400, 'Missing code');

    const { data: card, error: fetchErr } = await supabase
      .from('scratch_cards').select('*').eq('code', code).maybeSingle();
    if (fetchErr) return bad(500, fetchErr.message);
    if (!card)    return bad(404, 'Card not found');

    if (await earningOrderGone(supabase, card)) return bad(410, 'This card was cancelled along with its order.');

    if (card.status !== 'unscratched') {
      // Already scratched — just return the value (idempotent UX)
      return ok({
        success: true,
        value_paise: card.value_paise,
        code: card.code,
        min_subtotal_paise: card.min_subtotal_paise,
        expires_at: card.expires_at,
        already_scratched: true,
      });
    }

    if (new Date(card.expires_at) < new Date()) {
      await supabase.from('scratch_cards').update({ status: 'expired' }).eq('id', card.id);
      return bad(410, 'Card expired');
    }

    const { error: updErr } = await supabase
      .from('scratch_cards')
      .update({ status: 'scratched', scratched_at: new Date().toISOString() })
      .eq('id', card.id);
    if (updErr) return bad(500, updErr.message);

    return ok({
      success: true,
      value_paise: card.value_paise,
      code: card.code,
      min_subtotal_paise: card.min_subtotal_paise,
      expires_at: card.expires_at,
    });
  }

  // ── Action: validate (for checkout coupon field) ─────────────────────────
  if (action === 'validate') {
    const code = String(body.code || '').trim().toUpperCase();
    const subtotalPaise = parseInt(body.subtotal_paise, 10) || 0;
    if (!code) return bad(400, 'Missing code');

    const { data: card } = await supabase
      .from('scratch_cards').select('*').eq('code', code).maybeSingle();
    if (!card) return ok({ valid: false, reason: 'not_found' });

    // Held by a payment the customer never finished? Give it back first.
    if (card.status === 'redeemed') Object.assign(card, await freeIfAbandoned(supabase, card));
    if (card.status === 'redeemed') return ok({ valid: false, reason: 'already_used' });
    if (card.status === 'unscratched') return ok({ valid: false, reason: 'not_scratched' });
    if (new Date(card.expires_at) < new Date()) return ok({ valid: false, reason: 'expired' });
    const block = await rewardCardBlock(supabase, card);
    if (block) return ok({ valid: false, reason: block.reason, message: block.message });
    if (subtotalPaise < (card.min_subtotal_paise || 0)) {
      return ok({
        valid: false,
        reason: 'min_subtotal',
        min_subtotal_paise: card.min_subtotal_paise,
      });
    }

    return ok({
      valid: true,
      kind: cashback.isCashback(card) ? 'cashback'
        : (Number(card.min_subtotal_paise) === Number(card.value_paise) ? 'store_credit' : 'reward'),
      code: card.code,
      discount_paise: card.value_paise,
      min_subtotal_paise: card.min_subtotal_paise,
    });
  }

  return bad(400, 'Unknown action');
};

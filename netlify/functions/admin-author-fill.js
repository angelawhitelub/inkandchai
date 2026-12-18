/**
 * Owner-only: fill in missing authors on admin-added listings in bulk.
 *
 * About 21,000 imported listings arrived with no author and their pages said
 * "by Ink & Chai" (owner, 19 Dec 2026). The names are worked out offline from
 * the listing's own text, the shop it came from and Open Library; this
 * endpoint only writes them.
 *
 *   POST { items: [{ slug, author }], dry_run? }       fills blanks only
 *   POST { items: [{ slug, author }], undo: true }     blanks those it filled
 *
 * A fill never replaces a real author: it writes only where the stored one is
 * blank or a placeholder (utils/listing-title knownAuthor). An undo clears only
 * rows still holding exactly that author, so a later edit by hand is safe.
 * updated_at is left alone, as in admin-description-case.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { knownAuthor } = require('./utils/listing-title');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const MAX_ITEMS = 300;

function problem(i) {
  if (!i || typeof i.slug !== 'string' || !i.slug) return 'missing slug';
  const a = String(i.author || '');
  if (!knownAuthor(a) || a !== a.trim() || a.length > 160) return 'not a usable author';
  if (/[<>{}\u0000-\u001f\ufffd]|https?:|www\./i.test(a)) return 'not a usable author';
  return null;
}

async function handle(event = {}, deps = {}) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const block = deps.skipAuth ? null : requireAdmin(event, CORS);
  if (block) return block;
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  let body;
  try { body = JSON.parse(event.body || '{}') || {}; } catch { return json(400, { error: 'Invalid JSON' }); }
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length || items.length > MAX_ITEMS) return json(400, { error: `send 1-${MAX_ITEMS} items` });
  const db = deps.db || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

  try {
    const skipped = [];
    const good = items.filter((i) => { const why = problem(i); if (why) skipped.push({ slug: i && i.slug, reason: why }); return !why; });
    const stored = new Map();
    if (good.length) {
      const { data, error } = await db.from('custom_products').select('slug,author').in('slug', good.map((i) => i.slug));
      if (error) throw new Error(error.message);
      for (const r of data || []) stored.set(r.slug, r.author);
    }
    // One update per distinct (stored value, new value), still guarded by the
    // stored value in the WHERE, so a save made in between is never overwritten.
    const groups = new Map();
    for (const i of good) {
      if (!stored.has(i.slug)) { skipped.push({ slug: i.slug, reason: 'not found' }); continue; }
      const was = stored.get(i.slug);
      if (body.undo === true ? was !== i.author : !!knownAuthor(was)) { skipped.push({ slug: i.slug, reason: body.undo === true ? 'changed since' : 'already has an author' }); continue; }
      const to = body.undo === true ? '' : i.author;
      const key = JSON.stringify([was, to]);
      if (!groups.has(key)) groups.set(key, { was, to, slugs: [] });
      groups.get(key).slugs.push(i.slug);
    }
    const written = [];
    for (const g of groups.values()) {
      if (body.dry_run === true) { written.push(...g.slugs); continue; }
      let q = db.from('custom_products').update({ author: g.to }).in('slug', g.slugs);
      q = g.was === null ? q.is('author', null) : q.eq('author', g.was);
      const { data, error } = await q.select('slug');
      if (error) { skipped.push(...g.slugs.map((slug) => ({ slug, reason: error.message }))); continue; }
      written.push(...(data || []).map((r) => r.slug));
    }
    return json(200, { ok: true, dry_run: body.dry_run === true, undo: body.undo === true, written: written.length, slugs: written, skipped });
  } catch (e) {
    console.error('[admin-author-fill]', e.message);
    return json(500, { error: e.message });
  }
}

exports.handler = (event) => handle(event);
exports._test = { handle, problem };

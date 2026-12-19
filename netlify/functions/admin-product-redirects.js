'use strict';

/**
 * Admin: product addresses that lead to another page (utils/product-redirects).
 *
 *   GET                     every redirect
 *   GET  ?slug=             { slug, to, final, aliases } for one book
 *   POST { from, to, title, confirm_live, check_only }
 *        `to` empty removes it. When `from` is a book on sale the first answer is
 *        409 { needs_confirm, title }, unless confirm_live: its page stops opening.
 *        check_only saves nothing and answers { to }, so the editor can open it first.
 */
const { createClient } = require('@supabase/supabase-js');
const { requireAdmin } = require('./utils/admin-auth');
const { normSlug } = require('./utils/product-id');
const { getCatalogIndex } = require('./utils/pricing');
const forwarded = require('./utils/redirected-slugs');
const R = require('./utils/product-redirects');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const view = (slug, items) => {
  const map = Object.fromEntries(items.map((i) => [i.from, i]));
  return {
    slug,
    to: map[slug] ? map[slug].to : '',
    final: R.finalTarget(map, slug) || '',
    aliases: items.filter((i) => R.slugOfPath(i.to) === slug).map((i) => i.from),
  };
};

/** Is there a book at this address? { state: 'live' | 'deleted' | 'none', title } */
async function bookAt(db, slug) {
  const [custom, gone] = await Promise.all([
    db.from('custom_products').select('slug,title,is_active').ilike('slug', slug).limit(1),
    db.from('deleted_products').select('slug').ilike('slug', slug).limit(1),
  ]);
  if (custom.error) throw new Error(custom.error.message);
  if (gone.error) throw new Error(gone.error.message);
  const index = getCatalogIndex() || {};
  const row = (custom.data || [])[0] || (Object.hasOwn(index, slug) ? index[slug] : null);
  if ((gone.data || []).length) return { state: 'deleted', title: row ? row.title : '' };
  return row ? { state: 'live', title: row.title || slug } : { state: 'none', title: '' };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const refused = requireAdmin(event, CORS);
  if (refused) return refused;
  try {
    if (event.httpMethod === 'GET') {
      const items = await R.readList();
      const raw = (event.queryStringParameters || {}).slug;
      return json(200, raw ? view(normSlug(raw), items) : { items });
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }

    const from = R.cleanFrom(body.from);
    if (from.error) return json(400, { error: from.error });
    if (!String(body.to || '').trim()) {
      const items = await R.setRedirect(from.slug, '');
      console.log(`[admin-product-redirects] ${from.slug} → removed`);
      return json(200, view(from.slug, items));
    }
    const to = R.cleanTo(body.to);
    if (to.error) return json(400, { error: to.error });
    const toSlug = R.slugOfPath(to.to);
    if (toSlug === from.slug) return json(400, { error: 'That is the same page.' });

    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const [target, source] = await Promise.all([toSlug ? bookAt(db, toSlug) : null, bookAt(db, from.slug)]);
    if (target && forwarded.has(toSlug)) return json(400, { error: 'That address already leads to another page. Open it and paste the address you end up on.' });
    if (target && target.state !== 'live') {
      return json(400, { error: target.state === 'deleted' ? 'The book you are sending visitors to has been deleted.' : 'There is no book at that address. Check the link.' });
    }
    if (source.state === 'live' && body.confirm_live !== true) {
      return json(409, { needs_confirm: true, title: source.title, error: `"${source.title}" is on sale at that address.` });
    }
    if (body.check_only === true) return json(200, { to: to.to });
    const items = await R.setRedirect(from.slug, to.to, { title: body.title || source.title, live: source.state === 'live' });
    console.log(`[admin-product-redirects] ${from.slug} → ${to.to}`);
    return json(200, { ...view(from.slug, items), target_title: target ? target.title : '' });
  } catch (e) {
    if (!e.status) console.error('[admin-product-redirects]', e);
    return json(e.status || 500, { error: e.message });
  }
};

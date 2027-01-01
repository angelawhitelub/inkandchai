/**
 * Cloudflare Worker entrypoint for inkandchai.in.
 *
 * Serves the generated static site from the ASSETS binding and runs all 149
 * Netlify function handlers unmodified behind an adapter that converts a
 * Workers Request into the Netlify (event, context) shape and the returned
 * { statusCode, headers, body } back into a Response.
 *
 * Handlers are required statically via worker/routes.generated.js because the
 * Workers bundler cannot resolve a dynamic require path.
 */
// The route table and shims are CommonJS (the handlers they wrap are too);
// esbuild handles the interop. This file must be ESM so wrangler treats the
// Worker as module format — Service Worker format has no Node builtins.
import routeTable from './routes.generated.js';
import * as blobsNs from './shims/netlify-blobs.js';
import * as bindingsNs from './shims/runtime-bindings.js';

// Durable Object class, exported so the runtime can construct it. See the file
// for why the two lighter rate limiters did not hold.
export { RateLimiter } from './rate-limiter.js';
export { ClaimGuard } from './claim-guard.js';
export { SpendGuard } from './spend-guard.js';
export { DocStore } from './doc-store.js';
export { WaLog } from './wa-log.js';
export { VisitorLog } from './visitor-log.js';
export { RefundLog } from './refund-log.js';
export { XbBookingJob } from './xb-booking-job.js';
import { EDGE_HEADER, CLIENT_CC_HEADER, edgePolicy, effectiveTtl, edgeCacheKey, isStorable, staleProductKey, renderWithLastGood } from './cache-policy.mjs';
import catalogRender from '../netlify/functions/utils/catalog-content-render.js';
import authorPhotos from '../netlify/functions/utils/author-photos.js';
import soldOutUtil from '../netlify/functions/utils/sold-out.js';
import scarcityUtil from '../netlify/functions/utils/scarcity.js';
import releaseDate from '../netlify/functions/utils/release-date.js';
import bookThemes from '../netlify/functions/utils/book-themes.js';
import shipHolidays from '../netlify/functions/utils/ship-holidays.js';
import busyShip from '../netlify/functions/utils/busy-ship.js';
import customSitemap from '../netlify/functions/utils/custom-sitemap.js';
import newArrivals from '../netlify/functions/utils/new-arrivals.js';
import lifetimeSales from '../netlify/functions/utils/lifetime-sales.js';
import searchHidden from '../netlify/functions/utils/search-hidden.js';
import refundLog from '../netlify/functions/utils/refund-log.js';
import waBlocklist from '../netlify/functions/utils/wa-blocklist.js';
import storeScope from '../netlify/functions/utils/store-scope.js';
import waLog from '../netlify/functions/utils/wa-log.js';
import bestsellerRank from '../netlify/functions/utils/bestseller-rank.js';
import codRules from '../netlify/functions/utils/cod-rules.js';
import qtyLimits from '../netlify/functions/utils/qty-limits.js';
import noReturns from '../netlify/functions/utils/no-returns.js';
import countryBlocks from '../netlify/functions/utils/country-blocks.js';
import productRedirects from '../netlify/functions/utils/product-redirects.js';
import productIdUtil from '../netlify/functions/utils/product-id.js';
import weeklyPriceUtil from '../netlify/functions/utils/weekly-price.js';
import currencyUtil from '../netlify/functions/utils/currency.js';
import intlUtil from '../netlify/functions/utils/international.js';
import payOfferUtil from '../netlify/functions/utils/pay-offer.js';
import payOfferCard from '../public/js/pay-offer.js';
import visitorLog from '../netlify/functions/utils/visitor-log.js';
import readingLists from '../netlify/functions/utils/reading-lists.js';
import staffSessions from '../netlify/functions/utils/staff-sessions.js';
import staffPermissions from '../netlify/functions/utils/staff-permissions.js';
import { ENABLED_JOBS, scheduledJobNames, refuseAnonymousJobRun } from './scheduled-jobs.mjs';

const { routes, schedules: declaredSchedules } = routeTable;

// The Workers Free plan allows 5 cron triggers per ACCOUNT, so jobs have to
// share expressions. phonepe-payment-sweep is declared */10 in netlify.toml;
// folding it onto the */5 trigger that replay-lost-orders already uses keeps us
// at 5 triggers and runs the sweep more often, not less.
const CRON_OVERRIDES = {
  'phonepe-payment-sweep-scheduled': '*/5 * * * *',
};
const schedules = { ...declaredSchedules, ...CRON_OVERRIDES };
// Cron jobs answer HTTP only to the owner; see worker/scheduled-jobs.mjs.
const JOB_NAMES = scheduledJobNames(schedules, ENABLED_JOBS);
const blobs = blobsNs.default || blobsNs;
const bindings = bindingsNs.default || bindingsNs;

const FN_PREFIX = '/.netlify/functions/';

// Netlify ran *-background handlers asynchronously and returned 202 straight
// away. Reproduce that with waitUntil so the caller is not held open for a job
// that can take minutes.
const isBackground = (name) => name.endsWith('-background');

function methodAllowsBody(method) {
  return method !== 'GET' && method !== 'HEAD';
}

async function toNetlifyEvent(request, name) {
  const url = new URL(request.url);

  const headers = {};
  for (const [k, v] of request.headers) headers[k.toLowerCase()] = v;

  // Netlify collapses repeated params into queryStringParameters (last wins)
  // and exposes the full set via multiValueQueryStringParameters.
  const queryStringParameters = {};
  const multiValueQueryStringParameters = {};
  for (const [k, v] of url.searchParams) {
    queryStringParameters[k] = v;
    (multiValueQueryStringParameters[k] ||= []).push(v);
  }

  let body = null;
  let isBase64Encoded = false;
  if (methodAllowsBody(request.method)) {
    const buf = await request.arrayBuffer();
    if (buf.byteLength) {
      const bytes = new Uint8Array(buf);
      const type = (headers['content-type'] || '').toLowerCase();
      // Signature checks (PhonePe, Razorpay, Meta) hash the raw body, so text
      // payloads must survive byte-for-byte. Binary uploads go base64, matching
      // what Netlify did.
      const textual = /json|text|xml|x-www-form-urlencoded|javascript/.test(type);
      if (textual) {
        body = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      } else {
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        body = btoa(bin);
        isBase64Encoded = true;
      }
    }
  }

  return {
    rawUrl: request.url,
    rawQuery: url.search.replace(/^\?/, ''),
    path: url.pathname,
    httpMethod: request.method,
    headers,
    multiValueHeaders: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])),
    queryStringParameters,
    multiValueQueryStringParameters,
    body,
    isBase64Encoded,
    // Netlify exposes the caller IP here; several handlers rate-limit on it.
    clientContext: {},
    netlifyFunctionName: name,
  };
}

function toResponse(result) {
  // A handler may hand back a real Response when it is streaming bytes rather
  // than returning a JSON string — ebook-file.js serves multi-megabyte PDFs, and
  // the isBase64Encoded path below would inflate one by a third and then walk it
  // a character at a time to decode. Passing the Response straight through keeps
  // the body a stream.
  if (result instanceof Response) return result;

  if (!result || typeof result !== 'object') {
    return new Response('Handler returned no response', { status: 502 });
  }
  const status = result.statusCode || 200;
  const headers = new Headers();
  for (const [k, v] of Object.entries(result.headers || {})) {
    if (v !== undefined && v !== null) headers.set(k, String(v));
  }
  for (const [k, vals] of Object.entries(result.multiValueHeaders || {})) {
    for (const v of [].concat(vals)) headers.append(k, String(v));
  }

  let body = result.body ?? null;
  if (body !== null && result.isBase64Encoded) {
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, { status, headers });
  }
  if (status === 204 || status === 304) body = null;
  return new Response(body, { status, headers });
}


function noStore(response) {
  const r = new Response(response.body, response);
  r.headers.set('Cache-Control', 'no-store');
  r.headers.set('CDN-Cache-Control', 'no-store');
  return r;
}

// Re-issue a request with extra query parameters, so a handler that expects
// ?slug=/?page= still sees them when the value came from the path.
function withQuery(request, params) {
  const url = new URL(request.url);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new Request(url.toString(), request);
}


// --- self-call interception -------------------------------------------------
// Twelve handlers enqueue their long-running sibling by fetching the site's own
// URL (`${SITE_URL}/.netlify/functions/x-background`). On Netlify that request
// left the building and came back in. A Worker fetching its own hostname loops
// at the edge instead and times out -- the live symptom was
// "[awb-sync-scheduler] failed: worker enqueue returned 522".
//
// Dispatch those in-process instead. Nothing external serves /.netlify/
// functions/, so matching on the path alone is safe and covers every caller
// without touching the twelve handler files.
let currentEnv = null;
let currentCtx = null;
let currentHost = null;   // set per request; scheduled() has none, so env.URL stands in

// The same loop bites STATIC files, not just functions. deploy-drift-check.js
// asks the live site for its own /build-info.json to answer "what is actually
// being served right now" -- and got 522 every hour, so the deploy alarm has
// been reporting "skipped" instead of an answer. Serve those from the asset
// binding, which is the same bytes the edge would have returned, without
// leaving the Worker.
function isOwnHost(url) {
  if (currentHost && url.host === currentHost) return true;
  for (const candidate of [currentEnv?.URL, currentEnv?.SITE_URL]) {
    if (!candidate) continue;
    try { if (new URL(candidate).host === url.host) return true; } catch { /* not a URL */ }
  }
  return false;
}

const upstreamFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async function patchedFetch(input, init) {
  let url;
  try {
    url = new URL(typeof input === 'string' ? input : input.url);
  } catch {
    return upstreamFetch(input, init);
  }

  // Never message a blocked WhatsApp number (utils/wa-blocklist.js).
  if (url.host === 'graph.facebook.com') {
    const refused = await waBlocklist.refuse(input, init);
    if (refused) return refused;
    // Keep what WhatsApp answers, per message (utils/wa-log.js).
    const sent = waLog.describeSend(input, init);
    if (sent) {
      const res = await upstreamFetch(input, init);
      await waLog.recordSend(sent, res.clone());
      return res;
    }
  }

  // paperbound.in shares this database: never read or change its orders and
  // returns (utils/store-scope.js).
  if (typeof input === 'string' && url.pathname.startsWith('/rest/v1/')) {
    const act = refundLog.describe(input, init);
    const res = await upstreamFetch(storeScope.scope(input, (init && init.method) || 'GET'), init);
    if (act) await refundLog.record(act, res.clone());
    return res;
  }

  // A refund on its way to a payment company: keep who sent it and the answer
  // (utils/refund-log.js). The request itself is not touched.
  const refund = refundLog.describe(input, init);
  if (refund) {
    let res = null;
    try { res = await upstreamFetch(input, init); return res; }
    finally { await refundLog.record(refund, res && res.clone()); }
  }

  if (!currentEnv) return upstreamFetch(input, init);

  if (url.pathname.startsWith(FN_PREFIX)) {
    const name = url.pathname.slice(FN_PREFIX.length).replace(/\/+$/, '').split('/')[0];
    if (!routes[name]) return upstreamFetch(input, init);
    console.log(`[self-call] ${name} dispatched in-process`);
    return runHandler(name, new Request(url.toString(), init || input), currentEnv, currentCtx);
  }

  if (currentEnv.ASSETS && isOwnHost(url)) {
    // Reads only. The asset binding has nothing to do with a POST, and quietly
    // swallowing one would be worse than the 522 it replaces.
    const method = String((init && init.method) || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') {
      console.log(`[self-call] asset ${url.pathname} served from the ASSETS binding`);
      return currentEnv.ASSETS.fetch(new Request(url.toString(), init || input));
    }
  }

  return upstreamFetch(input, init);
};


// Netlify's Image CDN (/.netlify/images?url=…&w=…&fm=webp&q=…). product-page.js
// rewrites every /images/ and /spimg/ src through it, and cart.js, auth.js and
// /books/ do the same client-side -- so without this every custom-product image,
// cart thumbnail and og:image (WhatsApp/social previews) 404s on Cloudflare.
//
// Resolve the underlying asset internally and serve it. Resizing is dropped:
// Cloudflare image resizing is a separate paid product, and serving the real
// image is strictly better than serving nothing. The width is still accepted so
// existing URLs keep working and stay cache-distinct.
async function runImageCdn(request, env, ctx) {
  const src = new URL(request.url).searchParams.get('url');
  if (!src) return new Response('Missing url', { status: 400 });

  let path;
  try {
    path = new URL(src, 'https://inkandchai.in').pathname;
  } catch {
    return new Response('Bad url', { status: 400 });
  }

  // Only ever serve our own assets -- never proxy an arbitrary origin.
  if (!path.startsWith('/images/') && !path.startsWith('/spimg/')) {
    return new Response('Forbidden', { status: 403 });
  }

  const target = new Request(new URL(path, request.url).toString(), { headers: request.headers });
  const upstream = path.startsWith('/spimg/')
    ? await runHandler('img-proxy', target, env, ctx)
    : await env.ASSETS.fetch(target);

  const out = new Response(upstream.body, upstream);
  if (upstream.status === 200) {
    out.headers.set('Cache-Control', 'public, max-age=604800');
  }
  return out;
}

/**
 * Serve a function response from the zone cache, and put it there on a miss.
 *
 * The handlers declare their shared-cache policy in `Netlify-CDN-Cache-Control`
 * -- a header Cloudflare ignores -- so since the migration none of them were
 * cached and every request reached the function and the database. A Worker's
 * response is never edge-cached on its own, so this does it explicitly.
 *
 * Browser TTL and edge TTL are different numbers, so the copy in the cache
 * carries the edge one and remembers the browser one in a side header, which is
 * put back on the way out.
 */
function fromEdgeCache(hit, state) {
  const out = new Response(hit.body, hit);
  const client = out.headers.get(CLIENT_CC_HEADER);
  if (client) out.headers.set('Cache-Control', client);
  else out.headers.delete('Cache-Control');
  out.headers.delete(CLIENT_CC_HEADER);
  out.headers.set('X-Edge-Cache', state);
  return out;
}

function toEdgeCache(response, key, ctx, env) {
  const policy = edgePolicy(response.headers.get(EDGE_HEADER));

  const out = new Response(response.body, response);
  out.headers.delete(EDGE_HEADER);   // Netlify's name never reaches a client

  if (!key || !policy.cacheable || !isStorable(out)) {
    out.headers.set('X-Edge-Cache', 'BYPASS');
    return out;
  }

  // Clone BEFORE anything reads the body; the stream is only good once.
  const ttl = effectiveTtl(policy, key.url, env && env.EDGE_MAX_TTL);
  const stored = out.clone();
  stored.headers.set(CLIENT_CC_HEADER, out.headers.get('Cache-Control') || '');
  stored.headers.set('Cache-Control', `public, max-age=${ttl}`);
  ctx.waitUntil(caches.default.put(key, stored).catch((e) => {
    console.warn('[edge-cache] put failed:', e && e.message || e);
  }));

  out.headers.set('X-Edge-Cache', 'MISS');
  return out;
}

// A staff (limited admin) login that the owner disabled or re-passworded, or
// whose password the staff member changed, ends at once instead of when its
// signed token expires (up to 8 h). Only requests carrying a STAFF token pay
// the one KV read; owner tokens, the legacy key and the public never do.
// Sign-in and sign-out stay reachable so the page can recover.
//
// The same place reads the owner's tick boxes for that login
// (utils/staff-permissions) and hands them to the function as
// event.staffAccess. If they cannot be read, the function refuses the
// tickable actions rather than guess.
async function staffGate(name, request, env) {
  if (name === 'admin-login' || name === 'admin-logout') return {};
  const tokens = staffSessions.requestTokens((h) => request.headers.get(h));
  const emails = [...new Set(tokens.map((t) => staffSessions.staffEmail(staffSessions.tokenClaims(t))).filter(Boolean))];
  if (!emails.length) return {};
  const read = (key) => env.ORDER_FALLBACK.get(key, { type: 'json', cacheTtl: 60 }).catch((e) => {
    console.warn('[staff-gate] unreadable:', key, e && e.message);
    return undefined;
  });
  const [revoked, ticks] = await Promise.all([read(staffSessions.KV_KEY), read(staffPermissions.KV_KEY)]);
  if (!revoked || !staffSessions.revokedStaffToken(tokens, revoked)) return { access: staffPermissions.accessFor(emails, ticks) };
  return { refused: new Response(JSON.stringify({ error: 'This staff session has ended. Please sign in again.' }), {
    status: 401,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  }) };
}

async function runHandler(name, request, env, ctx, staffAccess) {
  const mod = routes[name];
  if (!mod || typeof mod.handler !== 'function') {
    return new Response(JSON.stringify({ error: 'not_found', function: name }), {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  // Look before doing any work: a hit costs one cache read and no database.
  const cacheKey = isBackground(name) ? null : edgeCacheKey(request);
  if (cacheKey) {
    const hit = await caches.default.match(cacheKey).catch(() => null);
    if (hit) return fromEdgeCache(hit, 'HIT');
  }

  const event = await toNetlifyEvent(request, name);
  if (staffAccess) event.staffAccess = staffAccess;
  const context = {
    functionName: name,
    awsRequestId: crypto.randomUUID(),
    // Netlify's context.clientContext.ip was read by the rate limiter.
    clientContext: { ip: request.headers.get('cf-connecting-ip') || '' },
    waitUntil: (p) => ctx.waitUntil(p),
  };

  if (isBackground(name)) {
    ctx.waitUntil(Promise.resolve().then(() => refundLog.run({ fn: name, event }, () => mod.handler(event, context))).catch((err) => {
      console.error(`[bg:${name}]`, err && err.stack || err);
    }));
    return new Response(null, { status: 202 });
  }

  try {
    return toEdgeCache(toResponse(await refundLog.run({ fn: name, event }, () => mod.handler(event, context))), cacheKey, ctx, env);
  } catch (err) {
    console.error(`[fn:${name}]`, err && err.stack || err);
    return new Response(JSON.stringify({ error: 'function_error', message: String(err && err.message || err) }), {
      status: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
}

// ── Deleted product pages ────────────────────────────────────────────────────
// A catalogue book is a baked file under public/product/<slug>/, so there is no
// row to delete and no way for a function to make the URL stop resolving. This
// is why /product/* is in run_worker_first: the admin records a takedown
// (netlify/functions/delete-product.js), that publishes the slug list to KV,
// and we answer 410 Gone here BEFORE ASSETS.fetch() would hand back the file.
//
// 410 rather than 404 because these are not coming back — Google drops a 410 in
// days and re-crawls a 404 for months. A title that is merely out of stock goes
// through Remove From Sale instead, which keeps the page and its ranking.
//
// KV is read at most once a minute per isolate, and Cloudflare's own cacheTtl
// floor is 60s, so a takedown reaches every colo in roughly a minute rather
// than instantly (measured: ~40s in production). The admin says so. A failed
// read means an empty set, i.e. the page keeps serving: a takedown that is
// briefly late is a much smaller problem than every product page 500ing
// because KV blipped.
const DELETED_TTL_MS = 60_000;
let _deletedSet = null;
let _deletedAt = 0;

async function deletedSlugs(env) {
  const now = Date.now();
  if (_deletedSet && now - _deletedAt < DELETED_TTL_MS) return _deletedSet;
  try {
    const ns = env.ORDER_FALLBACK;
    if (!ns) return _deletedSet || new Set();
    // Key shape comes from worker/shims/netlify-blobs.js: `${store}:${key}`.
    const doc = await ns.get('catalog:deleted-products', { type: 'json', cacheTtl: 60 });
    _deletedSet = new Set((doc && Array.isArray(doc.slugs) ? doc.slugs : [])
      .map((s) => String(s || '').toLowerCase()));
    _deletedAt = now;
    return _deletedSet;
  } catch (err) {
    console.warn('[deleted-products] KV read failed:', err && err.message);
    return _deletedSet || new Set();
  }
}

// Books hidden from browsing OR from search (utils/search-hidden; owner,
// 18 Nov 2026: hidden books are not shown anywhere). cart.js hides their cards
// on every listing. Never a 410: their product pages stay open, so this list
// must stay apart from deletedSlugs.
async function browseHiddenSlugs(env) {
  try {
    const ns = env.ORDER_FALLBACK;
    if (!ns) return [];
    const docs = await Promise.all(['catalog:browse-hidden', 'catalog:search-hidden']
      .map((key) => ns.get(key, { type: 'json', cacheTtl: 60 })));
    const slugs = docs.flatMap((doc) => (doc && Array.isArray(doc.items) ? doc.items : [])
      .map((i) => String((i && i.slug) || '').toLowerCase()).filter(Boolean));
    return [...new Set(slugs)];
  } catch (err) {
    console.warn('[browse-hidden] KV read failed:', err && err.message);
    return [];
  }
}

// ── Admin-written copy for catalogue books ───────────────────────────────────
// The baked page carries the feed's description. When the admin has rewritten
// it (netlify/functions/update-catalog-content.js), the saved copy is published
// to KV and applied here as the page is served -- title, meta, "About this
// book", author bio, JSON-LD -- so Google and customers both see it without a
// site rebuild. Read at most once a minute per isolate, like deleted slugs; a
// failed read serves the baked page unchanged.
const CONTENT_TTL_MS = 60_000;
let _contentMap = null;
let _contentAt = 0;

async function catalogContent(env) {
  const now = Date.now();
  if (_contentMap && now - _contentAt < CONTENT_TTL_MS) return _contentMap;
  try {
    const ns = env.ORDER_FALLBACK;
    if (!ns) return _contentMap || {};
    const doc = await ns.get('catalog:content-overrides', { type: 'json', cacheTtl: 60 });
    _contentMap = (doc && doc.items && typeof doc.items === 'object') ? doc.items : {};
    _contentAt = now;
    return _contentMap;
  } catch (err) {
    console.warn('[catalog-content] KV read failed:', err && err.message);
    return _contentMap || {};
  }
}

function rewriteCatalogPage(response, entry) {
  const rw = catalogRender.contentRewrite(entry);
  if (!rw) return response;
  let descDone = false;
  let ldBuf = '';
  let dtLabel = '';
  const det = rw.details;
  const rewriter = new HTMLRewriter()
    .on('head', { element(el) { el.append(catalogRender.RICH_CSS, { html: true }); } })
    .on('title', { element(el) { if (rw.title) el.setInnerContent(rw.title); } })
    .on('meta[name="description"]', { element(el) { if (rw.meta) el.setAttribute('content', rw.meta); } })
    .on('meta[property="og:description"]', { element(el) { if (rw.meta) el.setAttribute('content', rw.meta); } })
    .on('div.desc', {
      element(el) {
        if (descDone) return;
        descDone = true;
        if (rw.descHtml) {
          el.setAttribute('class', 'desc rich');
          el.setInnerContent(catalogRender.descInner(rw), { html: true });
        }
        if (rw.bioHtml) el.after(catalogRender.bioBlock(rw), { html: true });
      },
    })
    // Details table: HTMLRewriter streams, so remember the last <dt> label and
    // act on the <dd> that follows it. Values go in as text (auto-escaped).
    .on('div.details dl', { element(el) { if (det && det.lead) el.prepend(det.lead, { html: true }); } })
    .on('div.details dt', {
      element() { dtLabel = ''; },
      text(chunk) { dtLabel += chunk.text; },
    })
    .on('div.details dd', {
      element(el) {
        if (!det) return;
        const label = dtLabel.trim();
        if (label === 'Publisher' && det.publisher) el.setInnerContent(det.publisher);
        if (label === 'ISBN') {
          if (det.isbn) el.setInnerContent(det.isbn);
          if (det.tail) el.after(det.tail, { html: true });
        }
      },
    })
    .on('script[type="application/ld+json"]', {
      text(chunk) {
        ldBuf += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        const whole = ldBuf;
        ldBuf = '';
        chunk.replace(catalogRender.patchJsonLd(whole, rw) || whole, { html: true });
      },
    });
  // Drop the baked file's validators: an ETag here would let a browser
  // revalidate against the static file and keep yesterday's rewritten copy.
  const out = rewriter.transform(response);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('last-modified');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

// ── Pre-orders ──────────────────────────────────────────────────────────────
// A catalogue book whose admin "Published" date is a full date still ahead
// gets the pre-order script (utils/release-date.js, public/js/release-date.js):
// release notice, ship-by and delivery dates from the release day. The page
// re-checks the date itself, so an edge-cached copy reverts on release day.
function withRelease(response, entry) {
  const iso = releaseDate.upcomingRelease(entry && entry.published_on);
  if (!iso) return response;
  return new HTMLRewriter()
    .on('body', { element(el) { el.append(releaseDate.releaseScriptTags(iso), { html: true }); } })
    .transform(response);
}

// ── Shipping holidays ─────────────────────────────────────────────────────
// Added on every request while a holiday is ahead, so the admin's list reaches
// the ~2,700 baked pages and admin-added books alike within a minute. With none
// ahead the page is untouched. A failed read leaves the page as it was.
// High demand (utils/busy-ship): a book with more than 100 copies ordered in the
// last 24 hours gets window.__iacBusyShipDays, and the same script moves its
// Ships-by date one day later. Both lists are read here so the script loads once.
async function withShipHolidays(response, env, slug = '') {
  if (response.status !== 200 || !env.ORDER_FALLBACK) return response;
  let tags = '';
  try {
    const doc = await env.ORDER_FALLBACK.get(`${shipHolidays.STORE}:${shipHolidays.KEY}`, { type: 'json', cacheTtl: 60 });
    tags = shipHolidays.shipHolidayTags(doc && doc.items);
  } catch (err) {
    console.warn('[ship-holidays] KV read failed:', err && err.message);
  }
  if (slug) {
    try {
      const busy = busyShip.busyShipTag(await env.ORDER_FALLBACK.get(`${busyShip.STORE}:${busyShip.KEY}`, { type: 'json', cacheTtl: 60 }), slug);
      if (busy) tags = busy + (tags || shipHolidays.SCRIPT_TAG);
    } catch (err) {
      console.warn('[busy-ship] KV read failed:', err && err.message);
    }
  }
  if (!tags) return response;
  return new HTMLRewriter()
    .on('body', { element(el) { el.append(tags, { html: true }); } })
    .transform(response);
}

// ── Weekly price swing (utils/weekly-price) ─────────────────────────────────
// A book at ₹300+ sells for ₹10 or ₹20 less, re-picked every Monday 00:00 IST.
// Baked pages and product-page.js both render the stored price (and are cached
// that way); the cut is applied here on every request, so a cached copy can
// never carry last week's number. The till (utils/pricing.js) applies the same
// rule. Rewrites the visible price, the save badge, the Offer in JSON-LD and
// the inline currentItem the Add to cart / Buy now buttons read.
function withWeeklyPrice(response, slug) {
  if (response.status !== 200 || !weeklyPriceUtil.cutFor(slug)) return response;
  let ldBuf = '';
  let jsBuf = '';
  let sale = 0;
  let mrp = 0;
  let titleBuf = '';
  const titleMeta = { element(el) { const c = el.getAttribute('content'); if (c) el.setAttribute('content', weeklyPriceUtil.patchTitlePrice(c, slug)); } };
  const out = new HTMLRewriter()
    .on('title', {
      text(chunk) {
        titleBuf += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        const whole = titleBuf;
        titleBuf = '';
        // The chunk is source text (&amp; already escaped): put it back as such.
        chunk.replace(weeklyPriceUtil.patchTitlePrice(whole, slug), { html: true });
      },
    })
    .on('meta[property="og:title"]', titleMeta)
    .on('meta[name="twitter:title"]', titleMeta)
    .on('script[type="application/ld+json"]', {
      text(chunk) {
        ldBuf += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        const whole = ldBuf;
        ldBuf = '';
        chunk.replace(weeklyPriceUtil.patchJsonLdPrices(whole, slug), { html: true });
      },
    })
    .on('script:not([src]):not([type="application/ld+json"])', {
      text(chunk) {
        jsBuf += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        const whole = jsBuf;
        jsBuf = '';
        chunk.replace(whole.includes('currentItem') ? weeklyPriceUtil.patchCurrentItem(whole, slug) : whole, { html: true });
      },
    })
    .on('[data-product-price]', {
      element(el) {
        const base = Number(el.getAttribute('data-product-price'));
        const p = weeklyPriceUtil.weeklyPrice(slug, base);
        if (!(p !== base && p > 0)) { if (!sale && base > 0) sale = base; return; }
        if (!sale) sale = p;
        el.setAttribute('data-product-price', String(p));
        el.setInnerContent(weeklyPriceUtil.priceText(p));
      },
    })
    .on('[data-product-original-price]', {
      element(el) { if (!mrp) mrp = Number(el.getAttribute('data-product-original-price')) || 0; },
    })
    .on('[data-save-badge]', {
      element(el) {
        if (mrp > sale && sale > 0) el.setInnerContent(`${Math.round((mrp - sale) / mrp * 100)}% off`);
      },
    })
    .transform(response);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('last-modified');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

/** feed.xml / custom-feed.xml / custom-feed-bulk: the same weekly price. */
async function withWeeklyFeedPrice(response) {
  if (response.status !== 200) return response;
  let text;
  try { text = await response.text(); } catch { return response; }
  const { xml, changed } = weeklyPriceUtil.patchFeedXml(productRedirects.dropFromFeed(text, await redirectedSlugs()).xml);
  const headers = new Headers(response.headers);
  for (const h of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(h);
  headers.set('X-Weekly-Price-Items', String(changed));
  return new Response(xml, { status: 200, headers });
}

/** get-product-overrides: what the page paints over its baked price. */
async function withWeeklyOverridePrice(response) {
  if (response.status !== 200) return response;
  let doc;
  try { doc = await response.clone().json(); } catch { return response; }
  const headers = new Headers(response.headers);
  for (const h of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(h);
  return new Response(JSON.stringify(weeklyPriceUtil.patchOverridesJson(doc)), { status: 200, headers });
}

// ── Free-delivery copy on product pages ─────────────────────────────────────
// Free delivery depends on how the order is paid (utils/free-delivery):
// prepaid above ₹200, Cash on Delivery from ₹499. The ~2,700 baked pages are never
// regenerated locally, so the copy is set here for every product page.
const SHIP_NOTE_HTML = '<div class="ship-free-note" data-ship-note style="margin:0.7rem 0 0.3rem;padding:0.6rem 0.75rem;border:1px solid rgba(47,110,55,0.35);border-left-width:3px;background:rgba(109,191,109,0.10);font-size:0.8rem;line-height:1.5;color:var(--cream);">'
  + '🚚 <strong>Free delivery across India above ₹200 when you pay online</strong> (UPI, card or net banking).'
  + '<div style="font-size:0.72rem;opacity:0.8;">₹40 delivery on online orders up to ₹200 and on Cash on Delivery below ₹499.</div></div>';
// Under it on every product page (owner, 31 Dec 2026): foreign cards go through
// Razorpay. Not shown while Razorpay is switched off. Checkout says it too.
const INTL_CARD_HTML = '<div class="ic-intl-card" data-ship-note style="margin:10px 0 0;padding:.6rem .75rem;border:1px solid rgba(201,168,76,.45);border-left-width:3px;font-size:13px;line-height:1.5;color:inherit;">'
  + '💳 <strong>Paying with an international card?</strong> Please choose <strong>Razorpay</strong> at checkout.</div>';
const PROMO_HTML = '🚚 <strong>Free delivery on prepaid orders above ₹200</strong> · COD available';
// 872 admin-added books saved "Free shipping above ₹499" in their search summary.
const OLD_META_SHIPPING = /Free shipping (?:above|on orders above) ₹\s?\d+\+?/gi;
const NEW_META_SHIPPING = 'Free shipping on prepaid orders above ₹200';
const OLD_FAQ_SHIPPING = 'Free shipping applies on orders above ₹499.';
// Handling-time books show the Ships-by date only (owner, 14 Nov 2026). The
// baked pages' inline renderer still writes "Allow N extra days before
// dispatch" under it; that expression becomes '' and pdp.css hides the empty
// line. product-page.js and ship-holidays.js no longer write it at all.
const OLD_HANDLING_SUB = "'Allow ' + handling + ' extra ' + (handling === 1 ? 'day' : 'days') + ' before dispatch'";
// Product page structure and polish (public/css/pdp.css), after the site theme.
// Product folders whose name is not all lowercase (see the redirect in fetch()).
const UPPERCASE_PRODUCT_SLUGS = { '5-hindi-bestsellers-combo-set-of-5-books-mbo-5': '5-hindi-bestsellers-combo-set-of-5-books-MBO-5' };
const PDP_CSS_TAG = '<link rel="stylesheet" href="/css/pdp.css?v=20261207">';
// Product pages had a short header (logo, search, All Books, theme) while the
// homepage has Track Order / Contact / My Orders / Sign In / Cart (owner, 7 Dec
// 2026: "where did login and everything go"). My Orders and Sign In are
// homepage modals: /?orders=1 and /?account=1 open them (app-shell.js).
const PDP_NAV_LINKS = '<span class="pdp-nav-links"><a class="back" href="/track/">Track Order</a>'
  + '<a class="back" href="/contact/">Contact Us</a><a class="back" href="/?orders=1">My Orders</a>'
  + '<a class="back pdp-signin" href="/?account=1">Sign In</a></span>';
const PDP_CART_BTN = '<button class="pdp-cart-btn" id="pdpCartBtn" onclick="if(window.openCart)openCart()" aria-label="Open cart" title="Cart">🛒<span class="pdp-cart-badge" id="cartBadge" style="display:none">0</span></button>';
const NEW_FAQ_SHIPPING = 'Free shipping applies on prepaid orders above ₹200 and on cash-on-delivery orders of ₹499 or more.';
// Per-book page themes (utils/book-themes.js; owner, 4 Dec 2026: "Spiritual
// night" on the three Umera Ahmed Roman English pages). Other pages pass through.
function withBookTheme(response, slug) {
  const t = bookThemes.themeFor(slug);
  if (!t || !response || response.status !== 200) return response;
  return new HTMLRewriter()
    .on('html', { element(el) { el.setAttribute('data-book-theme', t.theme); el.setAttribute('data-book-accent', t.accent); } })
    .on('head', { element(el) { el.append(bookThemes.headHtml(t), { html: true }); } })
    .transform(response);
}

function withShippingCopy(response) {
  let noted = false;
  // Wide screens (pdp.css ≥1440px): everything from "About this book" to the end
  // of the info section goes in one wrapper, so it stacks in the middle column
  // beside the buy box instead of waiting below it. Elsewhere it is
  // display:contents and the page lays out as before.
  let infoOpen = false;
  let readOpen = false;
  let ldBuf = '';
  let jsBuf = '';
  let navSeen = false;
  let navLinks = false;
  let hasCart = false;
  const out = new HTMLRewriter()
    .on('head', { element(el) { el.append(PDP_CSS_TAG, { html: true }); } })
    .on('nav', {
      element(el) {
        if (navSeen) return;
        navSeen = true;
        // Baked pages carry a cart button; function-rendered ones do not.
        el.onEndTag((end) => { if (!hasCart) end.before(PDP_CART_BTN, { html: true }); });
      },
    })
    .on('nav #pdpCartBtn', { element() { hasCart = true; } })
    .on('nav a.back', { element(el) { if (navLinks) return; navLinks = true; el.after(PDP_NAV_LINKS, { html: true }); } })
    .on('script:not([src]):not([type="application/ld+json"])', {
      text(chunk) {
        jsBuf += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        const whole = jsBuf;
        jsBuf = '';
        chunk.replace(whole.includes(OLD_HANDLING_SUB) ? whole.split(OLD_HANDLING_SUB).join("''") : whole, { html: true });
      },
    })
    .on('div.promo', { element(el) { el.setInnerContent(PROMO_HTML, { html: true }); } })
    .on('meta[name="description"], meta[property="og:description"], meta[name="twitter:description"]', {
      element(el) {
        const was = el.getAttribute('content') || '';
        const now = was.replace(OLD_META_SHIPPING, NEW_META_SHIPPING);
        if (now !== was) el.setAttribute('content', now);
      },
    })
    .on('div.trust', { element(el) { if (!noted) { el.after(SHIP_NOTE_HTML + (intlUtil.razorpayOn() ? INTL_CARD_HTML : ''), { html: true }); noted = true; } } })
    .on('main.wrap > section:not(.cover)', {
      element(el) {
        if (infoOpen || readOpen) return;
        infoOpen = true;
        el.onEndTag((end) => {
          if (readOpen) { end.before('</div>', { html: true }); readOpen = false; }
          infoOpen = false;
        });
      },
    })
    .on('main.wrap > section:not(.cover) > div.desc', {
      element(el) { if (infoOpen && !readOpen) { readOpen = true; el.before('<div class="pdp-read">', { html: true }); } },
    })
    .on('script[type="application/ld+json"]', {
      text(chunk) {
        ldBuf += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        const whole = ldBuf;
        ldBuf = '';
        chunk.replace(whole.split(OLD_FAQ_SHIPPING).join(NEW_FAQ_SHIPPING), { html: true });
      },
    })
    .transform(response);
  // The baked file's ETag would let a browser revalidate to a copy with the old wording.
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('last-modified');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

// ── Sold-out books ──────────────────────────────────────────────────────────
// The admin's manual stock (product_overrides.stock_qty <= 0) turns a page's
// Buy buttons into "Coming Soon" -- but only in the browser, after the page's
// own fetch returns. Google read the baked page and feed.xml, both of which
// say InStock, so Shopping kept advertising sold-out books and a quick tap on
// Buy Now beat the fetch (6 Oct 2026). Here the page arrives already flagged
// and its structured data says OutOfStock, and feed.xml says "out of stock".
// The list is read at most once a minute per isolate; a failed read leaves
// pages as baked (checkout still refuses the book: utils/pricing.js).
const SOLD_TTL_MS = 60_000;
let _soldSet = null;
let _soldAt = 0;
// The "Only 4 left" list comes in the same document (utils/scarcity.js);
// null until read, and kept at its last good value when a read misses it.
let _scarceSet = null;

async function soldOutSet(env, ctx, origin) {
  const now = Date.now();
  if (_soldSet && now - _soldAt < SOLD_TTL_MS) return _soldSet;
  try {
    const res = await runHandler('sold-out-slugs', new Request(`${origin}${FN_PREFIX}sold-out-slugs`), env, ctx);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = await res.json();
    _soldSet = new Set((Array.isArray(doc.slugs) ? doc.slugs : []).map((x) => String(x || '').toLowerCase()));
    if (Array.isArray(doc.scarce)) _scarceSet = new Set(doc.scarce.map((x) => String(x || '').toLowerCase()));
    _soldAt = now;
  } catch (err) {
    console.warn('[sold-out] read failed:', err && err.message);
    // Keep the last good list; with none, retry in ~10s rather than on every request.
    if (!_soldSet) { _soldSet = new Set(); _soldAt = now - SOLD_TTL_MS + 10_000; }
  }
  return _soldSet;
}

// Books whose Cash on Delivery the admin switched off, with the customer-facing
// reason (utils/cod-rules, via cod-off-slugs). Same shape as soldOutSet.
const COD_TTL_MS = 60_000;
let _codOff = null;
let _codOffAt = 0;
async function codOffRules(env, ctx, origin) {
  const now = Date.now();
  if (_codOff && now - _codOffAt < COD_TTL_MS) return _codOff;
  try {
    const res = await runHandler('cod-off-slugs', new Request(`${origin}${FN_PREFIX}cod-off-slugs`), env, ctx);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = await res.json();
    _codOff = new Map(Object.entries((doc && doc.rules) || {}).map(([k, v]) => [String(k).toLowerCase(), String(v || '')]));
    _codOffAt = now;
  } catch (err) {
    console.warn('[cod-off] read failed:', err && err.message);
    if (!_codOff) { _codOff = new Map(); _codOffAt = now - COD_TTL_MS + 10_000; }
  }
  return _codOff;
}

// The product page of a COD-off book: the "Cash on delivery" badge becomes
// "Partial COD" and the reason goes under the badges. Any notice the page
// already had (the no-cod tag, product-page.js) is replaced, never doubled.
async function withCodRule(response, slug, env, ctx, origin) {
  if (response.status !== 200 || !/text\/html/i.test(response.headers.get('content-type') || '')) return response;
  const note = (await codOffRules(env, ctx, origin)).get(String(slug || '').toLowerCase());
  if (!note) return response;
  let placed = false;
  const out = new HTMLRewriter()
    .on('[data-cod-off]', { element(el) { el.remove(); } })
    .on('div.trust', { element(el) { if (!placed) { el.after(codRules.codOffNoticeHtml(note), { html: true }); placed = true; } } })
    .on('div.trust .tt b', { text(t) { if (/Cash on delivery/i.test(t.text)) t.replace(t.text.replace(/Cash on delivery/i, 'Partial COD')); } })
    .on('div.trust .tt i', { text(t) { if (/Pay when it arrives/i.test(t.text)) t.replace(t.text.replace(/Pay when it arrives/i, 'Pay 10% now, rest on delivery')); } })
    .transform(response);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('content-length');
  headers.set('X-Cod-Off', '1');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

// Books the admin set to ship free (utils/free-delivery, via free-delivery-slugs).
// Same shape as codOffRules.
let _freeDelivery = null;
let _freeDeliveryAt = 0;
async function freeDeliverySet(env, ctx, origin) {
  const now = Date.now();
  if (_freeDelivery && now - _freeDeliveryAt < COD_TTL_MS) return _freeDelivery;
  try {
    const res = await runHandler('free-delivery-slugs', new Request(`${origin}${FN_PREFIX}free-delivery-slugs`), env, ctx);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = await res.json();
    _freeDelivery = new Set(((doc && doc.slugs) || []).map((s) => String(s).toLowerCase()));
    _freeDeliveryAt = now;
  } catch (err) {
    console.warn('[free-delivery] read failed:', err && err.message);
    if (!_freeDelivery) { _freeDelivery = new Set(); _freeDeliveryAt = now - COD_TTL_MS + 10_000; }
  }
  return _freeDelivery;
}

// The Paytm cashback card under the price (owner, 2 Jan 2027), with what the book
// comes to after it. Drawn here so the page does not jump; public/js/pay-offer.js
// runs it. Call it after whatever changes the price.
async function withPayOffer(response, slug, env, ctx, origin) {
  if (response.status !== 200 || !env.ORDER_FALLBACK) return response;
  let offer = null;
  try {
    offer = payOfferUtil.live(await env.ORDER_FALLBACK.get(`${payOfferUtil.STORE}:${payOfferUtil.KEY}`, { type: 'json', cacheTtl: 60 }));
  } catch (err) {
    console.warn('[pay-offer] KV read failed:', err && err.message);
  }
  const key = String(slug || '').toLowerCase();
  if (!offer || (await soldOutSet(env, ctx, origin)).has(key)) return response;
  const free = (await freeDeliverySet(env, ctx, origin)).has(key);
  let price = 0;
  let placed = false;
  return new HTMLRewriter()
    .on('.price-row [data-product-price], .product-price-row [data-product-price]', { element(el) { if (!price) price = Number(el.getAttribute('data-product-price')) || 0; } })
    .on('.price-row, .product-price-row', {
      element(el) {
        if (placed) return;
        placed = true;
        el.onEndTag((end) => { end.after(payOfferCard.pageCard(offer, price, free), { html: true }); });
      },
    })
    .transform(response);
}

// The product page of a free-delivery book: the delivery badge says so.
async function withFreeDelivery(response, slug, env, ctx, origin) {
  if (response.status !== 200 || !/text\/html/i.test(response.headers.get('content-type') || '')) return response;
  if (!(await freeDeliverySet(env, ctx, origin)).has(String(slug || '').toLowerCase())) return response;
  const out = new HTMLRewriter()
    .on('div.trust .tt b', { text(t) { if (/Delivery in 2-5 days/i.test(t.text)) t.replace('🚚 FREE delivery'); } })
    .on('div.trust .tt i', { text(t) { if (/Shipped across India/i.test(t.text)) t.replace('On your whole order · 2-5 days'); } })
    .transform(response);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('content-length');
  headers.set('X-Free-Delivery', '1');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

// The quantity selector (public/js/pdp-qty.js), on every product page: baked
// and admin-created alike, without rebuilding the baked ones.
const PDP_QTY_SRC = '/js/pdp-qty.js?v=3';
// Every product page: a short copyright notice under Details with a link to
// the /copyright/ report form, pre-filled with this page (canonical comes
// before Details in the document, so its slug is known by then).
function copyrightNoteHtml(slug) {
  const q = /^[a-z0-9][a-z0-9-]*$/i.test(slug || '') ? `?product=${encodeURIComponent(slug)}` : '';
  return `<p class="ic-copyright" style="margin:1.4rem 0 0;padding:.75rem .9rem;border:1px solid rgba(201,168,76,.25);border-radius:8px;font-size:.78rem;line-height:1.6;opacity:.9;">`
    + `© We respect the copyrights of authors, publishers and artists. If you believe anything on this page infringes your copyright, `
    + `<a href="/copyright/${q}" rel="nofollow" style="color:inherit;text-decoration:underline;">report a copyright issue</a>. `
    + `We review every report and reply within 72 hours, and we act on valid reports, which can include removing this page.</p>`;
}

// Also on every product page: the Ink & Chai product ID as the last Details
// row (utils/product-id, like an ASIN), and the admin's "most copies per
// order" (utils/qty-limits) as window.__maxQty for pdp-qty.js plus a visible
// "Limit N per order" line above the buttons. Checkout enforces the limit.
async function withQtySelector(response) {
  if (response.status !== 200 || !/text\/html/i.test(response.headers.get('content-type') || '')) return response;
  let limits = {};
  try { limits = await qtyLimits.limitMap(); } catch { limits = {}; }
  // Stock clearance books (utils/no-returns): the notice under the trust badges.
  let noRet = {};
  try { noRet = await noReturns.noReturnMap(); } catch { noRet = {}; }
  let noRetDone = false;
  let slug = '';
  let noted = false;
  let idDone = false;
  let limitDone = false;
  let authorDone = false;
  let pageAuthor = '';
  let pageTitle = '';
  let nameRead = false;
  const maxFor = () => { const n = Number(limits[String(slug || '').toLowerCase()]); return n >= 1 ? Math.floor(n) : 0; };
  const out = new HTMLRewriter()
    .on('link[rel="canonical"]', { element(el) { const m = String(el.getAttribute('href') || '').match(/\/product\/([^/?#]+)/); if (m) slug = m[1]; } })
    .on('div.details dl', { element(el) {
      if (idDone || !slug) return;
      idDone = true;
      const pid = productIdUtil.productId(slug);
      if (pid) el.append(`<dt>Ink &amp; Chai ID</dt><dd class="ic-pid" style="font-family:Menlo,Consolas,monospace;letter-spacing:.06em;">${pid}</dd>`, { html: true });
    } })
    .on('div.actions', { element(el) {
      const n = maxFor();
      if (limitDone || !n) return;
      limitDone = true;
      el.before(`<p class="ic-qty-limit" style="margin:.4rem 0 .2rem;font-size:.82rem;font-weight:600;opacity:.85;">Limit ${n} ${n === 1 ? 'copy' : 'copies'} per order</p>`, { html: true });
    } })
    .on('div.trust', { element(el) {
      if (noRetDone || !slug || !noRet[String(slug).toLowerCase()]) return;
      noRetDone = true;
      el.after(noReturns.noticeHtml(noRet[String(slug).toLowerCase()]), { html: true });
    } })
    // Author photo (utils/author-photos), by book or by the name on the page: in the page's
    // own author text, or a small block of its own above Details.
    .on('h1', { text(t) { if (!nameRead) pageTitle += t.text; } })
    .on('div.author', {
      element(el) { el.onEndTag(() => { nameRead = true; }); },
      text(t) { if (!nameRead) pageAuthor += t.text; },
    })
    .on('div.authorbio > div.label', { element(el) {
      const h = authorDone ? '' : authorPhotos.photoHtml(slug, pageAuthor, pageTitle);
      if (h) el.after(h, { html: true });
    } })
    .on('div.authorbio', { element(el) {
      if (authorDone) return;
      const h = authorPhotos.creditHtml(slug, pageAuthor, pageTitle);
      if (h) el.append(h, { html: true });
      el.onEndTag(() => { authorDone = true; });
    } })
    .on('div.details', { element(el) {
      if (authorDone) return;
      authorDone = true;
      const h = authorPhotos.blockHtml(slug, pageAuthor, pageTitle);
      if (h) el.before(h, { html: true });
    } })
    .on('div.details', { element(el) { if (!noted) { noted = true; el.after(copyrightNoteHtml(slug), { html: true }); } } })
    .on('body', { element(el) {
      const n = maxFor();
      el.append(`${n ? `<script>window.__maxQty=${n};</script>` : ''}<script src="${PDP_QTY_SRC}" defer></script>`, { html: true });
    } })
    .transform(response);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('content-length');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

// The admin's "Scarcity badge" tick, on every product page: the badge takes
// the place of the "In Stock" line, as the baked badge does, and an untick
// puts "In Stock" back. Never on a sold-out book. With no list yet read the
// page stays as baked.
async function withScarcity(response, slug, env, ctx, origin) {
  if (response.status !== 200 || !/text\/html/i.test(response.headers.get('content-type') || '')) return response;
  const key = String(slug || '').toLowerCase();
  const sold = await soldOutSet(env, ctx, origin);
  if (!_scarceSet) return response;
  const want = _scarceSet.has(key) && !sold.has(key);
  const out = new HTMLRewriter()
    .on('span.stock', { element(el) { if (want) el.replace(scarcityUtil.BADGE_HTML, { html: true }); } })
    .on('div.prod-scarcity', { element(el) { if (!want) el.replace(`<span class="stock">${sold.has(key) ? UNAVAILABLE : 'In Stock'}</span>`, { html: true }); } })
    .transform(response);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('content-length');
  if (want) headers.set('X-Scarcity', '1');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

// Owner rule (12 Nov 2026): a sold-out page says "Currently Unavailable" and
// shows no price, no ship-by or delivery box, no offer notes and no buy
// buttons. Hidden with CSS rather than removed, so the page's own scripts
// still find the elements they expect; the buttons stay in the DOM, hidden.
// Its inline scripts still say "Coming Soon" when their own stock fetch
// returns, so that wording is rewritten in them too. The JSON-LD keeps its
// price (Google needs it) and says OutOfStock.
const UNAVAILABLE = 'Currently Unavailable';
const SOLD_OUT_CSS = '<style id="ic-unavailable">'
  + '.price-row,.product-price-row,#shipBy,#staticShipBy,.ship-by-box,[data-delivery-eta],[data-ship-note],.ship-free-note,'
  + '.ic-qty-limit,[data-cod-off],[data-no-returns],.trust,span.stock,'
  + '.actions>:not(.ic-unavail){display:none!important}'
  + '.actions{grid-template-columns:1fr!important}'
  + '</style>';
const UNAVAILABLE_BOX = '<div class="ic-unavail" style="padding:1rem 1.2rem;border:1px solid rgba(224,96,96,.45);'
  + 'background:rgba(224,96,96,.08);border-radius:999px;text-align:center;font-size:.72rem;letter-spacing:.22em;'
  + `text-transform:uppercase;font-weight:700;color:#e06060;">${UNAVAILABLE}</div>`;

function markSoldOutPage(response) {
  let ldBuf = '';
  let jsBuf = '';
  let boxed = false;
  const out = new HTMLRewriter()
    // Before any of the page's scripts: the buy handlers check this flag, so a
    // tap before the override fetch returns is refused too.
    .on('head', { element(el) { el.prepend('<script>window.__soldOut=true;</script>', { html: true }); el.append(SOLD_OUT_CSS, { html: true }); } })
    .on('span.stock', { element(el) { el.setInnerContent(UNAVAILABLE); } })
    .on('div.actions', { element(el) { if (!boxed) { boxed = true; el.append(UNAVAILABLE_BOX, { html: true }); } } })
    .on('script:not([type="application/ld+json"])', {
      text(chunk) {
        jsBuf += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        const whole = jsBuf;
        jsBuf = '';
        chunk.replace(whole
          .replace(/Coming Soon — out of stock|Out of stock — Coming Soon|Coming Soon/g, UNAVAILABLE)
          // Baked pages swap their own box into .actions after the stock
          // fetch; keep ours instead (generate_site.py sold-out override).
          .replace(/if \(actions\) actions\.innerHTML = /g, 'if (actions && !actions.querySelector(".ic-unavail")) actions.innerHTML = '), { html: true });
      },
    })
    .on('script[type="application/ld+json"]', {
      text(chunk) {
        ldBuf += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        const whole = ldBuf;
        ldBuf = '';
        chunk.replace(soldOutUtil.markJsonLdSoldOut(whole), { html: true });
      },
    })
    .transform(response);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('last-modified');
  headers.set('X-Sold-Out', '1');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

async function soldOutFeed(request, env, ctx, origin) {
  const asset = await env.ASSETS.fetch(request);
  if (request.method !== 'GET' || asset.status !== 200) return asset;
  const sold = await soldOutSet(env, ctx, origin);
  let xml = await asset.text();
  let changed = 0;
  if (sold.size) ({ xml, changed } = soldOutUtil.markFeedSoldOut(xml, sold));
  const weekly = weeklyPriceUtil.patchFeedXml(productRedirects.dropFromFeed(xml, await redirectedSlugs()).xml);
  const headers = new Headers(asset.headers);
  for (const h of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(h);
  headers.set('X-Sold-Out-Items', String(changed));
  headers.set('X-Weekly-Price-Items', String(weekly.changed));
  return new Response(weekly.xml, { status: 200, headers });
}

// sitemap.xml is baked from the catalogue; the books created in the admin
// (custom_products) are appended here, so Google finds them without a site
// build. utils/custom-sitemap. A failed read serves the baked file unchanged.
const SITEMAP_TTL_MS = 10 * 60_000;
let _customUrls = null;
let _customUrlsAt = 0;

async function sitemapWithCustom(request, env, ctx, origin) {
  const asset = await env.ASSETS.fetch(request);
  if (request.method !== 'GET' || asset.status !== 200) return asset;
  const now = Date.now();
  if (!_customUrls || now - _customUrlsAt > SITEMAP_TTL_MS) {
    try {
      const res = await runHandler('custom-products-sitemap', new Request(`${origin}${FN_PREFIX}custom-products-sitemap`), env, ctx);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const doc = await res.json();
      _customUrls = Array.isArray(doc.urls) ? doc.urls : [];
      _customUrlsAt = now;
    } catch (err) {
      console.warn('[sitemap] custom products read failed:', err && err.message);
    }
  }
  // The reading lists are added even when the custom-book read fails.
  const merged = customSitemap.mergeSitemap(await asset.text(), _customUrls || [], { deleted: await deletedSlugs(env) });
  const own = productRedirects.dropFromSitemap(merged.xml, await redirectedSlugs()).xml;
  const { xml } = readingLists.addToSitemap(own, await readingListsAll(env));
  const { added } = merged;
  const headers = new Headers(asset.headers);
  for (const h of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(h);
  headers.set('Content-Type', 'application/xml; charset=utf-8');
  headers.set('X-Custom-Products', String(added));
  return new Response(xml, { status: 200, headers });
}

// /bestsellers/ is baked as a hand-picked collection. With ranks published
// (utils/bestseller-rank, hourly) it lists the live Top 100 instead -- or a
// shelf's top 50 with ?shelf= -- in rank order. Without them, or on any
// failure, the baked page is served unchanged.
async function bestsellersPage(request, env, url) {
  const asset = await env.ASSETS.fetch(new Request(`${url.origin}/bestsellers/`, request));
  if (request.method !== 'GET' || asset.status !== 200
      || !/text\/html/i.test(asset.headers.get('content-type') || '')) return asset;
  let parts;
  try {
    const doc = await lifetimeSales.readLifetimeSales();
    if (!doc || !doc.bsr) return asset;
    // Books whose sold count the owner hid stay listed, without their #N.
    // Books hidden from search or browsing are not listed at all.
    parts = bestsellerRank.pageParts(doc.bsr, url.searchParams.get('shelf') || '', {
      noRank: await searchHidden.sold.hiddenSlugSet(),
      hidden: await searchHidden.notListedSlugSet(),
    });
  } catch (err) {
    console.warn('[bestsellers] ranks unavailable:', err && err.message);
    return asset;
  }
  if (!parts.count) return asset;
  const once = (fn) => { let done = false; return { element(el) { if (!done) { done = true; fn(el); } } }; };
  const out = new HTMLRewriter()
    .on('title', once((el) => el.setInnerContent(`${parts.heading} | Ink & Chai`)))
    .on('main .eyebrow', once((el) => el.setInnerContent('Updated every hour')))
    .on('main h1', once((el) => el.setInnerContent(parts.heading)))
    .on('main > p', once((el) => el.setInnerContent(parts.intro, { html: true })))
    .on('section.grid', once((el) => { el.before(parts.chips, { html: true }); el.setInnerContent(parts.cards, { html: true }); }))
    .transform(asset);
  const headers = new Headers(out.headers);
  for (const h of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(h);
  headers.set('Cache-Control', 'public, max-age=300');
  headers.set('X-Bestsellers', `${parts.shelf || 'all'}:${parts.count}`);
  return new Response(out.body, { status: 200, headers });
}

// Reading lists (/best-books/ and /best-books/<slug>/; utils/reading-lists):
// SEO pages rendered into the baked /books-under-299/ shell with live till
// prices. Books that are sold out, taken down or over the list's budget drop
// out. A failed price read is a 503, never an empty list Google could index.
// Generated lists (utils/reading-list-agent) live in KV catalog:reading-lists.
const RL_TTL_MS = 5 * 60_000;
let _rlDoc = null;
let _rlAt = 0;
async function readingListDoc(env) {
  if (_rlDoc && Date.now() - _rlAt < RL_TTL_MS) return _rlDoc;
  try {
    _rlDoc = (await env.ORDER_FALLBACK.get('catalog:reading-lists', 'json')) || {};
    _rlAt = Date.now();
  } catch (err) {
    console.warn('[reading-list] KV read failed:', err && err.message);
    if (!_rlDoc) return {};
  }
  return _rlDoc;
}
async function readingListsAll(env) { return readingLists.allLists(await readingListDoc(env)); }

async function readingListPage(request, env, ctx, url, slug) {
  const doc = await readingListDoc(env);
  const lists = readingLists.allLists(doc);
  let list = slug ? readingLists.listFor(slug, lists) : null;
  // A draft is visible only with its preview token (admin link), never indexed.
  let preview = false;
  const token = url.searchParams.get('preview');
  if (slug && !list && token) {
    list = readingLists.storedLists(doc, { status: 'draft' }).find((l) => l.slug === slug && l.preview_token && l.preview_token === token) || null;
    preview = !!list;
  }
  if (slug && !list) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405 });
  const unavailable = () => new Response('Reading list temporarily unavailable, please try again in a minute.', {
    status: 503, headers: { 'Retry-After': '120', 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
  const shell = await env.ASSETS.fetch(new Request(`${url.origin}/books-under-299/`, { headers: request.headers }));
  if (shell.status !== 200 || !/text\/html/i.test(shell.headers.get('content-type') || '')) return unavailable();
  let books;
  try {
    const slugs = list ? readingLists.allPickSlugs([list]) : readingLists.allPickSlugs(lists, { perList: 4 });
    const res = await runHandler('reading-list', new Request(`${url.origin}${FN_PREFIX}reading-list?slugs=${encodeURIComponent(slugs.slice(0, 200).join(','))}`), env, ctx);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    books = (await res.json()).books || {};
  } catch (err) {
    console.warn('[reading-list] books unavailable:', err && err.message);
    return unavailable();
  }
  const gone = new Set([...await deletedSlugs(env), ...await redirectedSlugs()]);
  for (const s of Object.keys(books)) if (gone.has(s)) delete books[s];
  const parts = list ? readingLists.renderList(list, books, lists) : readingLists.renderIndex(books, lists);
  if (list && parts.count < 3) return unavailable();
  const once = (fn) => { let done = false; return { element(el) { if (!done) { done = true; fn(el); } } }; };
  const out = new HTMLRewriter()
    .on('title', once((el) => el.setInnerContent(parts.title)))
    .on('meta[name="description"]', { element(el) { el.setAttribute('content', parts.description); } })
    .on('link[rel="canonical"]', { element(el) { el.setAttribute('href', parts.canonical); } })
    .on('meta[property="og:title"]', { element(el) { el.setAttribute('content', parts.ogTitle); } })
    .on('meta[property="og:description"]', { element(el) { el.setAttribute('content', parts.description); } })
    .on('meta[property="og:url"]', { element(el) { el.setAttribute('content', parts.canonical); } })
    .on('meta[property="og:image"]', { element(el) { if (parts.image) el.setAttribute('content', parts.image); else el.remove(); } })
    .on('meta[name="twitter:title"]', { element(el) { el.setAttribute('content', parts.ogTitle); } })
    .on('meta[name="twitter:description"]', { element(el) { el.setAttribute('content', parts.description); } })
    .on('script[type="application/ld+json"]', once((el) => el.setInnerContent(parts.jsonLd, { html: true })))
    .on('main', once((el) => el.setInnerContent(parts.main, { html: true })))
    .on('meta[name="robots"]', { element(el) { if (preview) el.setAttribute('content', 'noindex,nofollow'); } })
    .transform(shell);
  const headers = new Headers(out.headers);
  for (const h of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(h);
  headers.set('Cache-Control', preview ? 'private, no-store' : 'public, max-age=600');
  if (preview) headers.set('X-Robots-Tag', 'noindex, nofollow');
  headers.set('X-Reading-List', `${list ? list.slug : 'index'}:${parts.count}`);
  return new Response(request.method === 'HEAD' ? null : out.body, { status: 200, headers });
}

// "Featured in" a reading list, under About this book on the product page.
async function withReadingLists(response, slug, env) {
  const line = readingLists.featuredInHtml(slug, await readingListsAll(env));
  if (!line || !response || response.status !== 200) return response;
  let done = false;
  return new HTMLRewriter().on('.desc', { element(el) { if (!done) { done = true; el.after(line, { html: true }); } } }).transform(response);
}

// /new-arrivals/ and /new-arrivals-2026/ are baked from the catalogue, so books
// created in the admin never showed there. The newest ones go first in the
// grid (utils/new-arrivals). A failed read serves the baked page unchanged.
const ARRIVALS_TTL_MS = 5 * 60_000;
let _arrivals = null;
let _arrivalsAt = 0;

async function newArrivalsPage(request, env, ctx, origin) {
  const asset = await env.ASSETS.fetch(request);
  if (request.method !== 'GET' || asset.status !== 200
      || !/text\/html/i.test(asset.headers.get('content-type') || '')) return asset;
  const now = Date.now();
  if (!_arrivals || now - _arrivalsAt > ARRIVALS_TTL_MS) {
    try {
      const res = await runHandler('new-arrivals-custom', new Request(`${origin}${FN_PREFIX}new-arrivals-custom`), env, ctx);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const doc = await res.json();
      _arrivals = Array.isArray(doc.books) ? doc.books : [];
      _arrivalsAt = now;
    } catch (err) {
      console.warn('[new-arrivals] read failed:', err && err.message);
      if (!_arrivals) return asset;
    }
  }
  const { html, added } = newArrivals.injectNewArrivals(await asset.text(), _arrivals, { deleted: new Set([...await deletedSlugs(env), ...await redirectedSlugs()]) });
  const headers = new Headers(asset.headers);
  for (const h of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(h);
  headers.set('X-New-Arrivals-Added', String(added));
  return new Response(html, { status: 200, headers });
}

// "🔥 2K+ bought in past month" under the stock line of a product page
// (yesterday's units × 30, utils/lifetime-sales boughtLine; from 50), and the Best
// Sellers Rank (utils/bestseller-rank): a row in the Details table for any
// book that has sold, and a "#1 Best Seller" badge for a shelf's top book.
// Both come from the same hourly KV document. A failed read leaves the page
// as it was.
async function withSoldCount(response, slug) {
  if (response.status !== 200 || !/text\/html/i.test(response.headers.get('content-type') || '')) return response;
  const doc = await lifetimeSales.readLifetimeSales();
  // The owner can hide a book's sold count (admin Visibility & sales): then
  // no bought line, no #1 badge and no Best Sellers Rank row either.
  const countHidden = (await searchHidden.sold.hiddenSlugSet()).has(String(slug || '').toLowerCase());
  // monthlyUnits adds what a duplicated listing carries from its original.
  const line = countHidden ? '' : lifetimeSales.boughtLine(lifetimeSales.monthlyUnits(doc, slug));
  const rank = countHidden ? null : bestsellerRank.rankOf(doc && doc.bsr, slug);
  const underStock = bestsellerRank.badgeHtml(rank) + line;
  const row = bestsellerRank.rankRowHtml(rank);
  if (!underStock && !row) return response;
  let done = false;
  let rowDone = false;
  const out = new HTMLRewriter()
    .on('span.stock', { element(el) { if (!done && underStock) { el.after(underStock, { html: true }); done = true; } } })
    .on('div.details dl', { element(el) { if (!rowDone && row) { el.append(row, { html: true }); rowDone = true; } } })
    .transform(response);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('content-length');
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

// ── Books blocked by country (utils/country-blocks) ─────────────────────────
function visitorOf(request) {
  const cf = request.cf || {};
  return { country: cf.country || request.headers.get('cf-ipcountry'), ua: request.headers.get('user-agent'), asn: cf.asn };
}

/** Redirect sources, for listings that are built here (feeds, sitemap, new arrivals). */
async function redirectedSlugs() {
  return new Set(Object.keys(await productRedirects.redirectMap()));
}

/** Is this the address of a book this visitor must not see? Visitors in India cost nothing here. */
async function countryBlockedPage(request, url) {
  const m = url.pathname.match(/^\/product\/([^/]+)/);
  let slug = m ? m[1] : '';
  // The page's own function, which would render an admin-added book directly.
  if (!slug && /^\/\.netlify\/functions\/product-page(\/|$)/.test(url.pathname)) slug = url.searchParams.get('slug') || '';
  if (!slug) return false;
  const blocked = await countryBlocks.blockedSlugsFor(visitorOf(request));
  if (!blocked.size) return false;
  try { slug = decodeURIComponent(slug); } catch { /* as typed */ }
  return blocked.has(productIdUtil.normSlug(slug));
}

// Owner, 19 Dec 2026: it says the product does not exist, nothing about countries
// or which book it was. 404 to match, so the status does not tell either.
function blockedPage() {
  return noticePage({
    status: 404,
    title: 'This product does not exist',
    text: 'Please check the address, or find your next book below.',
  });
}

function gonePage(slug) {
  return noticePage({
    status: 410,
    title: 'Page not found',
    text: 'Looks like you have entered a wrong URL. Please check the address, or find your next book below.',
    headers: { 'X-Deleted-Slug': slug },
  });
}

function noticePage({ status, title, text, headers = {} }) {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="robots" content="noindex,nofollow"/>
<title>${title} — Ink &amp; Chai</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#faf6ef;color:#2b2118;
font-family:system-ui,-apple-system,'Segoe UI',sans-serif;padding:2rem;text-align:center;line-height:1.6}
.w{max-width:30rem}h1{font-size:1.4rem;margin:0 0 .6rem}p{margin:0 0 1.4rem;color:#6b5b4a}
a{display:inline-block;margin:0 .3rem;padding:.7rem 1.4rem;border:1px solid #2b2118;color:#2b2118;
text-decoration:none;font-size:.72rem;letter-spacing:.16em;text-transform:uppercase}</style></head>
<body><div class="w"><h1>${title}</h1>
<p>${text}</p>
<a href="/">Browse books</a><a href="/books/">Full catalogue</a></div></body></html>`;
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // Never store a takedown at the edge: undo has to take effect at once,
      // and a cached 410 pinned in one colo is exactly the failure the 404
      // no-store rule below exists to prevent.
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      ...headers,
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    currentEnv = env; currentCtx = ctx;
    try { currentHost = new URL(request.url).host; } catch { currentHost = null; }
    // process.env is populated from bindings by the runtime under
    // nodejs_compat, so the 161 files reading it need no change. The KV
    // binding is not on process.env, so hand it to the blobs shim per request.
    blobs.bindEnv(env);
    bindings.bindEnv(env);

    const url = new URL(request.url);
    if (url.pathname === '/.netlify/images') {
      return runImageCdn(request, env, ctx);
    }
    // Before anything else that could show the book: in a country the owner
    // blocked it in, its address does not open (utils/country-blocks).
    if (await countryBlockedPage(request, url)) return blockedPage();
    // A product address the admin sends to another page (utils/product-redirects).
    // Before the deleted check, so a deleted book's old link can lead somewhere.
    if (request.method === 'GET' || request.method === 'HEAD') {
      const location = await productRedirects.locationFor(url);
      // no-store: browsers keep a 301 for good otherwise, and undo would not reach them.
      if (location) return new Response(null, { status: 301, headers: { Location: location, 'Cache-Control': 'no-store' } });
    }
    if (url.pathname.startsWith(FN_PREFIX)) {
      const name = url.pathname.slice(FN_PREFIX.length).replace(/\/+$/, '').split('/')[0];
      // Here and not in runHandler: cron and in-process self-calls never pass
      // through fetch(), so they keep working without a key.
      const refused = refuseAnonymousJobRun(name, request, JOB_NAMES);
      if (refused) return refused;
      const staff = await staffGate(name, request, env);
      if (staff.refused) return staff.refused;
      // The admin editors ask with ?raw=1 for the stored (base) price, so a
      // save can never write the weekly price back and compound it.
      if (name === 'get-product-overrides' && request.method === 'GET' && !url.searchParams.has('raw')) {
        return withWeeklyOverridePrice(await runHandler(name, request, env, ctx));
      }
      return runHandler(name, request, env, ctx, staff.access);
    }

    // Routes netlify.toml served from a function via a 200 rewrite. Static
    // assets cannot express these, so they are handled here.
    if (url.pathname.startsWith('/spimg/')) {
      // img-proxy reads event.path and matches /spimg/(.+), so pass it through
      // unchanged. This is how every custom-product image is served.
      return runHandler('img-proxy', request, env, ctx);
    }
    if (url.pathname === '/custom-feed.xml') {
      return withWeeklyFeedPrice(await runHandler('custom-products-feed', request, env, ctx));
    }
    // inkandchai.in answers as a WooCommerce store on /wp-json so the
    // XpressBees Sales Channel importer can pull unshipped orders into the
    // panel unfulfilled. Their shipping API has no import: both of its create
    // endpoints generate an AWB. See netlify/functions/woo-channel.js.
    if (url.pathname === '/wp-json' || url.pathname.startsWith('/wp-json/')) {
      return runHandler('woo-channel', request, env, ctx);
    }
    const bulk = url.pathname.match(/^\/custom-feed-bulk\/([^/]+)\/?$/);
    if (bulk) {
      return withWeeklyFeedPrice(await runHandler('custom-products-feed-bulk', withQuery(request, { page: bulk[1] }), env, ctx));
    }

    // Before the asset router, so a deleted catalogue book's baked file can
    // never be served. Only /product/ pays the lookup, and only from memory
    // for all but the first request in each minute.
    // The static category/collection grids are baked <a href> lists, so they
    // keep linking a deleted book until the site is regenerated. They fetch
    // this to hide those cards. Served straight from KV -- a few hundred bytes,
    // no Supabase, no function cold start.
    if (url.pathname === '/deleted-products.json') {
      const gone = await deletedSlugs(env);
      return new Response(JSON.stringify({ slugs: [...gone] }), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=300, stale-while-revalidate=3600',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    // Which currency to show this visitor, by IP address (utils/currency.js).
    // Per visitor, so never cached anywhere.
    if (url.pathname === '/currency.json') {
      const cf = request.cf || {};
      const body = await currencyUtil.answer({
        country: cf.country || request.headers.get('cf-ipcountry'),
        ua: request.headers.get('user-agent'),
        asn: cf.asn,
        kv: env.ORDER_FALLBACK,
        fetchFn: (u, o) => fetch(u, o),
        later: (p) => ctx.waitUntil(p),
      }).catch((e) => { console.error('[currency]', e.message); return { currency: 'INR', rate: 1, country: 'IN' }; });
      // Do we deliver there, and what do we promise (the book page's delivery box)?
      if (body.country && body.country !== 'IN') body.ship = intlUtil.accepting() && intlUtil.countryByCode(body.country) ? intlUtil.promise(body.country) : null;
      return new Response(JSON.stringify(body), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
      });
    }

    // A page opened outside India (utils/visitor-log.js, admin Visitors Abroad).
    // Payment links in WhatsApp and Pay Later emails (utils/phonepe-link.js).
    if (url.pathname.startsWith('/pay/')) return runHandler('pay-link', request, env, ctx);
    if (url.pathname === '/visit-log') return visitorLog.handle(request, (p) => ctx.waitUntil(p));

    if (url.pathname === '/qty-limits.json') {
      let limits = {};
      try { limits = await qtyLimits.limitMap(); } catch { limits = {}; }
      return new Response(JSON.stringify({ limits }), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=300, stale-while-revalidate=3600',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    if (url.pathname === '/browse-hidden.json') {
      // Deleted books too: pages baked before a takedown still carry their
      // cards (Vol 2 System Design Interview, deleted 22 Oct, was still on a
      // category page and two related shelves on 18 Nov). cart.js hides them.
      // `blocked`: books that must not open in this visitor's country. cart.js
      // hides those in search results too, so this answer is per visitor.
      // So are books whose page leads to another one.
      const blocked = [...new Set([...await countryBlocks.blockedSlugsFor(visitorOf(request)), ...await productRedirects.hiddenSlugs()])];
      const slugs = [...new Set([...await browseHiddenSlugs(env), ...await deletedSlugs(env), ...blocked])];
      return new Response(JSON.stringify({ slugs, blocked }), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'private, max-age=300, stale-while-revalidate=3600',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    const productPath = url.pathname.match(/^\/product\/([^/]+)\/?$/);
    if (productPath) {
      let deletedSlug = '';
      try { deletedSlug = decodeURIComponent(productPath[1]).toLowerCase(); }
      catch { deletedSlug = productPath[1].toLowerCase(); }
      const gone = await deletedSlugs(env);
      if (gone.has(deletedSlug)) return gonePage(deletedSlug);
    }

    // The saved catalogue copy, for scripts/sync-catalog-content.mjs to bake
    // into data/ at the next site build (and so into feed.xml).
    if (url.pathname === '/catalog-content.json') {
      return new Response(JSON.stringify({ items: await catalogContent(env) }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
      });
    }

    // The one product page whose folder keeps an uppercase suffix (generate_site.py
    // make_slug override). Cloudflare serves assets case-sensitively, and the
    // catalogue index, search and admin links spell it in lowercase, which 404'd
    // (owner, 26 Nov 2026). Exact string compare, so the real page never loops.
    {
      const m = url.pathname.match(/^\/product\/([^/]+)(\/.*)?$/);
      const fixed = m && UPPERCASE_PRODUCT_SLUGS[m[1].toLowerCase()];
      if (fixed && fixed !== m[1]) return Response.redirect(`${url.origin}/product/${fixed}${m[2] || '/'}${url.search}`, 301);
    }

    if (url.pathname === '/feed.xml') return soldOutFeed(request, env, ctx, url.origin);
    if (url.pathname === '/sitemap.xml') return sitemapWithCustom(request, env, ctx, url.origin);
    if (/^\/new-arrivals(?:-2026)?\/?$/.test(url.pathname)) return newArrivalsPage(request, env, ctx, url.origin);
    if (url.pathname === '/bestsellers') return Response.redirect(`${url.origin}/bestsellers/${url.search}`, 301);
    if (url.pathname === '/bestsellers/') return bestsellersPage(request, env, url);
    {
      const rl = url.pathname.match(/^\/best-books(?:\/([a-z0-9-]+))?(\/?)$/);
      if (rl) {
        if (!rl[2]) return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
        const page = await readingListPage(request, env, ctx, url, rl[1] || '');
        if (page) return page;
      }
    }

    const assetResponse = await env.ASSETS.fetch(request);

    if (productPath && assetResponse.status === 200
        && /text\/html/i.test(assetResponse.headers.get('content-type') || '')) {
      let contentSlug = '';
      try { contentSlug = decodeURIComponent(productPath[1]).toLowerCase(); }
      catch { contentSlug = productPath[1].toLowerCase(); }
      const entry = (await catalogContent(env))[contentSlug];
      let page = entry ? withRelease(rewriteCatalogPage(assetResponse, entry), entry) : assetResponse;
      if ((await soldOutSet(env, ctx, url.origin)).has(contentSlug)) page = markSoldOutPage(page);
      page = await withFreeDelivery(await withCodRule(withShippingCopy(withWeeklyPrice(page, contentSlug)), contentSlug, env, ctx, url.origin), contentSlug, env, ctx, url.origin);
      return withBookTheme(await withReadingLists(await withPayOffer(await withShipHolidays(await withQtySelector(await withScarcity(await withSoldCount(page, contentSlug), contentSlug, env, ctx, url.origin)), env, contentSlug), contentSlug, env, ctx, url.origin), contentSlug, env), contentSlug);
    }

    // Admin-created products have no generated page: the catalogue books are
    // static files, everything else is rendered by product-page. Try the static
    // asset first so the ~2,740 generated pages keep winning, and only fall
    // back for a slug that has no file.
    if (assetResponse.status === 404) {
      const product = url.pathname.match(/^\/product\/([^/]+)\/?$/);
      if (product) {
        const slug = decodeURIComponent(product[1]);
        // A database stall must not reach the customer or Google as a 503 or a
        // hang: serve the last good copy (cache-policy.mjs renderWithLastGood).
        const rendered = await renderWithLastGood(
          () => runHandler('product-page', withQuery(request, { slug }), env, ctx),
          { cache: caches.default, key: staleProductKey(url.origin, slug), waitUntil: (p) => ctx.waitUntil(p) },
        );
        if (rendered.status === 200 && (await soldOutSet(env, ctx, url.origin)).has(slug.toLowerCase())) {
          return withBookTheme(await withReadingLists(await withShipHolidays(await withQtySelector(await withScarcity(await withSoldCount(await withFreeDelivery(await withCodRule(withShippingCopy(withWeeklyPrice(markSoldOutPage(rendered), slug)), slug, env, ctx, url.origin), slug, env, ctx, url.origin), slug), slug, env, ctx, url.origin)), env, slug), slug, env), slug);
        }
        if (rendered.status !== 404) return withBookTheme(await withReadingLists(await withPayOffer(await withShipHolidays(await withQtySelector(await withScarcity(await withSoldCount(await withFreeDelivery(await withCodRule(rendered.status === 200 ? withShippingCopy(withWeeklyPrice(rendered, slug)) : rendered, slug, env, ctx, url.origin), slug, env, ctx, url.origin), slug), slug, env, ctx, url.origin)), env, slug), slug, env, ctx, url.origin), slug, env), slug);
      }
      // A 404 must never be stored at the edge. Cloudflare caches them per
      // colo, so one transient miss during a deploy or an origin blip pins a
      // "Page not found" on a live product in one region while every other
      // region serves it fine -- exactly what happened during the Netlify
      // cutover. 200s keep caching normally.
      return noStore(assetResponse);
    }

    return assetResponse;
  },

  async scheduled(event, env, ctx) {
    currentEnv = env; currentCtx = ctx;
    blobs.bindEnv(env);
    bindings.bindEnv(env);

    const registered = Object.entries(schedules)
      .filter(([, cron]) => cron === event.cron)
      .map(([name]) => name);

    const due = registered.filter((name) => ENABLED_JOBS.has(name));
    for (const name of registered) {
      if (!ENABLED_JOBS.has(name)) console.log(`[cron] skipping disabled job ${name}`);
    }

    if (!due.length) {
      console.warn(`[cron] no handler registered for "${event.cron}"`);
      return;
    }

    for (const name of due) {
      const mod = routes[name];
      if (!mod || typeof mod.handler !== 'function') {
        console.error(`[cron] missing handler ${name}`);
        continue;
      }
      const syntheticEvent = {
        path: `${FN_PREFIX}${name}`,
        httpMethod: 'POST',
        headers: { 'x-cloudflare-cron': event.cron },
        queryStringParameters: {},
        body: null,
        isBase64Encoded: false,
        netlifyFunctionName: name,
      };
      ctx.waitUntil(
        Promise.resolve()
          .then(() => refundLog.run({ fn: name, cron: true }, () => mod.handler(syntheticEvent, { functionName: name, clientContext: {} })))
          .then((r) => console.log(`[cron] ${name} -> ${(r && r.statusCode) || 'ok'}`))
          .catch((err) => console.error(`[cron] ${name} failed:`, err && err.stack || err))
      );
    }
  },
};

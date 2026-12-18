'use strict';
/**
 * Visitors from outside India (owner, 18 Dec 2026: "see which international
 * people or international places are accessing my website; it will help me to
 * improve for that specific country").
 *
 * public/js/currency.js, already on every storefront page, tells the Worker's
 * /visit-log about each page a visitor abroad opens. Country and city come from
 * Cloudflare, never from the page. Kept in the VISITOR_LOG Durable Object
 * (worker/visitor-log.js), without the IP address; read by admin-visitors.
 *
 * COUNTED: a real browser, outside India, that ran the page's script.
 *
 * LIKELY VPN (owner, 18 Dec 2026). A VPN changes the internet address but not
 * the device's clock, so a visit is marked when the device is set to another
 * country's time AND that time differs from the time where the connection is.
 * On an ordinary network it may be a traveller whose clock is still on home
 * time: it stays in the country's numbers too. An Indian connection is recorded
 * only for this: a device on foreign time behind a data-centre or VPN network
 * (an Indian home line with a wrongly set computer clock is not a VPN).
 *
 * NOT COUNTED: search and ad crawlers (most of the "United States" traffic in
 * Cloudflare's own charts). Data-centre and VPN networks are kept apart: they
 * are mostly automated, and a VPN's country is not the person's. A browser that
 * asks not to be tracked (DNT / Global Privacy Control) is left alone, as in
 * search-events.
 */
const bindings = require('../../../worker/shims/runtime-bindings');
const { isCrawler, cleanCountry } = require('./currency');
const { countryOfZone, zonesOf, offsetAt } = require('./timezones');

const HOSTING_ASN = new Set([16509, 14618, 14061, 16276, 24940, 63949, 20473, 31898, 45102, 37963, 132203, 139341, 45090, 51167, 136907, 55990,
  9009, 60068, 212238, 60781, 28753, 12876, 8560, 36352, 62240, 141995, 40021, 202425, 46606]);
// Cloudflare, Fastly and Akamai stay out of both lists: iPhones on iCloud
// Private Relay come through them, with their own country kept.
const HOSTING_ORG = /hosting|\bhost\b|cloud(?!flare)|data ?cent(?:er|re)|datacamp|\bserver|\bvpn\b|\bvps\b|colo(?:cation|\b)|amazon|digitalocean|hetzner|\bovh|linode|leaseweb|contabo|vultr|alibaba|tencent|aceville|zenlayer|byteplus/i;
const EVENTS = new Set(['view', 'cart', 'checkout', 'ordered', 'act']);   // act: touched, scrolled or typed
const IST = 5.5 * 3600000;
const istDay = (t) => new Date(t + IST).toISOString().slice(0, 10);

/** A page's path with nothing personal in it, or ''. */
function cleanPath(p) {
  const s = String(p || '').split(/[?#]/)[0].slice(0, 160);
  if (!/^\/[A-Za-z0-9/_.%-]*$/.test(s) || /^\/(admin|\.netlify|track|order-help|refund-upi|m)(\/|$)/.test(s)) return '';
  return s.replace(/index\.html$/, '').toLowerCase();
}

const SITES = [
  [/(^|\.)google\./, 'Google search'], [/(^|\.)bing\.com$/, 'Bing search'], [/duckduckgo\.com$/, 'DuckDuckGo'], [/(^|\.)yahoo\./, 'Yahoo search'],
  [/instagram\.com$/, 'Instagram'], [/(facebook\.com|fb\.com|fb\.me)$/, 'Facebook'], [/(youtube\.com|youtu\.be)$/, 'YouTube'],
  [/(^|\.)(wa\.me|whatsapp\.com)$/, 'WhatsApp'], [/(^|\.)(t\.co|twitter\.com|x\.com)$/, 'X (Twitter)'], [/reddit\.com$/, 'Reddit'], [/pinterest\./, 'Pinterest'],
  [/(chatgpt\.com|openai\.com)$/, 'ChatGPT'], [/perplexity\.ai$/, 'Perplexity'], [/(^|\.)(razorpay|phonepe)\.com$/, ''],
];
/** Where the visit came from, from the first page's referring site and ad tags. */
function sourceOf(ref, tags) {
  const t = String(tags || '');
  if (/\b(gclid|gbraid|wbraid|gad_source)\b/.test(t)) return 'Google ads';
  const utm = (/utm_source=([a-z0-9_.-]{1,30})/i.exec(t) || [])[1];
  if (utm) return /^(ig|insta)/i.test(utm) ? 'Instagram' : /^(fb|facebook|meta)/i.test(utm) ? 'Facebook' : /whatsapp|^wa$/i.test(utm) ? 'WhatsApp' : /chatgpt|openai/i.test(utm) ? 'ChatGPT' : /^email$|newsletter/i.test(utm) ? 'Email' : `Link tagged "${utm.toLowerCase()}"`;
  const host = String(ref || '').toLowerCase().replace(/^www\./, '').slice(0, 80);
  if (/\bfbclid\b/.test(t) && !/instagram/.test(host)) return 'Facebook';
  if (!host || /(^|\.)inkandchai\.in$/.test(host)) return 'Typed the address / unknown';
  if (!/^[a-z0-9.-]+$/.test(host)) return 'Typed the address / unknown';
  for (const [re, name] of SITES) if (re.test(host)) return name || 'Typed the address / unknown';
  return host;
}

function deviceOf(ua) {
  if (/ipad|tablet|android(?!.*mobile)/i.test(ua)) return 'Tablet';
  return /mobi|iphone|android/i.test(ua) ? 'Phone' : 'Computer';
}

function localHour(tz, now) {
  try { return Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: tz }).format(now)); } catch { return null; }
}

/** The visitor's network, to tell two people apart for one day. IPv6: the /64, which a phone keeps. */
function whoOf(ip, ua) {
  const s = String(ip || '');
  return `${s.includes(':') ? s.split(':').slice(0, 4).join(':') : s}|${String(ua || '').slice(0, 300)}`;
}

/** The country the device's clock is set to when it contradicts the connection's, else ''. */
function clockCountry(zone, cc, hereZone, now) {
  const home = countryOfZone(zone);
  if (!home || home === cc) return '';
  const at = offsetAt(zone, now);
  if (at === null) return '';
  const here = (hereZone ? [hereZone] : zonesOf(cc)).map((z) => offsetAt(z, now)).filter((x) => x !== null);
  return here.length && !here.includes(at) ? home : '';
}

/** The row to keep for one beacon, or null when it does not count. */
function describeVisit({ cf = {}, headers, body, now = Date.now() }) {
  const ua = headers.get('user-agent') || '';
  const cc = cleanCountry(cf.country || headers.get('cf-ipcountry'));
  if (!cc || isCrawler(ua, cf.asn)) return null;
  let b;
  try { b = JSON.parse(body); } catch { return null; }
  if (!b || typeof b !== 'object' || !EVENTS.has(b.e)) return null;
  const path = cleanPath(b.p);
  if (!path) return null;
  const net = HOSTING_ASN.has(Number(cf.asn)) || HOSTING_ORG.test(String(cf.asOrganization || '')) ? 1 : 0;
  const home = clockCountry(String(b.z || '').slice(0, 60), cc, cf.timezone, now);
  if (cc === 'IN' && !(net && home)) return null;
  const text = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
  const lang = /^[a-z]{2,3}/.exec(String(headers.get('accept-language') || '').toLowerCase());
  return {
    who: whoOf(headers.get('cf-connecting-ip'), ua),
    row: {
      day: istDay(now), at: now, ev: b.e, path, checkout: /^\/checkout(\/|$)/.test(path) ? 1 : 0,
      cc, region: text(cf.region, 60), city: text(cf.city, 60), device: deviceOf(ua), src: sourceOf(b.r, b.t),
      lang: lang ? lang[0] : '', hour: cf.timezone ? localHour(cf.timezone, now) : null,
      net, home,
    },
  };
}

/** The same store keeps where each order came from (utils/order-source). */
async function call(body, ms = 4000) {
  const ns = bindings.get('VISITOR_LOG');
  if (!ns) return null;
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('timed out')), ms); });
  try {
    const res = await Promise.race([ns.get(ns.idFromName('main')).fetch('https://visitor-log.internal/', { method: 'POST', body: JSON.stringify(body) }), late]);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

/** The Worker's /visit-log. Always a quick empty answer; the write follows it. */
async function handle(request, later) {
  const done = (status) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return done(405);
  const site = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  if ((site && site !== 'same-origin') || (origin && origin !== new URL(request.url).origin)) return done(403);
  if (request.headers.get('dnt') === '1' || request.headers.get('sec-gpc') === '1') return done(204);
  const body = (await request.text()).slice(0, 2000);
  const v = describeVisit({ cf: request.cf || {}, headers: request.headers, body });
  if (v) later(call({ op: 'visit', ...v }).catch((e) => console.warn('[visitor-log]', e.message)));
  return done(204);
}

/** A search from abroad, from utils/search-events (already cleaned of contact details). */
async function noteSearch(headers, item, now = Date.now()) {
  const h = headers || {};
  const cc = cleanCountry(h['cf-ipcountry']);
  if (!cc || cc === 'IN' || !item || item.kind !== 'search' || isCrawler(h['user-agent'], 0)) return;
  try { await call({ op: 'search', day: istDay(now), cc, q: item.q.slice(0, 80), none: item.result_count === 0 }, 1500); }
  catch (e) { console.warn('[visitor-log] search not kept:', e.message); }
}

/** The last `days` days (today included) against the same number before them. */
async function report(days, cc, now = Date.now()) {
  const to = istDay(now);
  const back = (n) => istDay(now - n * 86400000);
  const from = back(days - 1);
  const r = await call({ op: 'report', from, to, prev: back(days * 2 - 1), cc: cc || undefined }, 10000);
  if (!r) throw new Error('visitor recording is not set up');
  return { ...r, from, to };
}

module.exports = { call, describeVisit, clockCountry, handle, noteSearch, report, cleanPath, sourceOf, deviceOf, whoOf, istDay, HOSTING_ASN };

'use strict';
// Visitors from outside India: who counts, what is kept, and what the admin is told.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const bindings = require('../../../worker/shims/runtime-bindings');
const v = require('./visitor-log');
const A = require('../admin-visitors')._test;

const CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36';
const NOW = Date.parse('2026-12-18T08:00:00Z');   // 13:30 IST
const DAY = 86400000;
const GB = { country: 'GB', city: 'Leicester', region: 'England', timezone: 'Europe/London', asn: 2856, asOrganization: 'British Telecommunications PLC' };
const H = (o = {}) => new Headers({ 'user-agent': CHROME, 'cf-connecting-ip': '81.2.69.142', 'accept-language': 'en-GB,en;q=0.9', ...o });
const beacon = (o = {}) => JSON.stringify({ e: 'view', p: '/product/peer-e-kamil/', r: 'www.google.co.uk', t: '', ...o });
const describe = (cf = GB, body = beacon(), headers = H(), now = NOW) => v.describeVisit({ cf, headers, body, now });

async function withLog(fn) {
  const { VisitorLog } = await import('../../../worker/visitor-log.js');
  const db = new DatabaseSync(':memory:');
  const sql = { exec: (q, ...a) => { const s = db.prepare(q); const rows = /^\s*SELECT/i.test(q) ? s.all(...a) : (s.run(...a), []); return { toArray: () => rows }; } };
  const log = new VisitorLog({ storage: { sql } });
  bindings.bindEnv({ VISITOR_LOG: { idFromName: (n) => n, get: () => ({ fetch: (u, i) => log.fetch(new Request(u, i)) }) } });
  const see = async (cf, body, headers, now) => { const d = describe(cf, body, headers, now); return d ? log.visit(d.who, d.row) : null; };
  try { return await fn({ db, see }); } finally { bindings.bindEnv(null); }
}

test('a real visitor abroad counts; India, robots, unknown countries and private pages do not', () => {
  const { row } = describe();
  assert.deepEqual([row.cc, row.city, row.device, row.src, row.lang, row.hour, row.net, row.day], ['GB', 'Leicester', 'Phone', 'Google search', 'en', 8, 0, '2026-12-18']);
  assert.equal(describe({ ...GB, country: 'IN' }), null);
  assert.equal(describe({ ...GB, country: 'T1' }), null);
  assert.equal(describe({ ...GB, country: undefined }), null);
  assert.equal(describe({ country: 'US', asn: 15169 }), null, 'Google network');
  assert.equal(describe(GB, beacon(), H({ 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' })), null);
  for (const p of ['/admin/', '/track/?id=IC-1', '/.netlify/functions/x', 'javascript:alert(1)', '/<script>', '']) assert.equal(describe(GB, beacon({ p })), null, p);
  for (const body of ['', 'null', '[]', '{"e":"hack","p":"/"}']) assert.equal(describe(GB, body), null, body);
});

test('data centres and VPN servers are set apart; iPhone Private Relay is not', () => {
  assert.equal(describe({ ...GB, asn: 16509, asOrganization: 'Amazon.com' }).row.net, 1);
  assert.equal(describe({ ...GB, asn: 1, asOrganization: 'Some Cloud Hosting Ltd' }).row.net, 1);
  // Tencent Cloud's Singapore arm: seen live on 18 Dec running the page's scripts as "Windows Chrome".
  assert.equal(describe({ ...GB, country: 'SG', asn: 2, asOrganization: 'ACEVILLE PTE.LTD.' }).row.net, 1);
  assert.equal(describe({ ...GB, asn: 13335, asOrganization: 'Cloudflare, Inc.' }).row.net, 0);
  assert.equal(describe({ ...GB, asn: 54113, asOrganization: 'Fastly, Inc.' }).row.net, 0);
});

test('nothing personal is kept: queries cut from paths, no IP or browser string in the store', async () => {
  assert.equal(v.cleanPath('/checkout/?name=Asha&phone=99'), '/checkout/');
  await withLog(async ({ db, see }) => {
    await see(GB, beacon());
    const all = JSON.stringify(['visit', 'page', 'term'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
    assert.ok(!all.includes('81.2.69') && !all.includes('AppleWebKit') && all.includes('Leicester'));
  });
});

test('where they came from', () => {
  assert.equal(v.sourceOf('l.instagram.com', ''), 'Instagram');
  assert.equal(v.sourceOf('www.google.com', 'gclid'), 'Google ads');
  assert.equal(v.sourceOf('', 'fbclid'), 'Facebook');
  assert.equal(v.sourceOf('', 'utm_source=ig'), 'Instagram');
  assert.equal(v.sourceOf('inkandchai.in', ''), 'Typed the address / unknown');
  assert.equal(v.sourceOf('', ''), 'Typed the address / unknown');
  assert.equal(v.sourceOf('some-blog.example', ''), 'some-blog.example');
});

test('one person is one visitor a day, with the steps reached; a new day counts again', async () => {
  await withLog(async ({ see }) => {
    assert.equal(await see(GB, beacon({ e: 'cart' })), false, 'a visit starts with a page');
    await see(GB, beacon({ p: '/' }), H(), NOW - DAY);
    await see(GB, beacon({ p: '/' }));
    await see(GB, beacon({ p: '/product/peer-e-kamil/', r: 'inkandchai.in' }));
    await see(GB, beacon({ e: 'cart' }));
    await see(GB, beacon({ p: '/checkout/' }));
    await see(GB, beacon({ e: 'ordered', p: '/checkout/' }));
    await see(GB, beacon({ p: '/' }), H({ 'cf-connecting-ip': '90.1.1.1' }));
    await see({ ...GB, country: 'DE', city: 'Berlin', region: 'Berlin' }, beacon({ p: '/' }), H({ 'cf-connecting-ip': '91.1.1.1' }));
    await see({ ...GB, asn: 16509 }, beacon({ p: '/books/' }), H({ 'cf-connecting-ip': '92.1.1.1' }));
    await v.noteSearch({ 'cf-ipcountry': 'GB', 'user-agent': CHROME }, { q: 'namal', kind: 'search', result_count: 0 }, NOW);
    await v.noteSearch({ 'cf-ipcountry': 'IN', 'user-agent': CHROME }, { q: 'indian search', kind: 'search', result_count: 0 }, NOW);

    const today = await v.report(1, '', NOW);
    assert.deepEqual(today.countries.map((c) => [c.cc, c.visitors, c.views, c.cart, c.checkout, c.ordered, c.before]), [['GB', 2, 4, 1, 1, 1, 1], ['DE', 1, 1, 0, 0, 0, 0]]);
    assert.equal(today.servers, 1);
    assert.equal(today.before_total, 1);
    assert.equal(today.since, '2026-12-17');
    assert.ok(!today.pages.some((p) => p.path === '/books/'), 'server visits do not add to the pages');
    assert.deepEqual(today.terms.map((t) => [t.q, t.n, t.none]), [['namal', 1, 1]]);

    const gb = await v.report(7, 'GB', NOW);
    assert.equal(gb.countries[0].visitors, 3);
    assert.deepEqual(gb.days.map((d) => [d.day, d.n]), [['2026-12-17', 1], ['2026-12-18', 2]]);
    assert.deepEqual(gb.cities.map((c) => [c.city, c.n]), [['Leicester', 3]]);
    assert.equal(gb.recent.find((r) => r.ordered).trail, '/\n/product/peer-e-kamil/\n/checkout/');
  });
});

test('yesterday\'s salt is thrown away and visits older than 180 days go', async () => {
  await withLog(async ({ db, see }) => {
    await see(GB, beacon(), H(), NOW - 181 * DAY);
    await see(GB, beacon());
    assert.deepEqual(db.prepare('SELECT day FROM salt').all().map((r) => r.day), ['2026-12-18']);
    assert.deepEqual(db.prepare('SELECT DISTINCT day FROM visit').all().map((r) => r.day), ['2026-12-18']);
  });
});

test('/visit-log: only our own pages, always a quick empty answer, Do Not Track respected', async () => {
  const req = (h, method = 'POST') => Object.assign(new Request('https://inkandchai.in/visit-log', { method, headers: H(h), ...(method === 'POST' ? { body: beacon() } : {}) }), { cf: GB });
  await withLog(async ({ db }) => {
    const jobs = [];
    const go = (h, m) => v.handle(req(h, m), (p) => jobs.push(p)).then((r) => r.status);
    assert.equal(await go({ origin: 'https://evil.example' }), 403);
    assert.equal(await go({ 'sec-fetch-site': 'cross-site' }), 403);
    assert.equal(await go({}, 'GET'), 405);
    assert.equal(await go({ 'sec-gpc': '1', origin: 'https://inkandchai.in' }), 204);
    assert.equal(jobs.length, 0);
    assert.equal(await go({ origin: 'https://inkandchai.in', 'sec-fetch-site': 'same-origin' }), 204);
    await Promise.all(jobs);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM visit').get().n, 1);
  });
});

test('without the store (the other shop) nothing breaks', async () => {
  bindings.bindEnv(null);
  await v.noteSearch({ 'cf-ipcountry': 'GB', 'user-agent': CHROME }, { q: 'x y', kind: 'search', result_count: 1 });
  await assert.rejects(v.report(7, ''), /not set up/);
});

test('advice: few visits say so, undelivered countries and lost checkouts are named', () => {
  const c = (o) => ({ name: 'Pakistan', visitors: 40, views: 120, one_page: 10, cart: 6, checkout: 2, ordered: 0, orders: 0, before: 0, delivers: false, ship_rs: null, ...o });
  assert.match(A.adviceFor(c({ visitors: 3 }))[0], /Only 3 people so far/);
  assert.match(A.adviceFor(c()).join(' '), /don't deliver to Pakistan\. 40 people visited, 6 put a book in the cart/);
  assert.match(A.adviceFor(c({ delivers: true, ship_rs: 1325, checkout: 4 })).join(' '), /4 people reached checkout and nobody ordered.*₹1325/);
  assert.match(A.adviceFor(c(), [{ q: 'namal', n: 2, none: 2 }]).join(' '), /found nothing: “namal”/);
});

test('orders sent abroad: by country, cancelled ones left out', () => {
  const o = (cc, status, rs) => ({ status, amount_paise: rs * 100, cart_items: [{ _ship_country: cc }] });
  assert.deepEqual(A.ordersByCountry([o('GB', 'shipped', 2000), o('GB', 'paid', 500), o('US', 'refunded', 900), { status: 'paid', amount_paise: 100, cart_items: [], customer_address: 'Delhi' }]), { GB: { n: 2, rs: 2500 } });
  assert.deepEqual([A.dress({ cc: 'GB' }, {}).delivers, A.dress({ cc: 'PK' }, {}).delivers, A.countryName('PK')], [true, false, 'Pakistan']);
});

test('wired up: route, binding, export and page script', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../../..', f), 'utf8');
  assert.match(read('wrangler.toml'), /"\/visit-log"/);
  assert.match(read('wrangler.toml'), /new_sqlite_classes = \["VisitorLog"\]/);
  assert.match(read('worker/index.js'), /export \{ VisitorLog \}/);
  assert.match(read('public/js/currency.js'), /viewer\.country === 'IN' && HOME_CLOCK\.test\(zone\)\) return/);
});

// ── Likely VPN (owner, 18 Dec 2026: "yes add the likely vpn section") ───────
const NY = { country: 'US', city: 'New York', region: 'New York', timezone: 'America/New_York', asn: 9009, asOrganization: 'M247 Europe SRL' };
const MUM = { country: 'IN', city: 'Mumbai', region: 'Maharashtra', timezone: 'Asia/Kolkata', asn: 9009, asOrganization: 'M247 Europe SRL' };

test('a device clock that contradicts the connection marks a likely VPN; a harmless difference does not', () => {
  const home = (cf, z) => { const d = describe(cf, beacon({ z })); return d && d.row.home; };
  assert.equal(home(NY, 'Asia/Calcutta'), 'IN', "Chrome's old name for India time");
  assert.equal(home(NY, 'Asia/Kolkata'), 'IN');
  assert.equal(home(NY, 'America/New_York'), '');
  assert.equal(home(NY, 'America/Los_Angeles'), '', 'another zone of the same country');
  assert.equal(home(NY, 'America/Toronto'), '', 'same time of day: the clock gives nothing away');
  assert.equal(home({ ...GB, country: 'SG', timezone: 'Asia/Singapore' }, 'Asia/Shanghai'), '');
  for (const z of ['UTC', 'Etc/GMT+5', 'GMT', '', undefined, 'Not/AZone', '<b>']) assert.equal(home(NY, z), '', String(z));
  assert.equal(home({ ...NY, timezone: undefined }, 'Asia/Kolkata'), 'IN', "without the connection's own zone, its country's zones are used");
});

test('an Indian connection is kept only as a likely VPN, never for an ordinary Indian visitor', () => {
  assert.equal(describe(MUM, beacon({ z: 'Europe/London' })).row.home, 'GB');
  assert.equal(describe(MUM, beacon({ z: 'Asia/Kolkata' })), null);
  assert.equal(describe(MUM, beacon()), null);
  const jio = { ...MUM, asn: 55836, asOrganization: 'Reliance Jio Infocomm Limited' };
  assert.equal(describe(jio, beacon({ z: 'America/Los_Angeles' })), null, 'a computer with its clock set wrong, on a home line');
  assert.equal(describe(MUM, beacon({ z: 'Europe/London' }), H({ 'user-agent': 'Googlebot/2.1' })), null);
});

test('the Likely VPN section: people on VPN networks once they touch the page, travellers at once, robots never', async () => {
  await withLog(async ({ see }) => {
    const ip = (n) => H({ 'cf-connecting-ip': `10.0.0.${n}` });
    // 1: India time on a US VPN, touches the page, reaches checkout
    await see(NY, beacon({ p: '/', z: 'Asia/Calcutta' }), ip(1));
    await see(NY, beacon({ e: 'act', p: '/', z: 'Asia/Calcutta' }), ip(1));
    await see(NY, beacon({ p: '/checkout/', z: 'Asia/Calcutta' }), ip(1));
    // 2: same, but never touches anything: cannot be told from a robot
    await see(NY, beacon({ p: '/', z: 'Asia/Calcutta' }), ip(2));
    // 3: UK time on a VPN set to India
    await see(MUM, beacon({ p: '/books/', z: 'Europe/London' }), ip(3));
    await see(MUM, beacon({ e: 'act', p: '/books/', z: 'Europe/London' }), ip(3));
    // 4: India time on an ordinary UK line: a traveller, or a VPN not on the list
    await see(GB, beacon({ p: '/', z: 'Asia/Kolkata' }), ip(4));
    // 5: robot in an Indian data centre on foreign time
    await see(MUM, beacon({ p: '/', z: 'America/Chicago' }), ip(5));

    const all = await v.report(1, '', NOW);
    assert.deepEqual(all.vpn.groups.map((g) => [g.home, g.cc, g.n, g.shared, g.checkout]), [['GB', 'IN', 1, 1, 0], ['IN', 'GB', 1, 0, 0], ['IN', 'US', 1, 1, 1]]);
    assert.equal(all.vpn.visits.length, 3);
    assert.deepEqual(all.countries.map((c) => [c.cc, c.visitors]), [['GB', 1]], 'India and VPN networks stay out of the countries');
    assert.equal(all.recent[0].home, 'IN');
    assert.equal(all.servers, 1, 'only the untouched US visit');
    assert.ok(!all.pages.some((p) => p.path === '/books/'));
    // A country's page shows VPN visits that point to it either way.
    assert.deepEqual((await v.report(1, 'GB', NOW)).vpn.groups.map((g) => [g.home, g.cc]), [['GB', 'IN'], ['IN', 'GB']]);
    assert.deepEqual((await v.report(1, 'US', NOW)).vpn.groups.map((g) => [g.home, g.cc]), [['IN', 'US']]);
  });
});

test('a store made before the VPN columns existed is upgraded and keeps its visits', async () => {
  const { VisitorLog } = await import('../../../worker/visitor-log.js');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE visit (day TEXT NOT NULL, vid TEXT NOT NULL, cc TEXT NOT NULL, region TEXT, city TEXT, device TEXT, src TEXT, lang TEXT,
    hour INTEGER, net INTEGER NOT NULL DEFAULT 0, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, views INTEGER NOT NULL DEFAULT 0, cart INTEGER NOT NULL DEFAULT 0,
    checkout INTEGER NOT NULL DEFAULT 0, ordered INTEGER NOT NULL DEFAULT 0, trail TEXT NOT NULL DEFAULT '', PRIMARY KEY (day, vid));
    INSERT INTO visit (day, vid, cc, city, first_at, last_at, views, trail) VALUES ('2026-12-18', 'old', 'TH', 'Surat Thani', 1, 1, 1, '/')`);
  const sql = { exec: (q, ...a) => { const st = db.prepare(q); const rows = /^\s*SELECT/i.test(q) ? st.all(...a) : (st.run(...a), []); return { toArray: () => rows }; } };
  for (let i = 0; i < 2; i++) {   // every restart runs it again
    const r = new VisitorLog({ storage: { sql } }).report({ from: '2026-12-18', to: '2026-12-18', prev: '2026-12-17' });
    assert.deepEqual([r.countries[0].cc, r.countries[0].visitors, r.recent[0].home, r.vpn.groups.length], ['TH', 1, '', 0]);
  }
});

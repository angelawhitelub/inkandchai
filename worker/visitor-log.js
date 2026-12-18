// Visits from outside India: which country and city, what they looked at, and
// how far they got (owner, 18 Dec 2026). Read by the admin's Visitors Abroad tab.
//
// ANONYMOUS. The IP address and browser string arrive here only to tell two
// visitors apart on the same day: they are hashed with a random salt that is
// replaced every day and thrown away, and are never stored. So a "visitor" is
// one person on one day; someone who returns tomorrow counts again.
//
// One instance (name 'main'), SQLite. Days are India's (the owner's) dates.
//
// POST { op:'visit', who, row }       row from utils/visitor-log describeVisit
// POST { op:'search', who, day, cc, q, none }
// POST { op:'report', from, to, prev, cc? }  -> see report()
// POST { op:'origin', row }            where an order came from (utils/order-source)
// POST { op:'origins', from, to } or { op:'origins', ids }  -> { rows, since }
const KEEP_DAYS = 180;
const KEEP_ORIGIN_DAYS = 800;    // order sources: last year against this one
const MAX_NEW_PER_DAY = 20000;   // a flood of fake visits stops here
const MAX_VIEWS = 300;           // one visitor, one day
const TRAIL = 15;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

export class VisitorLog {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.today = '';
    this.salt = '';
    this.count = 0;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS visit (
      day TEXT NOT NULL, vid TEXT NOT NULL, cc TEXT NOT NULL, region TEXT, city TEXT, device TEXT, src TEXT, lang TEXT,
      hour INTEGER, net INTEGER NOT NULL DEFAULT 0, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
      views INTEGER NOT NULL DEFAULT 0, cart INTEGER NOT NULL DEFAULT 0, checkout INTEGER NOT NULL DEFAULT 0,
      ordered INTEGER NOT NULL DEFAULT 0, trail TEXT NOT NULL DEFAULT '', PRIMARY KEY (day, vid))`);
    // Added later the same day: home = the country the device's clock is on when
    // it contradicts the connection (a likely VPN); act = the person touched,
    // scrolled or typed, which robots on the same networks rarely do.
    for (const col of ["home TEXT NOT NULL DEFAULT ''", 'act INTEGER NOT NULL DEFAULT 0']) {
      try { this.sql.exec(`ALTER TABLE visit ADD COLUMN ${col}`); } catch { /* already there */ }
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS page (
      day TEXT NOT NULL, cc TEXT NOT NULL, path TEXT NOT NULL, views INTEGER NOT NULL, PRIMARY KEY (day, cc, path))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS term (
      day TEXT NOT NULL, cc TEXT NOT NULL, q TEXT NOT NULL, n INTEGER NOT NULL, none INTEGER NOT NULL, PRIMARY KEY (day, cc, q))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS origin (
      order_id TEXT PRIMARY KEY, day TEXT NOT NULL, at INTEGER NOT NULL, src TEXT NOT NULL, campaign TEXT, landing TEXT, first_src TEXT, device TEXT)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS origin_day ON origin (day)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS salt (day TEXT PRIMARY KEY, v TEXT NOT NULL)');
  }

  async fetch(request) {
    const b = await request.json().catch(() => ({}));
    if (b.op === 'visit') return Response.json({ ok: await this.visit(b.who, b.row) });
    if (b.op === 'search') { this.search(b); return Response.json({ ok: true }); }
    if (b.op === 'report') return Response.json(this.report(b));
    if (b.op === 'origin') { this.origin(b.row); return Response.json({ ok: true }); }
    if (b.op === 'origins') return Response.json(this.origins(b));
    return Response.json({ error: 'unknown op' }, { status: 400 });
  }

  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }

  /** A new day: new salt, old salt and expired rows gone. */
  open(day) {
    if (day === this.today) return;
    this.sql.exec('DELETE FROM salt WHERE day < ?', day);
    const old = this.all('SELECT v FROM salt WHERE day = ?', day)[0];
    this.salt = old ? old.v : crypto.randomUUID() + crypto.randomUUID();
    if (!old) this.sql.exec('INSERT INTO salt (day, v) VALUES (?, ?)', day, this.salt);
    const keep = addDays(day, -KEEP_DAYS);
    for (const t of ['visit', 'page', 'term']) this.sql.exec(`DELETE FROM ${t} WHERE day < ?`, keep);
    this.count = this.all('SELECT COUNT(*) AS n FROM visit WHERE day = ?', day)[0].n;
    this.today = day;
  }

  async visit(who, r) {
    this.open(r.day);
    const vid = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${this.salt}|${who}`))).slice(0, 24);
    const seen = this.all('SELECT views, trail FROM visit WHERE day = ? AND vid = ?', r.day, vid)[0];
    const view = r.ev === 'view' ? 1 : 0;
    const flag = [r.ev === 'cart' ? 1 : 0, r.ev === 'checkout' || r.checkout ? 1 : 0, r.ev === 'ordered' ? 1 : 0, r.ev === 'act' ? 1 : 0];
    if (!seen) {
      if (!view || this.count >= MAX_NEW_PER_DAY) return false;   // a visit starts with a page
      this.count += 1;
      this.sql.exec(`INSERT INTO visit (day, vid, cc, region, city, device, src, lang, hour, net, first_at, last_at, views, cart, checkout, ordered, act, home, trail)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)`,
      r.day, vid, r.cc, r.region, r.city, r.device, r.src, r.lang, r.hour, r.net, r.at, r.at, ...flag, r.home || '', r.path);
    } else {
      if (view && seen.views >= MAX_VIEWS) return false;
      const trail = seen.trail ? seen.trail.split('\n') : [];
      if (view && trail[trail.length - 1] !== r.path && trail.length < TRAIL) trail.push(r.path);
      this.sql.exec(`UPDATE visit SET last_at = ?, views = views + ?, cart = MAX(cart, ?), checkout = MAX(checkout, ?), ordered = MAX(ordered, ?), act = MAX(act, ?), trail = ?
        WHERE day = ? AND vid = ?`, r.at, view, ...flag, trail.join('\n'), r.day, vid);
    }
    if (view && !r.net) {
      this.sql.exec(`INSERT INTO page (day, cc, path, views) VALUES (?,?,?,1)
        ON CONFLICT (day, cc, path) DO UPDATE SET views = views + 1`, r.day, r.cc, r.path);
    }
    return true;
  }

  search({ day, cc, q, none }) {
    this.open(day);
    this.sql.exec(`INSERT INTO term (day, cc, q, n, none) VALUES (?,?,?,1,?)
      ON CONFLICT (day, cc, q) DO UPDATE SET n = n + 1, none = none + excluded.none`, day, cc, q, none ? 1 : 0);
  }

  /** Once per order: the browser's first report stands. */
  origin(r) {
    this.sql.exec('INSERT OR IGNORE INTO origin (order_id, day, at, src, campaign, landing, first_src, device) VALUES (?,?,?,?,?,?,?,?)',
      r.order_id, r.day, r.at, r.src, r.campaign || '', r.landing || '', r.first_src || '', r.device || '');
    this.sql.exec('DELETE FROM origin WHERE day < ?', addDays(r.day, -KEEP_ORIGIN_DAYS));
  }

  origins({ from, to, ids }) {
    const cols = 'SELECT order_id, src, campaign, landing, first_src, device FROM origin';
    const first = this.all('SELECT MIN(day) AS d FROM origin')[0];
    const since = (first && first.d) || null;
    if (!ids) return { since, rows: this.all(`${cols} WHERE day >= ? AND day <= ?`, from, to) };
    const rows = [];
    for (let i = 0; i < ids.length; i += 50) {
      const part = ids.slice(i, i + 50);
      rows.push(...this.all(`${cols} WHERE order_id IN (${part.map(() => '?').join(',')})`, ...part));
    }
    return { since, rows };
  }

  /**
   * from..to inclusive, against prev..(from - 1). Visits from data centres and
   * VPN servers (net = 1) are counted once, as `servers`, and left out of
   * everything else but `vpn`: visits whose clock contradicts the connection.
   * On those shared networks only a visit where someone touched the page is
   * shown; the rest cannot be told from robots. With cc: that country's cities, pages, searches and so on.
   */
  report({ from, to, prev, cc }) {
    const at = cc ? ' AND cc = ?' : '';
    const a = cc ? [from, to, cc] : [from, to];
    const real = `FROM visit WHERE day >= ? AND day <= ? AND net = 0${at}`;
    const group = (col, n) => this.all(`SELECT ${col} AS k, COUNT(*) AS n ${real} AND ${col} IS NOT NULL AND ${col} <> '' GROUP BY ${col} ORDER BY n DESC, k LIMIT ${n}`, ...a);
    const before = new Map(this.all('SELECT cc, COUNT(*) AS n FROM visit WHERE day >= ? AND day < ? AND net = 0 GROUP BY cc', prev, from).map((r) => [r.cc, r.n]));
    const likely = `home <> '' AND (net = 0 OR act = 1)`;
    const vpnWhere = `FROM visit WHERE day >= ? AND day <= ? AND ${likely}${cc ? ' AND (cc = ? OR home = ?)' : ''}`;
    const va = cc ? [from, to, cc, cc] : [from, to];
    const first = this.all('SELECT MIN(day) AS d FROM visit')[0];
    return {
      since: (first && first.d) || null,
      servers: this.all(`SELECT COUNT(*) AS n FROM visit WHERE day >= ? AND day <= ? AND net = 1 AND cc <> 'IN' AND NOT (${likely})${at}`, ...a)[0].n,
      vpn: {
        groups: this.all(`SELECT home, cc, COUNT(*) AS n, SUM(net) AS shared, SUM(cart) AS cart, SUM(checkout) AS checkout, SUM(ordered) AS ordered ${vpnWhere} GROUP BY home, cc ORDER BY n DESC, home, cc LIMIT 40`, ...va),
        visits: this.all(`SELECT cc, home, net, city, region, device, src, last_at, views, cart, checkout, ordered, trail ${vpnWhere} ORDER BY last_at DESC LIMIT 30`, ...va),
      },
      countries: this.all(`SELECT cc, COUNT(*) AS visitors, SUM(views) AS views, SUM(views = 1) AS one_page, SUM(cart) AS cart,
        SUM(checkout) AS checkout, SUM(ordered) AS ordered, MAX(last_at) AS last_at ${real} GROUP BY cc ORDER BY visitors DESC, cc`, ...a)
        .map((r) => ({ ...r, before: before.get(r.cc) || 0 })),
      before_total: [...before.values()].reduce((x, y) => x + y, 0),
      days: this.all(`SELECT day, COUNT(*) AS n ${real} GROUP BY day ORDER BY day`, ...a),
      sources: group('src', 8),
      devices: group('device', 4),
      recent: this.all(`SELECT cc, home, region, city, device, src, first_at, last_at, views, cart, checkout, ordered, trail ${real} ORDER BY last_at DESC LIMIT 40`, ...a),
      pages: this.all(`SELECT path, SUM(views) AS n FROM page WHERE day >= ? AND day <= ?${at} GROUP BY path ORDER BY n DESC, path LIMIT 25`, ...a),
      terms: this.all(`SELECT q, SUM(n) AS n, SUM(none) AS none FROM term WHERE day >= ? AND day <= ?${at} GROUP BY q ORDER BY n DESC, q LIMIT 30`, ...a),
      ...(cc ? {
        cities: this.all(`SELECT city, region, COUNT(*) AS n ${real} AND city <> '' GROUP BY city, region ORDER BY n DESC, city LIMIT 15`, ...a),
        languages: group('lang', 5),
        hours: this.all(`SELECT hour, COUNT(*) AS n ${real} AND hour IS NOT NULL GROUP BY hour ORDER BY hour`, ...a),
      } : {}),
    };
  }
}

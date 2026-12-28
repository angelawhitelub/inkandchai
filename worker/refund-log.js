// Every refund we asked a payment company for, every refund returned by hand
// and every cancelled order: when, who, by which route and why (owner, 28 Dec
// 2026). Written and read only through netlify/functions/utils/refund-log.js.
//
// One instance (name 'main'), SQLite. Kept for good: this is a money record.
//
// POST { op:'add', rows }                 rows from refund-log record() / note()
// POST { op:'order', no, uuid, pay }      -> { rows } oldest first
// POST { op:'list', from, to, limit }     -> { rows, since } newest first; since = first event ever
const COLS = ['at', 'kind', 'order_no', 'order_uuid', 'payment_id', 'gateway', 'amount', 'refund_id', 'ok', 'state', 'error', 'by_who', 'via', 'how', 'reason'];
const OUT = COLS.map((c) => (c === 'by_who' ? 'by_who AS "by"' : c)).join(', ');
const REPEAT_MS = 10 * 60000;

export class RefundLog {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS event (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, order_no TEXT NOT NULL DEFAULT '',
      order_uuid TEXT NOT NULL DEFAULT '', payment_id TEXT NOT NULL DEFAULT '', gateway TEXT NOT NULL DEFAULT '',
      amount INTEGER NOT NULL DEFAULT 0, refund_id TEXT NOT NULL DEFAULT '', ok INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', by_who TEXT NOT NULL DEFAULT '',
      via TEXT NOT NULL DEFAULT '', how TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '')`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS event_at ON event (at)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS event_no ON event (order_no)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS event_uuid ON event (order_uuid)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS event_pay ON event (payment_id)');
  }

  async fetch(request) {
    const b = await request.json().catch(() => ({}));
    if (b.op === 'add') { for (const r of b.rows || []) this.add(r); return Response.json({ ok: true }); }
    if (b.op === 'order') return Response.json({ rows: this.order(b) });
    if (b.op === 'list') {
      const rows = this.sql.exec(`SELECT id, ${OUT} FROM event WHERE at >= ? AND at < ? ORDER BY at DESC, id DESC LIMIT ?`,
        Number(b.from) || 0, Number(b.to) || Date.now() + 1, Math.min(5000, Number(b.limit) || 1000)).toArray();
      const first = this.sql.exec('SELECT MIN(at) AS at FROM event').toArray()[0];
      return Response.json({ rows, since: (first && first.at) || 0 });
    }
    return Response.json({ error: 'op must be add, order or list' }, { status: 400 });
  }

  add(r) {
    if (!r || !r.kind || !r.at) return;
    const v = { order_no: '', order_uuid: '', payment_id: '', gateway: '', amount: 0, refund_id: '', ok: 1, state: '', error: '', via: '', how: '', reason: '', ...r, by_who: r.by || '' };
    if (v.kind === 'refund' && v.refund_id) {
      // The same refund asked for again (a retry with a fresh token, a repeat
      // click) is one refund: keep the first, unless the first one failed.
      const old = this.sql.exec("SELECT id, ok FROM event WHERE kind = 'refund' AND refund_id = ? ORDER BY id DESC LIMIT 1", v.refund_id).toArray()[0];
      if (old && old.ok) return;
      if (old) this.sql.exec('DELETE FROM event WHERE id = ?', old.id);
    }
    if (v.kind === 'cancel') {
      const old = this.sql.exec(`SELECT id FROM event WHERE kind = 'cancel' AND at > ? AND ((order_uuid <> '' AND order_uuid = ?) OR (order_no <> '' AND order_no = ?)) LIMIT 1`,
        v.at - REPEAT_MS, v.order_uuid, v.order_no).toArray()[0];
      if (old) {   // written twice in one go: keep one, with everything either knew
        this.sql.exec(`UPDATE event SET order_no = CASE order_no WHEN '' THEN ? ELSE order_no END, order_uuid = CASE order_uuid WHEN '' THEN ? ELSE order_uuid END,
          how = CASE how WHEN '' THEN ? ELSE how END, reason = CASE reason WHEN '' THEN ? ELSE reason END WHERE id = ?`, v.order_no, v.order_uuid, v.how, v.reason, old.id);
        return;
      }
    }
    this.sql.exec(`INSERT INTO event (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(',')})`, ...COLS.map((c) => v[c]));
  }

  order({ no, uuid, pay }) {
    return this.sql.exec(`SELECT id, ${OUT} FROM event WHERE (order_no <> '' AND order_no = ?) OR (order_uuid <> '' AND order_uuid = ?)
      OR (payment_id <> '' AND payment_id = ?) ORDER BY at, id LIMIT 200`, String(no || ''), String(uuid || ''), String(pay || '')).toArray();
  }
}

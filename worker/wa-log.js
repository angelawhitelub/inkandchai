// What WhatsApp said about every template message we sent: accepted, delivered,
// read or failed. Meta reports delivery only once, in a webhook a second or an
// hour after the send; until 10 Dec 2026 that went to the live logs and was
// gone, so "did this customer get our message?" had no answer.
//
// One instance (name 'main'), SQLite. A receipt can overtake the write of its
// own send, so both sides upsert on the message id. Rows without a template
// are receipts of the bot's chat replies: kept two days, never shown.
//
// POST { op:'send', row }            row: { wamid, phone, tpl, ref, awb, at, code?, why? }
// POST { op:'receipts', rows }       rows: [{ wamid, phone, status, at, code?, why? }]
// POST { op:'read', phones, since }  -> { rows }
const KEEP_MS = 120 * 86400000;
const STUB_MS = 2 * 86400000;
const COL = { sent: 'accepted_at', delivered: 'delivered_at', read: 'read_at', failed: 'failed_at' };

export class WaLog {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.pruned = 0;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS msg (
      wamid TEXT PRIMARY KEY, phone TEXT NOT NULL, tpl TEXT, ref TEXT, awb TEXT, at INTEGER NOT NULL,
      accepted_at INTEGER, delivered_at INTEGER, read_at INTEGER, failed_at INTEGER, code TEXT, why TEXT)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS msg_phone ON msg (phone, at)');
  }

  async fetch(request) {
    const b = await request.json().catch(() => ({}));
    if (b.op === 'send') { this.send(b.row); return Response.json({ ok: true }); }
    if (b.op === 'receipts') { for (const r of b.rows || []) this.receipt(r); return Response.json({ ok: true }); }
    if (b.op === 'read') return Response.json({ rows: this.read(b.phones || [], Number(b.since) || 0) });
    return Response.json({ error: 'op must be send, receipts or read' }, { status: 400 });
  }

  send(r) {
    const failed = r.code || r.why ? r.at : null;
    this.sql.exec(`INSERT INTO msg (wamid, phone, tpl, ref, awb, at, failed_at, code, why) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(wamid) DO UPDATE SET tpl=excluded.tpl, ref=excluded.ref, awb=excluded.awb, at=excluded.at`,
    r.wamid, r.phone, r.tpl, r.ref || null, r.awb || null, r.at, failed, r.code || null, r.why || null);
    this.prune(r.at);
  }

  receipt(r) {
    const col = COL[r.status];
    if (!col || !r.wamid) return;
    this.sql.exec(`INSERT INTO msg (wamid, phone, at, ${col}, code, why) VALUES (?,?,?,?,?,?)
      ON CONFLICT(wamid) DO UPDATE SET ${col}=COALESCE(${col}, excluded.${col}),
        code=COALESCE(excluded.code, code), why=COALESCE(excluded.why, why)`,
    r.wamid, r.phone, r.at, r.at, r.code || null, r.why || null);
  }

  read(phones, since) {
    const out = [];
    for (let i = 0; i < phones.length; i += 50) {
      const part = phones.slice(i, i + 50);
      out.push(...this.sql.exec(`SELECT phone, tpl, ref, awb, at, delivered_at, read_at, failed_at, code, why FROM msg
        WHERE phone IN (${part.map(() => '?').join(',')}) AND at >= ? AND tpl IS NOT NULL ORDER BY at`, ...part, since).toArray());
    }
    return out;
  }

  prune(now) {
    if (now - this.pruned < 6 * 3600000) return;
    this.pruned = now;
    this.sql.exec('DELETE FROM msg WHERE at < ? OR (tpl IS NULL AND at < ?)', now - KEEP_MS, now - STUB_MS);
  }
}

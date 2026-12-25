const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');
const L = require('./xb-late');
const { xlsx } = require('./xlsx-lite');
const job = require('../xb-late-report-scheduled');

const NOW = Date.parse('2026-12-28T11:00:00+05:30');   // a Monday
const daysAgo = (n) => new Date(NOW - n * 864e5).toISOString();
const order = (awb, picked = 8) => ({ id: `u-${awb}`, razorpay_order_id: `IC-TEST-${awb}`, tracking_id: awb, shipment_moved_at: daysAgo(picked) });
const live = (status, pdd, scanAt, message, location = 'HYD/SAB/LM1, Hyderabad, TELANGANA') => ({ status, pdd, edd: pdd || '', history: [{ event_time: scanAt, message, location }, { event_time: '2026-12-19 10:00', message: 'Picked', location: 'DEL' }] });
const group = (o, l) => L.rowOf(o, l, NOW)?.group || null;

test('late, stuck, lost and still-moving parcels go to the right group', () => {
  assert.equal(group(order('1'), live('in transit', '2026-12-26', '2026-12-28 08:00', 'In Transit')), 'transit');
  assert.equal(group(order('2'), live('in transit', '2026-12-26', '2026-12-27 08:00', 'Reached At Destination')), 'delivery');
  assert.equal(group(order('3'), live('exception', '2026-12-26', '2026-12-27 20:00', 'Door step delivery not attempted')), 'delivery');
  assert.equal(group(order('4'), live('in transit', '2026-12-26', '2026-12-27 20:00', 'Wrong Pincode')), 'delivery');
  assert.equal(group(order('5'), live('in transit', '2026-12-26', '2026-12-24 08:00', 'In Transit')), 'stuck');
  assert.equal(group(order('6'), live('lost', '2026-12-30', '2026-12-28 08:00', 'Lost')), 'lost');
});

test('not listed: in time, due today, delivered, returning, not picked up, or no date yet', () => {
  assert.equal(group(order('1'), live('in transit', '2026-12-29', '2026-12-28 08:00', 'In Transit')), null);
  assert.equal(group(order('1'), live('in transit', '2026-12-28', '2026-12-28 08:00', 'In Transit')), null, 'due today is not late');
  for (const s of ['delivered', 'rto in transit', 'rto', 'cancelled', 'pending pickup', '']) assert.equal(group(order('1'), live(s, '2026-12-20', '2026-12-21 08:00', 'x')), null, s);
  assert.equal(group(order('1', 8), live('in transit', 0, '2026-12-21 08:00', 'In Transit')), null, 'no promised date, 8 days');
  assert.equal(group(order('1', 9), live('in transit', 0, '2026-12-28 08:00', 'In Transit')), 'transit', 'no promised date, 9 days');
});

test('a parcel waiting on the customer is left to their NDR desk, until nobody scans it for 3 days', () => {
  for (const m of ['Customer not available', 'Customer wants future delivery', 'Customer Refused To Accept', 'Address incomplete']) {
    assert.equal(group(order('1'), live('exception', '2026-12-24', '2026-12-27 18:00', m)), null, m);
    assert.equal(group(order('1'), live('exception', '2026-12-24', '2026-12-24 18:00', m)), 'stuck', m);
  }
});

test('scan times are Indian time and the newest scan wins, whatever the order', () => {
  const l = live('in transit', '2026-12-20', '2026-12-28 00:30', 'In Transit');
  l.history.reverse();
  const r = L.rowOf(order('9'), l, NOW);
  assert.deepEqual([r.lastDay, r.quiet, r.late, r.withThem, r.promised], ['2026-12-28', 0, 8, 8, '2026-12-20']);
});

test('the email: numbers, what we need, nothing about the customer, and what was reported before', () => {
  const rows = L.withFirst(L.sortRows([
    L.rowOf(order('111'), live('in transit', '2026-12-26', '2026-12-28 08:00', 'In Transit'), NOW),
    L.rowOf(order('222'), live('in transit', '2026-12-20', '2026-12-22 08:00', '<b>Reached</b>'), NOW),
    L.rowOf(order('333'), live('lost', '2026-12-10', '2026-12-12 08:00', 'Lost'), NOW),
  ]), { 222: '2026-12-26' });
  assert.deepEqual(rows.map((r) => r.awb), ['333', '222', '111']);
  const html = L.emailHtml({ rows, now: NOW, name: 'Asha' });
  assert.match(html, /Hi Asha,/);
  assert.match(html, /3 shipments of ours are late, stuck or lost/);
  assert.match(html, /1 of these was already in an earlier email from us and is still not resolved/);
  assert.match(html, /&lt;b&gt;Reached/);
  assert.doesNotMatch(html, /undefined|null|NaN|IC-TEST/);
  assert.equal(L.subject(rows, NOW), 'Urgent: 3 shipments late or stuck | MALKA ENTERPRISES | 28-Dec-2026');
  assert.deepEqual(L.remember(rows, '2026-12-28'), { 333: '2026-12-28', 222: '2026-12-26', 111: '2026-12-28' });
});

test('the Excel file is a valid zip and keeps a 15-digit AWB as text', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xb-')), 'a.xlsx');
  fs.writeFileSync(f, xlsx({ head: ['AWB', 'Days & more'], rows: [['143449612200090', 5], ['x<y', null]] }));
  assert.match(execFileSync('unzip', ['-t', f]).toString(), /No errors detected/);
  const xml = execFileSync('unzip', ['-p', f, 'xl/worksheets/sheet1.xml']).toString();
  assert.match(xml, /t="inlineStr"><is><t xml:space="preserve">143449612200090</);
  assert.match(xml, /<c r="B2"><v>5<\/v>/);
  assert.match(xml, /x&lt;y/);
  fs.rmSync(path.dirname(f), { recursive: true });
});

function deps({ orders = [order('111')], track, ok = true, state = null, now = NOW } = {}) {
  const sent = []; const kv = { state };
  const q = { select: () => q, ilike: () => q, in: () => q, not: () => q, lt: () => q, gte: () => q, is: () => q, order: () => q, limit: async () => ({ data: orders, error: null }) };
  return {
    sent, kv, now, db: { from: () => q },
    track: track || (async () => live('in transit', '2026-12-20', '2026-12-22 08:00', 'In Transit')),
    store: { get: async (k) => kv[k], setJSON: async (k, v) => { kv[k] = v; } },
    sendEmail: async (m) => { sent.push(m); return { ok }; },
  };
}
const who = { to: 'asha.verma@courier.example', owner: 'owner@shop.example' };

test('the daily run emails the manager once, replies go to the owner, and the owner gets a copy', async () => {
  const d = deps();
  const r = await job._test.run(d, { action: 'cron', ...who });
  assert.equal(r.sent, true);
  assert.deepEqual(d.sent.map((m) => m.to), [who.to, who.owner]);
  assert.equal(d.sent[0].replyTo, who.owner);
  assert.match(d.sent[0].html, /Hi Asha,/);
  assert.match(d.sent[1].subject, /^Copy: Urgent/);
  assert.deepEqual(d.kv.state, { day: '2026-12-28', seen: { 111: '2026-12-28' } });
  assert.deepEqual(await job._test.run(d, { action: 'cron', ...who }), { skipped: 'already sent today' });
  assert.equal(d.sent.length, 2);
});

test('preview and record send nothing, test goes to the owner only and remembers nothing', async () => {
  const a = deps(); assert.equal((await job._test.run(a, { action: 'preview', ...who })).listed, 1);
  const b = deps(); await job._test.run(b, { action: 'record', ...who });
  assert.equal(a.sent.length + b.sent.length, 0);
  assert.equal(a.kv.state, null); assert.equal(b.kv.state.day, '2026-12-28');
  const c = deps(); await job._test.run(c, { action: 'test', ...who });
  assert.deepEqual(c.sent.map((m) => m.to), [who.owner]); assert.equal(c.kv.state, null);
});

test('no email on Sunday, with nothing late, or when XpressBees does not answer; a refused email is not remembered', async () => {
  const sunday = deps({ now: NOW - 864e5 }); assert.equal((await job._test.run(sunday, { action: 'cron', ...who })).skipped, 'Sunday');
  const fine = deps({ track: async () => live('in transit', '2026-12-30', '2026-12-28 08:00', 'In Transit') });
  assert.equal((await job._test.run(fine, { action: 'cron', ...who })).skipped, 'nothing late');
  const down = deps({ orders: Array.from({ length: 30 }, (_, i) => order(String(i))), track: async () => { throw new Error('timeout'); } });
  assert.match((await job._test.run(down, { action: 'cron', ...who })).skipped, /lookups failed/);
  const refused = deps({ ok: false }); const r = await job._test.run(refused, { action: 'cron', ...who });
  assert.equal(r.ok, false); assert.equal(refused.kv.state, null); assert.equal(refused.sent.length, 1);
  assert.equal(sunday.sent.length + fine.sent.length + down.sent.length, 0);
});

test('off without an address, and the job is registered everywhere it must be', async () => {
  delete process.env.XB_LATE_REPORT_TO;
  const r = await job._test.handle({ headers: { 'x-cloudflare-cron': '30 5 * * *' } }, deps());
  assert.match(r.body, /not set/);
  const root = path.join(__dirname, '../../..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  assert.match(read('jobs.toml'), /\[functions\."xb-late-report-scheduled"\][^[]*schedule = "30 5 \* \* \*"/);
  assert.match(read('wrangler.toml'), /"30 5 \* \* \*",/);
  const { ENABLED_JOBS } = await import('../../../worker/scheduled-jobs.mjs');
  assert.ok(ENABLED_JOBS.has('xb-late-report-scheduled'));
});

test('the Worker passes a context as second argument: it must not be used as the database', () => {
  for (const f of ['../xb-late-report-scheduled', '../admin-order-email']) assert.equal(require(f).handler.length, 1, f);
});

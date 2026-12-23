'use strict';

// Owner, 23 Dec 2026: "forward all customers emails which are received on support@".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('./support-mail-forward');
const { _run: run, _reportDown: reportDown, handler } = require('../support-mail-forward-scheduled');

const S = 'support@inkandchai.in';
const TEAM = ['care@example.test'];
const mail = (from, more = {}) => ({ from, to: S, 'delivered-to': S, subject: 'Where is my order', ...more });
const ok = (from, more) => F.isCustomerMail(mail(from, more), { support: S, team: TEAM }).ok;

test('customers go through, everything else stays in the mailbox', () => {
  for (const f of ['Asha <asha@gmail.com>', 'r@yahoo.co.in', 'x@rediffmail.com', 'Library <librarian@college.edu.in>', 'student@pmec.ac.in']) assert.ok(ok(f), f);
  assert.ok(ok('a@gmail.com', { to: 'refunds@inkandchai.in' }));
  assert.ok(ok('a@gmail.com', { subject: 'password reset link not coming' }), 'a customer may write about passwords');
  for (const f of ['Ink <noreply@inkandchai.in>', 'no-reply@accounts.google.com', 'Risk <risk@razorpay.com>', 'merchant@business.phonepe.com', 'care@example.test',
    'mailer-daemon@googlemail.com', 'updates@shop.example', 'agent@xpressbees.com', 'notifications@github.com', 'care@cashfreemail.com', 'kyc@gocashfree.com', 'rep@business.fb.com', 'sales@didww.example', '']) assert.ok(!ok(f), f);
  assert.ok(!ok('a@gmail.com', { 'auto-submitted': 'auto-replied' }));
  assert.ok(ok('a@gmail.com', { 'auto-submitted': 'no' }));
  assert.ok(!ok('team@brand.example', { 'list-unsubscribe': '<mailto:x>' }));
  assert.ok(!ok('hello@bank.example', { subject: 'Your OTP is 123456' }));
  assert.ok(!ok('friend@gmail.com', { to: 'owner@inkandchai.in' }), 'mail to another of our addresses');
  assert.ok(!ok('a@gmail.com', { 'x-ink-forwarded': '1' }));
});

test('addresses come from the secret only', () => {
  assert.deepEqual(F.forwardTo({}), []);
  assert.deepEqual(F.forwardTo({ SUPPORT_MAIL_FORWARD_TO: ' Care@Example.test, bad, care@example.test' }), ['care@example.test']);
  assert.deepEqual(F.forwardTo({ SUPPORT_MAIL_FORWARD_TO: S }), [], 'never back into the same mailbox');
});

test('the forwarded email keeps the message and photos byte for byte', () => {
  const inner = '--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nनमस्ते, book torn\r\n--b1\r\nContent-Type: image/jpeg; name="a.jpg"\r\nContent-Transfer-Encoding: base64\r\n\r\n/9j/4AAQ\r\n--b1--\r\n';
  const raw = Buffer.from(`Received: x\r\nFrom: =?UTF-8?B?${Buffer.from('आशा').toString('base64')}?= <asha@gmail.com>\r\nSubject: Torn\r\nMessage-ID: <1@x>\r\nContent-Type: multipart/mixed;\r\n boundary="b1"\r\nMIME-Version: 1.0\r\n\r\n${inner}`);
  const out = F.buildForward({ raw, headers: mail(`=?UTF-8?B?${Buffer.from('आशा').toString('base64')}?= <asha@gmail.com>`, { subject: 'Torn\r\nBcc: evil@x.test' }), to: TEAM, support: S, boundary: 'BB' }).toString('utf8');
  const [head] = out.split('\r\n\r\n');
  assert.ok(out.includes(inner));
  assert.match(head, /^To: care@example\.test$/m);
  assert.match(head, /^Reply-To: asha@gmail\.com$/m);
  assert.doesNotMatch(head, /^Bcc:/m);
  assert.doesNotMatch(out, /^(?:Received|References|In-Reply-To|Message-ID):/m);
  assert.ok(out.includes('--BB\r\nContent-Type: multipart/mixed;\r\n boundary="b1"\r\n\r\n--b1'));
  assert.ok(out.endsWith('\r\n--BB--\r\n'));
  assert.equal(F.decodeWords(head.match(/^Subject: (.*)$/m)[1]), 'Fwd: Torn Bcc: evil@x.test');
  const note = Buffer.from(out.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--BB')[0], 'base64').toString('utf8');
  assert.match(note, /आशा \(asha@gmail\.com\)/);
});

function setup(msgs, env = { SUPPORT_MAIL_FORWARD_TO: TEAM[0] }) {
  const kv = new Map(); const sent = []; const told = []; const clock = { now: Date.parse('2026-12-23T12:00:00Z') };
  const deps = {
    env, now: () => clock.now, hasOrder: async (e) => e === 'buyer@smallshop.in', connect: async () => ({ token: 't', support: S }),
    store: { get: async (k) => (kv.has(k) ? kv.get(k) : null), setJSON: async (k, v) => { kv.set(k, v); } },
    tellOwner: async (s) => { told.push(s); },
    sendRaw: async (t, b) => { if (deps.refuse) throw new Error('Gmail send 500'); sent.push(b.toString('utf8')); return 'id'; },
    gmail: async (p) => {
      if (p.startsWith('/messages?')) {
        const after = Number(decodeURIComponent(p).match(/after:(\d+)/)[1]) * 1000;
        return { messages: msgs.filter((m) => m.at >= after).sort((a, b) => b.at - a.at).map((m) => ({ id: m.id })) };
      }
      const m = msgs.find((x) => p.startsWith(`/messages/${x.id}?`));
      if (/format=raw/.test(p)) { m.read = true; return { raw: Buffer.from(`From: ${m.from}\r\n\r\nbody of ${m.id}`).toString('base64url') }; }
      return { sizeEstimate: m.size || 900, internalDate: String(m.at), payload: { headers: [{ name: 'From', value: m.from }, { name: 'To', value: S }, { name: 'Subject', value: m.id }] } };
    },
  };
  return { deps, kv, sent, told, clock, msgs };
}

test('each customer email goes once, and a failed one is tried again', async () => {
  const s = setup([{ id: 'm1', from: 'a@gmail.com', at: Date.parse('2026-12-23T11:00:00Z') }, { id: 'm2', from: 'risk@razorpay.com', at: Date.parse('2026-12-23T11:10:00Z') }, { id: 'old', from: 'a@gmail.com', at: Date.parse('2026-12-20T11:00:00Z') }]);
  s.deps.refuse = true;
  assert.equal((await run(s.deps)).failed, 1);
  s.deps.refuse = false; s.clock.now += 3 * 3600e3;
  assert.equal((await run(s.deps)).forwarded, 1);
  s.clock.now += 300e3; s.msgs.push({ id: 'm3', from: 'b@outlook.com', at: s.clock.now - 1000 });
  assert.equal((await run(s.deps)).forwarded, 1);
  assert.equal((await run(s.deps)).forwarded, 0);
  assert.deepEqual(s.sent.map((x) => x.match(/body of (\w+)/)[1]), ['m1', 'm3']);
  assert.ok(!s.msgs[1].read, 'other mail is never opened');
});

test('a business address goes through only if it has an order; the owner and companies never', async () => {
  const at = Date.parse('2026-12-23T11:00:00Z');
  const s = setup([{ id: 'b1', from: 'buyer@smallshop.in', at }, { id: 'b2', from: 'sales@pitch.example', at: at + 1 }, { id: 'b3', from: 'care@cashfreemail.com', at: at + 2 }, { id: 'b4', from: 'Owner@gmail.com', at: at + 3 }],
    { SUPPORT_MAIL_FORWARD_TO: TEAM[0], STORE_OWNER_EMAIL: 'owner@gmail.com' });
  s.deps.hasOrder = async (e) => { if (/cashfree/.test(e)) throw new Error('never asked'); return e === 'buyer@smallshop.in'; };
  assert.equal((await run(s.deps)).forwarded, 1);
  assert.deepEqual(s.sent.map((x) => x.match(/body of (\w+)/)[1]), ['b1']);
});

test('off without an address; a preview sends and saves nothing', async () => {
  const at = Date.parse('2026-12-23T11:00:00Z');
  const off = setup([{ id: 'm1', from: 'a@gmail.com', at }], {});
  assert.equal((await run(off.deps)).off, true);
  const s = setup([{ id: 'm1', from: 'asha@gmail.com', at }]);
  const p = await run(s.deps, { dryRun: true });
  assert.deepEqual([p.preview.length, p.preview[0].ok, p.preview[0].from, s.sent.length, s.kv.size], [1, true, 'as…@gmail.com', 0, 0]);
});

test('gives up on one bad email after 8 tries, a huge one goes as a note, and a dead mailbox is reported once a day', async () => {
  const at = Date.parse('2026-12-23T11:59:00Z');
  const s = setup([{ id: 'bad', from: 'a@gmail.com', at }]);
  s.deps.refuse = true;
  for (let i = 0; i < 9; i += 1) { await run(s.deps); s.clock.now += 300e3; }
  assert.equal(s.told.length, 1);
  const all = setup([{ id: 'x1', from: 'a@gmail.com', at }, { id: 'x2', from: 'b@gmail.com', at }]);
  all.deps.refuse = true;
  for (let i = 0; i < 12; i += 1) { await assert.rejects(run(all.deps), /refuses to send/); all.clock.now += 300e3; }
  assert.equal(all.told.length, 0, 'not one owner email per customer');
  all.deps.refuse = false;
  assert.equal((await run(all.deps)).forwarded, 2);
  const big = setup([{ id: 'big', from: 'a@gmail.com', at, size: 25e6 }]);
  await run(big.deps);
  assert.ok(!big.msgs[0].read && big.sent.length === 1);
  const d = setup([]);
  for (let i = 0; i < 30; i += 1) { await reportDown(d.deps, new Error('token expired')); d.clock.now += 300e3; }
  assert.equal(d.told.length, 1);
  // Connected again three days later: nothing from the days in between is lost.
  d.msgs.push({ id: 'waiting', from: 'a@gmail.com', at: Date.parse('2026-12-23T18:00:00Z') });
  d.clock.now += 3 * 24 * 3600e3;
  assert.equal((await run(d.deps)).forwarded, 1);
});

test('the job is scheduled, enabled and closed to strangers', async () => {
  const root = path.join(__dirname, '..', '..', '..');
  assert.match(fs.readFileSync(path.join(root, 'jobs.toml'), 'utf8'), /\[functions\."support-mail-forward-scheduled"\]\n {2}schedule = "\*\/5 \* \* \* \*"/);
  const { ENABLED_JOBS } = await import(path.join(root, 'worker', 'scheduled-jobs.mjs'));
  assert.ok(ENABLED_JOBS.has('support-mail-forward-scheduled'));
  process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-secret';
  assert.equal((await handler({ rawUrl: 'https://x', httpMethod: 'GET', path: '/.netlify/functions/support-mail-forward-scheduled', headers: {} })).statusCode, 401);
});

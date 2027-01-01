const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-only-secret';
const { handler, _test: { run, look, github, evening } } = require('../packing-run-scheduled');

const ist = (time, day = '2027-01-02') => Date.parse(`${day}T${time}:00+05:30`);
const SEND = { ref: 'main', inputs: { mode: 'send' } };

/** A GitHub that notes what it is asked. `answers`: status per start, 200 when used up, 0 = no answer. */
function fake({ sent = false, answers = [], lookup = 200 } = {}) {
  const s = { starts: [], looked: [], told: [], waits: [] };
  const fail = (status) => Object.assign(new Error(`GitHub ${status}`), status ? { status } : {});
  s.deps = (now) => ({
    now,
    pause: async (ms) => { s.waits.push(ms); },
    tellOwner: async (e) => { s.told.push(e.message); },
    gh: async (p, body) => {
      if (!body) { s.looked.push(p); if (lookup !== 200) throw fail(lookup); return { total_count: sent ? 1 : 0, workflow_runs: [] }; }
      s.starts.push([p, body]);
      const a = answers.length ? answers.shift() : 200;
      if (a !== 200) throw fail(a);
      return {};
    },
  });
  return s;
}

test('at 21:37 it starts one real run on main, unless the list has gone out', async () => {
  const s = fake();
  assert.deepEqual(await run(s.deps(ist('21:37'))), { ok: true, day: '2027-01-02', started: true });
  assert.deepEqual(s.starts, [['/workflows/daily.yml/dispatches', SEND]]);
  assert.deepEqual(s.looked, ['/caches?key=sent-2027-01-02&ref=refs/heads/main']);

  const done = fake({ sent: true });
  for (const t of ['21:37', '21:52']) assert.equal((await run(done.deps(ist(t)))).sent, true);
  assert.equal(done.starts.length, 0);

  // Not sent by 21:52 (the first run failed, or never began): started again.
  const again = fake();
  assert.equal((await run(again.deps(ist('21:52')))).started, true);

  // GitHub does not say whether it was sent: started, because the workflow checks too.
  const unsure = fake({ lookup: 502 });
  assert.equal((await run(unsure.deps(ist('21:37')))).started, true);
});

test('no answer is tried again, a refusal is not; the owner hears of it once, at 21:52', async () => {
  const shaky = fake({ answers: [0, 503] });
  assert.equal((await run(shaky.deps(ist('21:37')))).started, true);
  assert.deepEqual([shaky.starts.length, shaky.waits], [3, [10e3, 30e3]]);

  const down = fake({ answers: [500, 500, 500] });
  assert.equal((await run(down.deps(ist('21:37')))).ok, false);
  assert.deepEqual([down.starts.length, down.told.length], [3, 0]);

  const expired = fake({ answers: [401, 401] });
  assert.equal((await run(expired.deps(ist('21:37')))).told_owner, false);
  assert.equal((await run(expired.deps(ist('21:52')))).told_owner, true);
  assert.deepEqual([expired.starts.length, expired.told], [2, ['GitHub 401']]);
});

test('the evening runs from noon to noon, as in the workflow', () => {
  assert.deepEqual([ist('12:00'), ist('21:37'), ist('00:10', '2027-01-03'), ist('11:59', '2027-01-03')].map(evening), Array(4).fill('2027-01-02'));
  assert.equal(evening(ist('12:00', '2027-01-03')), '2027-01-03');
});

test('what goes to GitHub, and how its answers are read', async () => {
  const saved = [globalThis.fetch, process.env.PACKING_RUN_GITHUB_TOKEN];
  process.env.PACKING_RUN_GITHUB_TOKEN = 'made-up-token';
  const asked = [];
  let answer;
  globalThis.fetch = async (url, init) => { asked.push([init.method, url, init.headers.Authorization, init.body]); return answer(); };
  try {
    answer = () => new Response(null, { status: 204 });
    assert.deepEqual(await github('/workflows/daily.yml/dispatches', SEND), {});
    assert.deepEqual(asked[0], ['POST', 'https://api.github.com/repos/angelawhitelub/inkandchai-daily-packing/actions/workflows/daily.yml/dispatches', 'Bearer made-up-token', JSON.stringify(SEND)]);
    answer = () => Response.json({ message: 'Bad credentials' }, { status: 401 });
    await assert.rejects(github('/caches'), (e) => e.status === 401 && e.message === 'GitHub 401: Bad credentials');

    // Over HTTP the owner only looks, whatever the method; a visitor gets nothing.
    answer = () => Response.json({ total_count: 1, workflow_runs: [{ created_at: 'x', event: 'schedule', status: 'completed', conclusion: 'success', actor: {} }] });
    const visit = (method, headers) => handler({ rawUrl: 'https://x', httpMethod: method, path: '/.netlify/functions/packing-run-scheduled', headers, body: '{"send":true}' });
    asked.length = 0;
    assert.equal((await visit('POST', { 'x-cloudflare-cron': '7,22 16 * * *' })).statusCode, 401);
    assert.equal(asked.length, 0);
    for (const method of ['GET', 'POST']) {
      const r = JSON.parse((await visit(method, { 'x-admin-key': process.env.ADMIN_SECRET })).body);
      assert.deepEqual([r.sent, r.runs], [true, [{ created_at: 'x', by: 'schedule', status: 'completed', result: 'success' }]]);
    }
    assert.ok(asked.length && asked.every(([method]) => method === 'GET'), 'a visit never starts a run');

    // Without the token the job is off.
    delete process.env.PACKING_RUN_GITHUB_TOKEN;
    asked.length = 0;
    assert.equal(JSON.parse((await handler({ headers: { 'x-cloudflare-cron': '7,22 16 * * *' } })).body).on, false);
    assert.equal(asked.length, 0);
  } finally {
    [globalThis.fetch] = saved;
    if (saved[1] === undefined) delete process.env.PACKING_RUN_GITHUB_TOKEN; else [, process.env.PACKING_RUN_GITHUB_TOKEN] = saved;
  }
});

test('the report reads only', async () => {
  const s = fake({ sent: true });
  const r = await look(s.deps(ist('22:30')));
  assert.deepEqual([r.day, r.sent, s.starts.length], ['2027-01-02', true, 0]);
});

test('the job is on the clock everywhere it must be', async () => {
  const root = path.join(__dirname, '..', '..', '..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  assert.ok(read('jobs.toml').includes('[functions."packing-run-scheduled"]\n  schedule = "7,22 16 * * *"'));
  assert.ok(read('wrangler.toml').includes('"7,22 16 * * *",'));
  const { ENABLED_JOBS } = await import(path.join(root, 'worker', 'scheduled-jobs.mjs'));
  assert.ok(ENABLED_JOBS.has('packing-run-scheduled'));
  assert.equal(handler.length, 0, 'the Worker passes a context as second argument; it must not be taken for anything');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { _test: A } = require('../admin-author-fill');

function fakeDb(rows) {
  return { from() {
    const f = []; let patch = null;
    const api = {
      select() { return api; }, update(p) { patch = p; return api; },
      in(k, v) { f.push((r) => v.includes(r[k])); return api; },
      is(k) { f.push((r) => r[k] === null); return api; },
      eq(k, v) { f.push((r) => r[k] === v); return api; },
      then(res, rej) { const hit = rows.filter((r) => f.every((x) => x(r))); const data = hit.map((r) => ({ ...r })); if (patch) hit.forEach((r) => Object.assign(r, patch)); return Promise.resolve({ data, error: null }).then(res, rej); },
    };
    return api;
  } };
}
const call = async (rows, body) => JSON.parse((await A.handle({ httpMethod: 'POST', body: JSON.stringify(body) }, { skipAuth: true, db: fakeDb(rows) })).body);

test('fills blanks and placeholders, never replaces a real author', async () => {
  const rows = [{ slug: 'a', author: '' }, { slug: 'b', author: null }, { slug: 'c', author: 'Various' }, { slug: 'd', author: 'Real Person' }];
  const r = await call(rows, { items: ['a', 'b', 'c', 'd', 'zz'].map((slug) => ({ slug, author: 'New Name' })) });
  assert.deepEqual(rows.map((x) => x.author), ['New Name', 'New Name', 'New Name', 'Real Person']);
  assert.equal(r.written, 3);
  assert.deepEqual(r.skipped.map((s) => s.reason).sort(), ['already has an author', 'not found']);
});

test('a dry run writes nothing; undo clears only what was filled', async () => {
  const rows = [{ slug: 'a', author: '' }];
  await call(rows, { dry_run: true, items: [{ slug: 'a', author: 'New Name' }] });
  assert.equal(rows[0].author, '');
  const done = [{ slug: 'a', author: 'New Name' }, { slug: 'b', author: 'Edited By Hand' }];
  const r = await call(done, { undo: true, items: [{ slug: 'a', author: 'New Name' }, { slug: 'b', author: 'New Name' }] });
  assert.deepEqual(done.map((x) => x.author), ['', 'Edited By Hand']);
  assert.equal(r.written, 1);
});

test('refuses names that are not names', () => {
  for (const author of ['', 'Ink & Chai', 'Various', '<b>x</b>', 'www.x.com', 'Wu Cheng\ufffden', ' Asha']) assert.ok(A.problem({ slug: 'a', author }), author);
  assert.equal(A.problem({ slug: 'a', author: 'Jawaharlal Nehru, Madhav Khosla (ed.)' }), null);
});

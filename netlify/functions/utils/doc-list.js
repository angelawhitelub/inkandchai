'use strict';

/**
 * A small list the admin edits one entry at a time (country blocks, product
 * redirects). It lives in the DOC_STORE Durable Object, because saving several
 * entries in a row is the normal use and KV can read back a list up to 60 s old:
 * the second save would undo the first. Every save is mirrored to KV
 * (`catalog:<key>`), which pages and checkout read. No SQL migration.
 *
 * `shape(doc)` turns the stored document into clean items.
 * `mirror: false` skips the KV copy, for a list always read at the source (payment links).
 */
let blobs = null;
try { blobs = require('@netlify/blobs'); } catch { blobs = null; }
const getStore = (name) => {
  if (!blobs || typeof blobs.getStore !== 'function') throw new Error('Blob store is not available');
  return blobs.getStore(name);
};
const bindings = require('../../../worker/shims/runtime-bindings');

const STORE = 'catalog';

async function stubCall(stub, body) {
  const res = await stub.fetch('https://doc-store.internal/', { method: 'POST', body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409) return { conflict: true };
  if (!res.ok) throw new Error(`doc store: HTTP ${res.status}`);
  return data;
}

function docList(key, shape, { mirror = true } = {}) {
  const stub = () => {
    const ns = bindings.get('DOC_STORE');
    return ns ? ns.get(ns.idFromName(key)) : null;
  };
  /** The copy product pages and checkout read. */
  const readMirror = async () => shape(await getStore(STORE).get(key, { type: 'json' }));
  /** The list as last saved. Without the binding (tests) it is the KV copy. */
  async function readDoc() {
    const s = stub();
    if (!s) return { items: await readMirror(), rev: null };
    const { value, rev } = await stubCall(s, { op: 'get' });
    return { items: shape(value), rev };
  }
  /** change(items) returns the new items; run again on the newer list if someone saved in between. */
  async function update(change) {
    for (let attempt = 1; ; attempt += 1) {
      const { items, rev } = await readDoc();
      const doc = { items: await change(items), updated_at: new Date().toISOString() };
      if (rev !== null) {
        const r = await stubCall(stub(), { op: 'put', value: doc, ifRev: rev });
        if (r.conflict) {
          if (attempt >= 8) throw new Error('The list changed while saving. Please try again.');
          await new Promise((r) => setTimeout(r, Math.random() * 60 * attempt));     // not all at once again
          continue;
        }
      }
      if (mirror || rev === null) await getStore(STORE).setJSON(key, doc);
      return doc.items;
    }
  }
  return { readMirror, readList: async () => (await readDoc()).items, update };
}

module.exports = { docList };

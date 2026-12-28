/**
 * Is this delivery address missing, too short, or fake-looking? Learnt from
 * the addresses of orders we actually delivered (owner, 9 Dec 2026: "implement
 * address checking via the existing delivered orders addresses to create a
 * smarter program to catch potential fake addresses or missing addresses").
 *
 * Measured on 20,371 delivered and 3,168 RTO orders (9 Dec; RTO rate 13.5%):
 *   missing  no house/street at all (utils/address-thin)       RTO 49%
 *   short    one locality word, no house number ("Kharadi,
 *            Pune, Maharashtra, 411014")                         RTO 37%
 *   fake     no number and every word made up: never seen in a
 *            delivered address and unlike any (letter-trigram
 *            model), or keyboard mash ("Jdhfhdjdidjjdhdud")       RTO 67%, rare
 * Not used: pincode vs state (typos, not fakes); two-word addresses (28%,
 * too many real ones).
 *
 * The model is built from delivered addresses (buildModel) and kept in KV by
 * address-ask-scheduled, rebuilt daily. Without a model only missing/short
 * are judged.
 */
'use strict';

const { thinAddress } = require('./address-thin');

const words = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
const LATIN = /^[a-z]+$/;
const MASH = /(qwe|asd|zxc|sdf|xcv|jkl|hjk|fgh|dfg|cvb|bnm|uio|yui|tyu|rty|ghj|wer)/;
const ALPHA = 27;
const MIN_TYPED = 5;
const GIBBERISH_SCORE = -3.6;   // mean log P(letter | previous two) below this: unlike any delivered address

/** Letter-trigram counts and the vocabulary of delivered addresses. */
function buildModel(addresses) {
  const tri = {};
  const bi = {};
  const seen = new Map();
  const pinCount = new Map();   // pincode -> [delivered, of them short] (utils/cod-weak-address)
  const { weakAddress } = require('./cod-weak-address');
  let n = 0;
  for (const a of addresses) {
    const ws = new Set(words(a));
    if (!ws.size) continue;
    n += 1;
    const pin = (String(a || '').match(/\b\d{6}\b/g) || []).pop();
    if (pin) {
      const c = pinCount.get(pin) || [0, 0];
      c[0] += 1;
      if (weakAddress(a)) c[1] += 1;
      pinCount.set(pin, c);
    }
    for (const w of ws) {
      seen.set(w, (seen.get(w) || 0) + 1);
      if (!LATIN.test(w)) continue;
      const s = `^${w}$`;
      for (let i = 0; i < s.length - 2; i++) {
        const t = s.slice(i, i + 3); const b = s.slice(i, i + 2);
        tri[t] = (tri[t] || 0) + 1; bi[b] = (bi[b] || 0) + 1;
      }
    }
  }
  // Words two or more delivered addresses used: real places and landmarks.
  const vocab = [...seen.entries()].filter(([, c]) => c >= 2).map(([w]) => w);
  // Only pincodes with 3+ deliveries are judged; the rest stay out (smaller).
  const pins = {};
  for (const [pin, c] of pinCount) if (c[0] >= 3) pins[pin] = c;
  return { v: 1, built_at: new Date().toISOString(), addresses: n, tri, bi, vocab, pins };
}

function prepare(model) {
  if (!model || !model.tri) return null;
  if (!model._vocab) Object.defineProperty(model, '_vocab', { value: new Set(model.vocab || []), enumerable: false });
  return model;
}

function wordScore(model, w) {
  const s = `^${w}$`;
  let lp = 0; let n = 0;
  for (let i = 0; i < s.length - 2; i++) {
    lp += Math.log(((model.tri[s.slice(i, i + 3)] || 0) + 0.1) / ((model.bi[s.slice(i, i + 2)] || 0) + 0.1 * ALPHA));
    n += 1;
  }
  return n ? lp / n : 0;
}

/** Words of the address part (not city/state/pincode) that look made up. */
function gibberishWords(model, left) {
  const m = prepare(model);
  if (!m) return [];
  return words(left).filter((w) => LATIN.test(w) && w.length >= 3 && !m._vocab.has(w)
    && (wordScore(m, w) < GIBBERISH_SCORE || MASH.test(w)));
}

/**
 * @returns {{ risk: null|'missing'|'short'|'fake', why: string, left: string, tiny?: true }}
 *   tiny = 'short' because the whole typed address is under MIN_TYPED characters
 */
function addressRisk(address, model) {
  const t = thinAddress(address);
  if (t.thin) return { risk: 'missing', why: 'no house, street or area -- only the city / state / pincode', left: '' };
  // "92, Pulwama, Jammu & Kashmir, 192123": only a house number. XpressBees
  // refuses any address under 5 characters (10 orders, 9 Dec 2026).
  if (t.typed.replace(/[\s,.-]+$/, '').length < MIN_TYPED) {
    return { risk: 'short', why: `only "${t.typed}" -- the courier refuses an address under ${MIN_TYPED} characters`, left: t.left, tiny: true };
  }
  const content = words(t.left);
  // Fake: no number, and EVERY word is made up. Rare real place names are
  // unlike delivered ones too, so one odd word next to real ones is not enough
  // (that rule flagged 27 delivered for 47 RTO; this one 1 for 10).
  const gib = /\d/.test(t.left) ? [] : gibberishWords(model, t.left);
  if (gib.length && gib.length === content.length) {
    return { risk: 'fake', why: `looks made up ("${gib.slice(0, 3).join('", "')}" never appears in a delivered address)`, left: t.left };
  }
  if (content.length <= 1 && !/\d/.test(t.left)) {
    return { risk: 'short', why: `only "${t.left}" -- no house number, street or landmark`, left: t.left };
  }
  return { risk: null, why: '', left: t.left };
}

/** Same address however it was typed: for "delivered here before". */
function addressKey(address) { return words(address).join(' '); }

module.exports = { addressRisk, buildModel, gibberishWords, addressKey, words };

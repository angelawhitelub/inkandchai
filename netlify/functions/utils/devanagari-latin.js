'use strict';
/**
 * Devanagari → plain Latin letters, for courier labels.
 *
 * Courier APIs and label printers take ASCII only, and the address cleaner used
 * to delete every non-ASCII character. A Hindi address then became an empty
 * line: IC-CW-20261128-3G3E5 ("लखोटे का चौक … बीकानेर") failed XpressBees with
 * "Consignee Address is required" (3 Dec 2026). A delivery boy reads
 * "lakhote ka chauk bikaner" fine; he cannot read nothing.
 *
 * Simple and readable, not scholarly: no diacritics, and the inherent "a" is
 * dropped at the end of a word ("बीकानेर" → "bikaner", not "bikanera").
 */

const VOWELS = { 'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'i', 'उ': 'u', 'ऊ': 'u', 'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au', 'ऑ': 'o', 'ऍ': 'e' };
const SIGNS = { 'ा': 'a', 'ि': 'i', 'ी': 'i', 'ु': 'u', 'ू': 'u', 'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ॉ': 'o', 'ॅ': 'e' };
const CONS = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'n',
  'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
  'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
  'य': 'y', 'र': 'r', 'ल': 'l', 'ळ': 'l', 'व': 'v',
  'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h',
  'क़': 'q', 'ख़': 'kh', 'ग़': 'g', 'ज़': 'z', 'ड़': 'r', 'ढ़': 'rh', 'फ़': 'f', 'य़': 'y',
};
const NUKTA = '़';
const VIRAMA = '्';
const MARKS = { 'ं': 'n', 'ँ': 'n', 'ः': 'h', '।': '.', '॥': '.' };
const DIGITS = '०१२३४५६७८९';

const hasDevanagari = (s) => /[ऀ-ॿ]/.test(String(s || ''));

function transliterate(input) {
  const s = String(input || '').normalize('NFC');
  if (!hasDevanagari(s)) return s;
  let out = '';
  const chars = [...s];
  for (let i = 0; i < chars.length; i += 1) {
    let c = chars[i];
    if (chars[i + 1] === NUKTA && CONS[c + NUKTA]) { c += NUKTA; i += 1; }
    if (CONS[c]) {
      out += CONS[c];
      const next = chars[i + 1];
      if (next === VIRAMA) { i += 1; continue; }
      if (SIGNS[next]) { out += SIGNS[next]; i += 1; continue; }
      // Inherent "a", unless the word ends here.
      const endsWord = !next || !/[ऀ-ॿ]/.test(next) || MARKS[next] === '.';
      if (!endsWord) out += 'a';
      continue;
    }
    if (VOWELS[c]) { out += VOWELS[c]; continue; }
    if (SIGNS[c]) { out += SIGNS[c]; continue; }
    if (MARKS[c] !== undefined) { out += MARKS[c]; continue; }
    const d = DIGITS.indexOf(c);
    if (d >= 0) { out += String(d); continue; }
    if (c === NUKTA || c === VIRAMA) continue;
    out += c;
  }
  return out;
}

module.exports = { transliterate, hasDevanagari };

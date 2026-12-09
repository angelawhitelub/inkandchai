/**
 * XpressBees weight slab by how many books are in the parcel (owner, 9 Dec 2026):
 *
 *   1 book     -> Surface Xpressbees 0.5 K.G   (courier id 1, as before)
 *   2-3 books  -> Xpressbees 1 K.G             (courier id 12298)
 *   4+ books   -> Xpressbees 5 K.G             (courier id 3)
 *
 * Books are counted as copies (qty), and a set/combo counts its books:
 * "Combo of 2", "Set of 4", "Collection of 10 Books", "16 Books Combo".
 *
 * Courier ids are the API's and the panel's (same numbers), read from a live
 * serviceability answer on 9 Dec: 1=Surface 0.5, 12298=1 K.G, 2=2 K.G,
 * 3=5 K.G, 4=10 K.G, 6=Air 0.5.
 */

const SLABS = [
  { min: 4, courier_id: '3', name: 'Xpressbees 5 K.G', grams: 5000 },
  { min: 2, courier_id: '12298', name: 'Xpressbees 1 K.G', grams: 1000 },
  { min: 0, courier_id: '1', name: 'Surface Xpressbees 0.5 K.G', grams: 400 },
];
const DEFAULT_ID = '1';

function booksInTitle(title) {
  const t = String(title || '');
  const m = t.match(/\b(?:combo|set|collection|pack|box)\s+of\s+(\d{1,2})\b/i)
    || t.match(/\b(\d{1,2})\s+books?\b/i);
  const n = m ? parseInt(m[1], 10) : 1;
  return n >= 1 && n <= 50 ? n : 1;
}

/** Copies in the parcel, sets counted by their books. */
function bookCount(items) {
  let n = 0;
  for (const i of items || []) {
    if (!i) continue;
    const qty = Math.max(1, Number(i.qty || i.quantity || 1) || 1);
    n += qty * booksInTitle(i.title || i.name);
  }
  return n;
}

function slabFor(count) {
  return SLABS.find((s) => count >= s.min) || SLABS[SLABS.length - 1];
}

/**
 * The quote to book: the slab's own service, else the cheapest heavier
 * non-Air XpressBees service. null when none is serviceable.
 */
function pickSlabQuote(quotes, slab) {
  const usable = (quotes || []).filter((q) => q && (q.id || q.id === 0));
  const exact = usable.find((q) => String(q.id) === slab.courier_id);
  if (exact) return exact;
  if (slab.courier_id === DEFAULT_ID) return null;
  const heavier = usable.filter((q) => !/\bair\b/i.test(String(q.name || '')) && Number(q.min_weight) >= slab.grams);
  heavier.sort((a, b) => (Number(a.total_charges) || Infinity) - (Number(b.total_charges) || Infinity));
  return heavier[0] || null;
}

module.exports = { SLABS, DEFAULT_ID, booksInTitle, bookCount, slabFor, pickSlabQuote };

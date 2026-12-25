/**
 * "Thin" delivery addresses: nothing a courier can find a door with -- only
 * the city, district, state and pincode, e.g.
 *   "New Delhi 110062, Delhi, South Delhi, Delhi, 110062"
 * Owner, 9 Dec 2026: such orders "should be auto confirmed from the customer
 * and auto cancelled if they dont respond in a specific time frame by
 * providing complete address" (utils/address-ask).
 *
 * Deliberately strict, because it can end in a cancellation: an address is
 * thin only when, after taking out the pincode, the state, the city and
 * district words the customer typed in the city/state fields, India, and
 * filler ("near", "home", "address", "same"), there is no word of 3+ letters
 * and no number left. "Sangam Vihar, South Delhi, Delhi, 110062" (a locality,
 * no house number) is NOT thin -- villages often have no house number.
 *
 * Checkout saves the address as [address, city, state, pincode].join(', '),
 * so the last parts are the city/state/pincode fields.
 */
'use strict';

const STATES = [
  'andhra pradesh', 'arunachal pradesh', 'assam', 'bihar', 'chhattisgarh', 'chattisgarh', 'goa', 'gujarat', 'haryana',
  'himachal pradesh', 'jharkhand', 'karnataka', 'kerala', 'madhya pradesh', 'maharashtra', 'manipur', 'meghalaya',
  'mizoram', 'nagaland', 'odisha', 'orissa', 'punjab', 'rajasthan', 'sikkim', 'tamil nadu', 'tamilnadu', 'telangana',
  'tripura', 'uttar pradesh', 'uttarakhand', 'uttaranchal', 'west bengal', 'andaman and nicobar islands', 'andaman',
  'nicobar', 'chandigarh', 'dadra and nagar haveli', 'daman and diu', 'delhi', 'nct of delhi', 'jammu and kashmir',
  'jammu', 'kashmir', 'ladakh', 'lakshadweep', 'puducherry', 'pondicherry', 'up', 'mp', 'hp', 'wb', 'uk', 'jk', 'tn', 'ap', 'nct',
];
// Words that carry no location on their own.
const FILLER = new Set([
  'india', 'bharat', 'near', 'nr', 'opp', 'opposite', 'behind', 'home', 'house', 'address', 'addr', 'my', 'the', 'of', 'and', 'na', 'nil', 'none',
  'same', 'above', 'as', 'city', 'district', 'dist', 'distt', 'dt', 'state', 'pin', 'pincode', 'code', 'zip', 'post', 'po', 'new', 'old', 'north',
  'south', 'east', 'west', 'central', 'centre', 'center', 'urban', 'rural', 'nagar', 'town', 'village', 'vill', 'vpo', 'tehsil', 'teh', 'block',
  'delivery', 'deliver', 'please', 'pls', 'call', 'me', 'at', 'to', 'in', 'from', 'here', 'there', 'location', 'area', 'local', 'xyz', 'abc', 'test',
]);

// NFKC turns styled letters (bold/italic maths letters) into plain ones; any script counts.
const words = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
const STATE_SET = new Set(STATES);
const isState = (part) => STATE_SET.has(words(part).join(' '));

/**
 * @returns {{ thin: boolean, left: string }} left = what is left after taking
 *   out the place names (empty when thin).
 */
function thinAddress(address) {
  const text = String(address || '').replace(/\s+/g, ' ').trim();
  if (!text) return { thin: true, left: '', typed: '' };
  const parts = text.split(',').map((p) => p.trim()).filter(Boolean);
  // [address..., city, state, pincode]: the tail fields name the place.
  const tail = [];
  if (parts.length && /^\d{6}$/.test(parts[parts.length - 1].replace(/\s/g, ''))) {
    parts.pop();
    tail.push(...parts.splice(Math.max(1, parts.length - 2)));
    // A locality typed into the state box ("howrah, ekshara bara masjid") is
    // address, not place: the state field must actually name a state.
    if (tail.length === 2 && !isState(tail[1])) parts.push(tail.pop());
    // Likewise in the city box ("480,Near gov high school saili kullian
    // pathankot,Punjab"): no city name runs to four words.
    if (words(tail[0]).length >= 4) parts.push(tail.shift());
  }
  const place = new Set(tail.flatMap(words));
  let rest = ` ${words(parts.join(' ')).join(' ')} `;
  for (const st of STATES) while (rest.includes(` ${st} `)) rest = rest.replace(` ${st} `, ' ');
  const left = words(rest).filter((w) => !place.has(w) && !FILLER.has(w) && !/^\d{6}$/.test(w));
  const meaningful = left.filter((w) => /\d/.test(w) || w.length >= 3 || /[^\x00-\x7f]/.test(w));
  // typed = the address field itself, without the city/state/pincode fields.
  return { thin: meaningful.length === 0, left: meaningful.join(' '), typed: parts.join(', ') };
}

module.exports = { thinAddress, words, FILLER };

const test = require('node:test');
const assert = require('node:assert');
const { parseAddress, normalizeIndianPhone } = require('./np-normalize');

// Regression: a two-segment address had BOTH segments popped as city + state,
// leaving the street line empty. NimbusPost then rejected the push with
// "address is required" — the two failures on 2026-08-05 were IC-20260804-0DZEU
// and IC-20260709-30TNL, both two-segment addresses.
test('a two-segment address keeps both segments as the street line', () => {
  const a = parseAddress('House No A-68 Type 2 Moti Bagh 1 ,\nNear Kendriya Bhandar Pin code 110021');
  assert.equal(a.address, 'House No A-68 Type 2 Moti Bagh 1, Near Kendriya Bhandar');
  assert.equal(a.pincode, '110021');
  // city/state stay blank on purpose — enrichAddress fills them from the
  // pincode, which is authoritative, instead of guessing from the text.
  assert.equal(a.city, '');
  assert.equal(a.state, '');
});

test('a two-segment address ending in a city does not lose the street', () => {
  const a = parseAddress('Mayurinagar miyapur apj abdulkalam park, Hyderabad, 123456');
  assert.equal(a.address, 'Mayurinagar miyapur apj abdulkalam park, Hyderabad');
  assert.equal(a.pincode, '123456');
});

test('a well-formed address still splits into street / city / state', () => {
  const a = parseAddress('Kazi galli near national school naldurg tq tuljapur dist osmanabad, Osmanabad, Maharashtra, 413602');
  assert.equal(a.address, 'Kazi galli near national school naldurg tq tuljapur dist osmanabad');
  assert.equal(a.city, 'Osmanabad');
  assert.equal(a.state, 'Maharashtra');
  assert.equal(a.pincode, '413602');
});

test('a long address keeps every street segment', () => {
  const a = parseAddress('Plot 417, TNGO Colony, Near MyHome, Gachibowli, K.V.Rangareddy, Telangana, 500032');
  assert.equal(a.address, 'Plot 417, TNGO Colony, Near MyHome, Gachibowli');
  assert.equal(a.city, 'K.V.Rangareddy');
  assert.equal(a.state, 'Telangana');
});

test('a comma-less address is kept whole', () => {
  const a = parseAddress('Flat 3B Sunrise Apartments MG Road Bangalore 560001');
  assert.equal(a.address, 'Flat 3B Sunrise Apartments MG Road Bangalore');
  assert.equal(a.pincode, '560001');
});

test('any address carrying real text keeps a street line', () => {
  for (const raw of ['Delhi, Delhi, 110001', 'Osmanabad, Maharashtra', 'Sector 62, Noida, 201301']) {
    assert.ok(parseAddress(raw).address.trim(), `blank street line for "${raw}"`);
  }
});

test('a bare pincode yields no street line, so the push fails loudly', () => {
  // buildPayload turns this into "no street line" rather than letting
  // NimbusPost answer with its opaque "address is required".
  assert.equal(parseAddress('110001').address.trim(), '');
});

test('phones survive country codes and trunk zeros', () => {
  assert.equal(normalizeIndianPhone('+919871518571'), '9871518571');
  assert.equal(normalizeIndianPhone('09871518571'), '9871518571');
  assert.equal(normalizeIndianPhone('9871518571'), '9871518571');
  assert.equal(normalizeIndianPhone('+91 98715 18571'), '9871518571');
  assert.equal(normalizeIndianPhone('12345'), '');
});

test('two pincodes in different states: the one in the named state wins', () => {
  // IC-20260905-U8RZQ, verbatim. The first-match parser sent this to 561202
  // (Karnataka); the parcel went to the wrong state and came back RTO.
  const a = parseAddress('Tower 56, floor 12, Flat 02, Future Tower, (561202), Amanora Park Town, Hadapsar, Pune, Maharashtra, 411028');
  assert.equal(a.pincode, '411028');
  assert.equal(a.city, 'Pune');
  assert.equal(a.state, 'Maharashtra');
  assert.equal(a.pincodeProblem, '');
  // IC-20260630-SSCUT: here the FIRST code is the junk one (396580 is Gujarat).
  assert.equal(parseAddress('396580, Varanasi Rd, Mirzapur, Uttar Pradesh, 231305').pincode, '231305');
});

test('two pincodes in the SAME state: refuse to guess, and say why', () => {
  // IC-CW-20260918-PL08Q. Lokhandwala is 400053; the pincode field's 400005
  // is Colaba. "Take the last" would have misrouted this one, "take the
  // first" misrouted U8RZQ -- so neither rule is safe and none is applied.
  const a = parseAddress('1101/2, A wing, Highland Park housing society, Lion Sol Marg, Lokhandwala Complex, Andheri West, Mumbai 400053, Mumbai, Maharashtra, 400005');
  assert.equal(a.pincode, '');
  assert.match(a.pincodeProblem, /400053/);
  assert.match(a.pincodeProblem, /400005/);
  assert.match(a.pincodeProblem, /Correct the address/);
});

test('two pincodes and no state named: refuse', () => {
  const a = parseAddress('Flat 3, 110085 Rohini, near 110034 metro');
  assert.equal(a.pincode, '');
  assert.match(a.pincodeProblem, /no state is named/);
});

test('a flat or house number that is no pincode at all is ignored', () => {
  // IC-20260811-RQIL6 was booked to 260187 -- the flat number. No such
  // pincode exists; the field's 201009 is the only real one.
  assert.equal(parseAddress('flat no 260187, tower v, 14th avenue, gaur city 2, Ghaziabad, Uttar Pradesh, 201009').pincode, '201009');
  // IC-20260730-1U94S: 400000 is not a pincode either.
  const a = parseAddress('Room 4, 400000 building, Ghatkopar, Mumbai, Maharashtra 400080, Mumbai, Maharashtra, 400000');
  assert.equal(a.pincode, '400080');
  assert.equal(a.pincodeProblem, '');
});

test('two REAL pincodes in one state are still refused, flat numbers or not', () => {
  const a = parseAddress('Flat 260187, Lokhandwala, Mumbai 400053, Mumbai, Maharashtra, 400005');
  assert.equal(a.pincode, '');
  assert.match(a.pincodeProblem, /2 different pincodes \(400053, 400005\)/);
  assert.doesNotMatch(a.pincodeProblem, /260187/);
});

test('the same digits in the street line survive when the pincode is cut out', () => {
  const a = parseAddress('Plot 411028, Sector 5, Pune, Maharashtra, 411028');
  assert.equal(a.pincode, '411028');
  assert.match(a.address, /Plot 411028/);
  assert.equal(a.state, 'Maharashtra');
});

test('a single pincode anywhere is still found', () => {
  assert.equal(parseAddress('House No A-68 , Near Kendriya Bhandar Pin code 110021').pincode, '110021');
  assert.equal(parseAddress('Flat 3 Sector 9 Rohini Delhi 110085 near metro').pincode, '110085');
  assert.equal(parseAddress('House No A-68 , Near Kendriya Bhandar Pin code 110021').pincodeProblem, '');
});

// 24 Dec 2026: orders sat unshipped because the line typed after the pincode
// was read as the state ("State must not contain digits"). Made-up addresses.
test('lines after the pincode join the street; city and state stay right', () => {
  const a = parseAddress('12 Example Lane, Test Nagar, Pune, Maharashtra, 411001\nSAMPLE BUILDING 3RD FLOOR');
  assert.deepEqual([a.address, a.city, a.state, a.pincode], ['12 Example Lane, Test Nagar, SAMPLE BUILDING 3RD FLOOR', 'Pune', 'Maharashtra', '411001']);
  const b = parseAddress('Flat 1, Tower 2 , Sample Heights, Pune, Maharashtra, 411001\nSecond number: 9000000000');
  assert.deepEqual([b.address, b.city, b.state], ['Flat 1, Tower 2, Sample Heights, Second number: 9000000000', 'Pune', 'Maharashtra']);
  const c = parseAddress('Sample House, Pune, Maharashtra - 411001\n');
  assert.deepEqual([c.address, c.city, c.pincode], ['Sample House', 'Pune', '411001']);
});

test('a pincode typed with a gap at the end is read; other number groups are left alone', () => {
  const a = parseAddress('5 Sample Nagar, Example Road, Akola - 444 004');
  assert.equal(a.pincode, '444004');
  assert.doesNotMatch(a.address, /444/);
  assert.equal(parseAddress('Flat 444 004, Sample Nagar, Akola').pincode, '');          // not at the end
  assert.equal(parseAddress('5 Sample Nagar, call 9811 444 004').pincode, '');           // a phone number
  assert.equal(parseAddress('Flat 444 004, Pune, Maharashtra, 411001').pincode, '411001');
  assert.equal(parseAddress('5 Sample Nagar, Akola - 100 000').pincode, '');             // no such pincode
});

// 25 Dec 2026: XpressBees was sent a street of only the house number and
// answered "must be at least 5 characters" to an address that is longer. Made-up addresses.
test('a two-character street gets the rest of the typed address back', async (t) => {
  const { enrichAddress } = require('./np-normalize');
  const { buildOrder } = require('../xpressbees-ship');
  const { classifyXbError } = require('./xpressbees-errors');
  const districts = { 411001: ['Pune', 'Maharashtra'], 110001: ['South Delhi', 'Delhi'], 400703: ['Thane', 'Maharashtra'], 305415: ['Ajmer', 'Rajasthan'] };
  t.mock.method(global, 'fetch', async (u) => {
    const d = districts[String(u).slice(-6)];
    return { json: async () => [d ? { Status: 'Success', PostOffice: [{ District: d[0], State: d[1] }] } : { Status: 'Error' }] };
  });
  const split = async (x) => { const a = await enrichAddress(parseAddress(x)); return [a.address, a.city, a.state]; };
  assert.deepEqual(await split('14, Clock Tower Pune, Maharashtra, 411001'), ['14, Clock Tower Pune', 'Pune', 'Maharashtra']);
  // Only a city there: nothing to add, and a parcel to "8, South Delhi" would come back.
  assert.deepEqual(await split('8, South Delhi, Delhi, 110001'), ['8', 'South Delhi', 'Delhi']);
  assert.deepEqual(await split('12, Navi Mumbai, Maharashtra, 400703'), ['12', 'Navi Mumbai', 'Maharashtra']);
  assert.deepEqual(await split('11/2 Mill Road, Ajmer, Rajasthan, 305415'), ['11/2 Mill Road', 'Ajmer', 'Rajasthan']);

  const order = (customer_address) => ({ id: 'x', razorpay_order_id: 'IC-TEST-1', status: 'paid', razorpay_payment_id: 'pay_1', amount_paise: 52200,
    customer_name: 'Test Name', customer_phone: '9000000001', customer_address, cart_items: [{ title: 'Book', qty: 1, price: 522 }] });
  const { payload } = await buildOrder(order('14, Clock Tower Pune, Maharashtra, 411001'));
  assert.equal(payload.consignee.address, '14, Clock Tower Pune');
  assert.equal(payload.consignee.city, 'Pune');
  const err = await buildOrder(order('8, South Delhi, Delhi, 110001')).then(() => null, (e) => e);
  assert.match(err.message, /only "8" before the city \(South Delhi\), with no street or area/);
  assert.equal(classifyXbError(err.message).kind, 'address');

  // A price check saved by older code must not be booked after a fix.
  const { quoteSig, buildRules } = require('../xpressbees-ship');
  for (const part of ['MIN_STREET', 'cityHoldsStreet', 'collectable_amount']) assert.ok(buildRules().includes(part), part);
  assert.match(String(quoteSig), /buildRules\(\)/);
  assert.equal(quoteSig(order('a'), ''), quoteSig(order('a'), ''));
  assert.notEqual(quoteSig(order('a'), ''), quoteSig(order('b'), ''));
});

test('street text split off as the state goes back; the pincode gives city and state', async (t) => {
  const { isStateName } = require('./pincode-state');
  const { enrichAddress } = require('./np-normalize');
  for (const ok of ['Assam', 'Tamil Nadu', 'Jammu & Kashmir', 'Jammu and Kashmir', 'New Delhi', 'maharashtra ']) assert.equal(isStateName(ok), true, ok);
  for (const no of ['MH', 'Udgir', 'India.', '9000000000', 'Near Sample Bank Assam', '', 'House No : 7']) assert.equal(isStateName(no), false, no);
  const places = { 413512: ['Latur', 'Maharashtra'], 500001: ['Hyderabad', 'Telangana'], 411071: ['Pune', 'Maharashtra'], 600042: ['Chennai', 'Tamil Nadu'] };
  let calls = 0;
  const real = global.fetch; t.after(() => { global.fetch = real; });
  global.fetch = async (url) => { calls++; const p = places[String(url).slice(-6)]; return { json: async () => (p ? [{ Status: 'Success', PostOffice: [{ District: p[0], State: p[1] }] }] : [{ Status: 'Error' }]) }; };
  const read = async (a) => { const x = await enrichAddress(parseAddress(a)); return [x.address, x.city, x.state, x.pincode]; };
  assert.deepEqual(await read('7, Latur, Maharashtra, 413512, Block C, Sample Nagar, Udgir'), ['7, Latur, Maharashtra, Block C, Sample Nagar, Udgir', 'Latur', 'Maharashtra', '413512']);
  assert.deepEqual(await read('Example road ( Hyderabad , Telangana ) Sample Colony, House No : 1-2 (First floor), Pincode : 500001'),
    ['Example road ( Hyderabad, Telangana ) Sample Colony, House No : 1-2 (First floor)', 'Hyderabad', 'Telangana', '500001']);
  assert.deepEqual(await read('5 Sample Lane, Pune City, MH, 411071'), ['5 Sample Lane', 'Pune City', 'Maharashtra', '411071']);
  assert.deepEqual(await read('20 Example Road, 2nd floor, Chennai - 600042, Tamil Nadu, India.'), ['20 Example Road, 2nd floor', 'Chennai', 'Tamil Nadu', '600042']);
  // A normal address asks nobody; an unknown pincode leaves the address as typed.
  const before = calls;
  assert.deepEqual(await read('B-12 Sector 5, Noida, Uttar Pradesh, 201301'), ['B-12 Sector 5', 'Noida', 'Uttar Pradesh', '201301']);
  assert.equal(calls, before);
  assert.deepEqual((await read('House 3, Sampleville, Near Bank, 788724')).slice(1, 3), ['Sampleville', 'Near Bank']);
});

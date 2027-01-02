/**
 * Does the pincode fit the address (utils/pincode-match, address-check)?
 * Owner, 2 Jan 2027: many customers enter a wrong pincode at checkout.
 * All addresses are invented.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const pm = require('./pincode-match');
const { _handle } = require('../address-check');

const office = (n, p, d, s, b = '') => ({ n, p, d, s, b });
// What India Post answers, cut down to the offices the cases need.
const PINS = {
  400018: [office('Century Mill', '400018', 'Mumbai', 'Maharashtra'), office('Worli Naka', '400018', 'Mumbai', 'Maharashtra')],
  400083: [office('Kannamwar Nagar', '400083', 'Mumbai', 'Maharashtra'), office('Tagore Nagar', '400083', 'Mumbai', 'Maharashtra')],
  400079: [office('Vikhroli', '400079', 'Mumbai', 'Maharashtra')],
  380001: [office('Gandhi Road(Ahmedabad)', '380001', 'Ahmedabad', 'Gujarat')],
  380055: [office('Juhapura', '380055', 'Ahmedabad', 'Gujarat')],
  382001: [office('Gandhinagar Sector 6', '382001', 'Gandhi Nagar', 'Gujarat')],
  302017: [office('Malviya Nagar (Jaipur)', '302017', 'Jaipur', 'Rajasthan')],
  560001: [office('Bangalore G.P.O.', '560001', 'Bangalore', 'Karnataka')],
  201301: [office('Noida', '201301', 'Gautam Buddha Nagar', 'Uttar Pradesh')],
  500032: [office('Gachibowli', '500032', 'K.V.Rangareddy', 'Telangana')],
  500034: [office('Banjara Hills', '500034', 'Hyderabad', 'Telangana')],
  403001: [office('Panaji', '403001', 'North Goa', 'Goa')],
};
const NAMES = {
  'vikhroli east': [], vikhroli: PINS[400079], juhapura: PINS[380055],
  'malviya nagar': [office('Malviya Nagar', '110017', 'South Delhi', 'Delhi'), ...PINS[302017]],
  gachibowli: PINS[500032],
};
const officesOf = async (p) => PINS[p] || [];
const officesNamed = async (q) => NAMES[q] || [];
const memStore = () => { const m = new Map(); return { m, get: async (k) => m.get(k) ?? null, setJSON: async (k, v, o) => { m.set(k, v); if (o && o.ttl) m.ttl = o.ttl; }, list: async () => ({ blobs: [...m.keys()].map((key) => ({ key })) }) }; };
/** One check with a given AI answer; `asked` counts how often the AI was used. */
async function ask(q, ai, more = {}) {
  const deps = { officesOf, officesNamed, places: null, readPins: async () => null, store: memStore(), asked: 0, ...more };
  deps.ai = async (x) => { deps.asked += 1; deps.seen = x; return ai || { area: '', verdict: 'cannot_tell', where: '', pincode: '' }; };
  const r = await pm.checkPincode(q, deps);
  return { r, deps };
}

test('a place India Post lists for the pincode fits, and the AI is not needed', async () => {
  const { r, deps } = await ask({ street: '12 Sunrise Flats, near school, Juhapura', city: 'Ahmedabad', state: 'Gujarat', pincode: '380055' });
  assert.equal(r.ask, false);
  assert.equal(deps.asked, 0);
  // One letter off, and old or new city names, are still the same place.
  assert.equal((await ask({ street: 'B 4, Juhapora', pincode: '380055' })).deps.asked, 0);
  assert.equal((await ask({ street: 'Plot 3, Gachibowli, Hyderabad', pincode: '500032' })).deps.asked, 0);
  assert.equal(pm.names('Flat 7, Greater Noida', 'Gautam Buddha Nagar'), true);
  assert.equal(pm.names('9 Rose Villa, Bengaluru', 'Bangalore'), true);
});

test('the city alone, or a name found everywhere, settles nothing: the AI is asked', async () => {
  // "Gandhi Road(Ahmedabad)" and "Bangalore G.P.O." are post offices of these pincodes.
  assert.equal((await ask({ street: '5 Blue Chawl, Gandhi Chowk, Ahmedabad', pincode: '380001' })).deps.asked, 1);
  assert.equal((await ask({ street: '9 Rose Villa, MG Road, Bengaluru', pincode: '560001' })).deps.asked, 1);
});

test('a road named after another city', async () => {
  const q = { street: '12 Jaipur Road, Ahmedabad', pincode: '380001' };
  assert.equal((await ask(q, { area: 'Jaipur', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302017' })).r.ask, false);
});

test('only a city is named: the question comes without a pincode to take', async () => {
  const officesHere = async (q) => (q === 'gandhi nagar' || q === 'jaipur' ? [office('Jaipur G.P.O.', '302001', 'Jaipur', 'Rajasthan')] : []);
  const { r } = await ask({ street: '9 Rose Villa, Jaipur', pincode: '382001' }, { area: 'Jaipur', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '' }, { officesNamed: officesHere });
  assert.equal(r.ask, true);
  assert.equal(r.use, '');
});

test('the other side of the railway line is another place', async () => {
  assert.equal(pm.names('12 Lane, Borivali (W), Mumbai', 'Borivali East'), false);
  assert.equal(pm.names('12 Lane, Borivali West', 'Borivali East S.O'), false);
  for (const a of ['12 Lane, Borivali (E)', '12 Lane, Borivali', 'Borivali West side, Borivali East']) assert.equal(pm.names(a, 'Borivali East'), true, a);
  assert.equal(pm.names('Phase 1, Electronic City', 'Electronics City'), true);
});

test('another district: the AI names the place, India Post confirms it, and its pincode is offered', async () => {
  const { r, deps } = await ask({ street: 'A 14, Malviya Nagar, near temple', city: 'Gandhi Nagar', state: 'Gujarat', pincode: '382001' },
    { area: 'Malviya Nagar', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302017' });
  assert.equal(deps.asked, 1);
  assert.deepEqual({ ...r, id: '' }, { ask: true, kind: 'elsewhere', area: 'Malviya Nagar', typed: '382001', typed_place: 'Gandhi Nagar, Gujarat', where: 'Jaipur, Rajasthan', use: '302017', use_place: 'Jaipur, Rajasthan', id: '' });
  assert.match(r.id, /^[0-9a-f]{24}$/);
});

test('the same city needs a confirmed pincode', async () => {
  const q = { street: '5 Blue Chawl, Juhapura', city: 'Ahmedabad', state: 'Gujarat', pincode: '380001' };
  const good = (await ask(q, { area: 'Juhapura', verdict: 'same_city', where: 'Ahmedabad, Gujarat', pincode: '380055' })).r;
  assert.equal(good.use, '380055');
  assert.equal(good.kind, 'same_city');
  // A pincode nobody confirms is never offered, and then nothing is asked.
  const made = (await ask({ street: '5 Blue Chawl, Paldi Gam', city: 'Ahmedabad', state: 'Gujarat', pincode: '380001' }, { area: 'Paldi Gam', verdict: 'same_city', where: 'Ahmedabad, Gujarat', pincode: '380099' })).r;
  assert.equal(made.ask, false);
});

test('the AI alone never leads to a question', async () => {
  const q = { street: 'House 9, Shantipur Colony', city: 'Mumbai', state: 'Maharashtra', pincode: '400018' };
  // words that are not in the address; a place nobody knows; the pincode's own district
  assert.equal((await ask(q, { area: 'Whitefield', verdict: 'elsewhere', where: 'Bangalore, Karnataka', pincode: '560001' })).r.ask, false);
  assert.equal((await ask(q, { area: 'Shantipur Colony', verdict: 'elsewhere', where: 'Nadia, West Bengal', pincode: '' })).r.ask, false);
  assert.equal((await ask(q, { area: 'Shantipur Colony', verdict: 'elsewhere', where: 'Mumbai, Maharashtra', pincode: '400001' })).r.ask, false);
  for (const verdict of ['fits', 'cannot_tell']) assert.equal((await ask(q, { area: 'Shantipur', verdict, where: 'Pune, Maharashtra', pincode: '411001' })).r.ask, false);
  assert.equal((await ask(q, null, { ai: undefined })).r.ask, false);
});

test('a place of that name in the typed district means it fits', async () => {
  const officesHere = async (q) => (q === 'malviya nagar' ? [...PINS[302017], office('Malviya Nagar', '382016', 'Gandhi Nagar', 'Gujarat')] : []);
  const { r } = await ask({ street: 'A 14, Malviya Nagar', pincode: '382001' }, { area: 'Malviya Nagar', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302017' }, { officesNamed: officesHere });
  assert.equal(r.ask, false);
});

test('a city typed over the filled-in one counts as part of the address', async () => {
  const { r, deps } = await ask({ street: '22 Lake View, Malviya Nagar', city: 'Jaipur', state: 'Rajasthan', pincode: '400018' },
    { area: 'Jaipur', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302017' });
  assert.match(deps.seen.text, /Jaipur, Rajasthan$/);
  assert.equal(r.ask, true);
  assert.equal((await ask({ street: '22 Lake View', city: 'Mumbai', state: 'Maharashtra', pincode: '400018' })).deps.seen.text, '22 Lake View');
});

test('Goa, three letters, is a place too; a state that differs is not the same place', async () => {
  const q = { street: 'Villa 2, Panaji Church Square', city: 'Mumbai', state: 'Maharashtra', pincode: '400018' };
  assert.equal((await ask(q, { area: 'Panaji', verdict: 'elsewhere', where: 'North Goa, Goa', pincode: '403001' })).r.use, '403001');
  assert.equal((await ask(q, { area: 'Panaji', verdict: 'elsewhere', where: 'North Goa, Karnataka', pincode: '' })).r.ask, false);
});

test('our deliveries: a known place settles it, and never decides alone', async () => {
  const at = (street, pin, n) => Array.from({ length: n }, (_, i) => `${i + 1} House, ${street}, Mumbai, Maharashtra, ${pin}`);
  const places = pm.buildPlaces([...at('Tagore Chowk, Vikhroli East', '400083', 9), ...at('Worli Sea Lane', '400018', 6), ...at('MG Road', '400001', 9), '12 Rue X, Paris, France']);
  assert.match(places.g['vikhroli east'], /^9 400083:9$/);
  assert.equal(places.g.road, undefined, 'a word that names no place');
  const known = await ask({ street: '77 New Flats, Worli Sea Lane', pincode: '400018' }, null, { places });
  assert.equal(known.deps.asked, 0);
  const q = { street: '3 Star Tower, Vikhroli East', city: 'Mumbai', state: 'Maharashtra', pincode: '400018' };
  const two = await ask(q, { area: 'Vikhroli East', verdict: 'same_city', where: 'Mumbai, Maharashtra', pincode: '400083' }, { places });
  assert.equal(two.deps.seen.usual.pin, '400083', 'the AI is told what other parcels had');
  assert.equal(two.r.use, '400083');
  let named = 0;
  const quick = await ask(q, { area: 'Vikhroli East', verdict: 'same_city', where: 'Mumbai, Maharashtra', pincode: '400083' }, { places, officesNamed: async () => { named += 1; return []; } });
  assert.deepEqual([quick.r.use, named], ['400083', 0], 'two sources agree: India Post is not asked as well');
  assert.equal((await ask(q, { area: '', verdict: 'fits', where: '', pincode: '' }, { places })).r.ask, false);
  // A place seen in many regions says nothing.
  const wide = pm.buildPlaces(['110001', '226001', '302001', '400001'].flatMap((p) => at('Hanuman Tekdi', p, 2)));
  assert.equal(wide.g['hanuman tekdi'], undefined);
});

test('our deliveries: a city spread over many pincodes proves nothing, nor "Borivali" where "Borivali West" is known', () => {
  const at = (street, pin, n) => Array.from({ length: n }, (_, i) => `${pin} ${i + 1} House, ${street}, X, Y, ${pin}`);
  const indore = pm.buildPlaces(['452001', '452005', '452007', '452010', '452016'].flatMap((p) => at('Indore', p, 4)));
  assert.equal(pm.fromDeliveries('3 Star Tower, Indore', '452001', indore).known, false);
  const b = pm.buildPlaces([...at('Borivali West', '400092', 9), ...at('Borivali East', '400066', 9), ...at('Kurla Kamani', '400070', 8), ...at('Kurla Kamani', '400001', 1)]);
  assert.equal(pm.fromDeliveries('3 Star Tower, Borivali West', '400066', b).known, false);
  assert.equal(pm.fromDeliveries('3 Star Tower, Borivali East', '400066', b).known, true);
  assert.equal(pm.fromDeliveries('3 Star Tower, Borivali', '400066', b).known, true);
  // one parcel that arrived with a wrong pincode is no proof
  assert.equal(pm.fromDeliveries('3 Star Tower, Kurla Kamani', '400001', b).known, false);
});

test('no question for a place we deliver under the typed pincode too, nor with one of its smaller pincodes', async () => {
  const at = (pin, n) => Array.from({ length: n }, (_, i) => `${pin} ${i + 1} House, Tagore Chowk, Vikhroli East, Mumbai, Maharashtra, ${pin}`);
  const q = { street: '3 Star Tower, Vikhroli East', city: 'Mumbai', state: 'Maharashtra', pincode: '400018' };
  const ai = { area: 'Vikhroli East', verdict: 'same_city', where: 'Mumbai, Maharashtra', pincode: '400083' };
  const ask2 = (list) => ask(q, ai, { places: pm.buildPlaces(list) });
  assert.equal((await ask2([...at('400083', 18), ...at('400018', 1)])).r.use, '400083');
  assert.equal((await ask2([...at('400083', 18), ...at('400018', 2)])).r.ask, false);
  assert.equal((await ask2([...at('400083', 3), ...at('400079', 9)])).r.ask, false);
  // 380001 is what people in Ahmedabad type who do not know theirs: a few such parcels prove nothing.
  const main = (n) => pm.buildPlaces([...Array.from({ length: 12 }, (_, i) => `${i + 1} House, Juhapura, Ahmedabad, Gujarat, 380055`), ...Array.from({ length: n }, (_, i) => `${i + 50} House, Juhapura, Ahmedabad, Gujarat, 380001`)]);
  const j = (n) => ask({ street: '6 Blue Flats, Juhapura', pincode: '380001' }, { area: 'Juhapura', verdict: 'same_city', where: 'Ahmedabad, Gujarat', pincode: '380055' }, { places: main(n) });
  assert.equal((await j(2)).r.use, '380055');
  assert.equal((await j(6)).r.ask, false);
});

test('a place spelled differently is still found in our deliveries', async () => {
  const at = (pin, n) => Array.from({ length: n }, (_, i) => `${pin} ${i + 1} House, Hinjewadi, Pune, Maharashtra, ${pin}`);
  const more = { places: pm.buildPlaces(at('400083', 9)) };
  const { r } = await ask({ street: 'E 1301, hingewadi ph 2', pincode: '400018' }, { area: 'hingewadi ph 2', verdict: 'same_city', where: 'Mumbai, Maharashtra', pincode: '400083' }, more);
  assert.equal(r.use, '400083');
  assert.equal(pm.fromDeliveries('E 1301, hingewadi', '400083', more.places).known, false, 'the free step wants the exact name');
  // "Sarjapur" looks like "Saraspur", and "Ahmedabad" is everywhere: neither speaks against the question.
  const list = (street, pin, n) => Array.from({ length: n }, (_, i) => `${pin} ${i + 1} House, ${street}, X, Y, ${pin}`);
  const other = pm.buildPlaces([...list('Juhapuri', '560035', 20), ...['380001', '380005', '380007', '380015', '380022'].flatMap((p) => list('Ahmedabad', p, 4))]);
  const j = await ask({ street: '6 Blue Flats, Juhapura Ahmedabad', pincode: '380001' }, { area: 'Juhapura Ahmedabad', verdict: 'same_city', where: 'Ahmedabad, Gujarat', pincode: '380055' }, { places: other });
  assert.equal(j.r.use, '380055');
});

test('only a city is named and the AI guesses its head post office: not offered', async () => {
  const gpo = async (p) => (p === '302001' ? [office('Jaipur G.P.O.', '302001', 'Jaipur', 'Rajasthan')] : PINS[p] || []);
  const { r } = await ask({ street: '9 Horizon Flats, Jaipur', pincode: '382001' }, { area: 'Jaipur', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302001' }, { officesOf: gpo });
  assert.equal(r.ask, true);
  assert.equal(r.use, '');
});

test('a hospital, a road or a bank named after a place is not in that place', async () => {
  const ai = { area: 'Jaipur', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302017' };
  for (const street of ['5 Jaipur Hospital', 'Shop 4, Jaipur Delhi Highway', 'near Jaipur  Sweets', 'behind Bank of Jaipur', '8 jaipur road, opp Jaipur Hotel']) assert.equal((await ask({ street, pincode: '400018' }, ai)).r.ask, false, street);
  for (const street of ['5 Lake View, Jaipur', 'Jaipur Hospital, Jaipur']) assert.equal((await ask({ street, pincode: '400018' }, ai)).r.ask, true, street);
});

test('a main road named after a town needs our deliveries behind it', async () => {
  const q = { street: '12 Rose Flats, Juhapura Main Road, near church', city: 'Ahmedabad', state: 'Gujarat', pincode: '380001' };
  const ai = { area: 'Juhapura', verdict: 'same_city', where: 'Ahmedabad, Gujarat', pincode: '380055' };
  assert.equal((await ask(q, ai)).r.ask, false);
  const places = pm.buildPlaces(Array.from({ length: 12 }, (_, i) => `${i + 1} House, Juhapura, Ahmedabad, Gujarat, 380055`));
  assert.equal((await ask(q, ai, { places })).r.use, '380055');
  assert.equal((await ask({ ...q, street: '12 Rose Flats, Juhapura' }, ai)).r.use, '380055');
});

test('a newer pincode that India Post does not list', async () => {
  const ai = { area: 'Gachibowli', verdict: 'elsewhere', where: 'Hyderabad, Telangana', pincode: '500032' };
  const q = { street: '7 Lake Flats, Gachibowli', pincode: '500199' };
  // We have delivered there: real, and the AI is not needed.
  const known = await ask(q, ai, { readPins: async () => ({ 500199: [3, 0] }) });
  assert.deepEqual([known.r.by, known.deps.asked], ['delivered there before', 0]);
  // Next to the place's own pincode: only asked when our deliveries say so too.
  assert.equal((await ask(q, ai)).r.ask, false);
  const places = pm.buildPlaces(Array.from({ length: 12 }, (_, i) => `${i + 1} House, Gachibowli, Hyderabad, Telangana, 500032`));
  const near = (await ask(q, ai, { places })).r;
  assert.deepEqual([near.kind, near.use], ['same_city', '500032']);
  // Far away: asked.
  const far = (await ask({ ...q, pincode: '382999' }, ai)).r;
  assert.deepEqual([far.kind, far.use, far.typed_place], ['elsewhere', '500032', '']);
  assert.equal((await ask({ ...q, pincode: '382999' }, { ...ai, area: 'Gachibowli', pincode: '' })).r.ask, false, 'no pincode at all to compare with');

  pm._mem.clear(); pm._mem.set('off:201318', []); pm._mem.set('off:201399', []);
  const weak = require('./cod-weak-address'); const was = weak.readPins;
  weak.readPins = async () => ({ 201318: [20, 0] });
  try {
    const look = async (pin) => JSON.parse((await require('../pincode-lookup').handler({ httpMethod: 'GET', queryStringParameters: { pin } })).body);
    assert.deepEqual(await look('201318'), { city: 'Noida', state: 'Uttar Pradesh', exists: true, verified: false });
    assert.equal((await look('201399')).exists, false);
  } finally { weak.readPins = was; pm._mem.clear(); }
});

test('the customer does not wait for what is only saved', async () => {
  const q = { street: 'A 14, Malviya Nagar', city: 'Gandhi Nagar', state: 'Gujarat', pincode: '382001' };
  const ai = { area: 'Malviya Nagar', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302017' };
  const slow = { ...memStore(), setJSON: () => new Promise(() => {}) };
  const jobs = [];
  assert.equal((await ask(q, ai, { store: slow, later: (p) => jobs.push(p) })).r.use, '302017');
  assert.equal(jobs.length, 2, 'the count and the answer');
});

test('answers are kept without the address; the limits and failures mean no question', async () => {
  const q = { street: 'A 14, Malviya Nagar, 9876543210', city: 'Gandhi Nagar', state: 'Gujarat', pincode: '382001' };
  const ai = { area: 'Malviya Nagar', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302017' };
  const store = memStore();
  const first = await ask(q, ai, { store });
  const again = await ask(q, ai, { store });
  assert.equal(again.deps.asked, 0, 'the same address is not worked out twice');
  assert.deepEqual(again.r, first.r);
  assert.doesNotMatch(JSON.stringify([...store.m]), /A 14|98765/);
  assert.equal((await ask(q, ai, { allow: async () => false })).r.by, 'AI limit');
  const full = memStore(); const now = Date.parse('2027-01-02T10:00:00Z'); full.m.set('ai:2027-01-02', { n: 800 });
  assert.equal((await ask(q, ai, { store: full, now })).r.by, 'AI limit');
  assert.equal((await ask(q, ai, { store: null })).r.by, 'AI limit', 'cannot be counted = not asked');
  assert.equal((await ask(q, ai, { officesOf: async () => null })).r.ask, false);
  assert.equal((await ask(q, ai, { officesOf: async () => { throw new Error('x'); } })).r.by, 'error');
  assert.equal((await ask({ street: 'A 14', pincode: '38200' }, ai)).r.by, 'nothing to check');
  assert.equal(pm.noPhones('Flat 3, 98765 43210, +91 9876543210, 560001 Road'), 'Flat 3, , , 560001 Road');
});

test('what is sent to the AI, and its answer, in the format OpenAI uses', async () => {
  const key = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'k';
  let sent;
  const fetch = async (url, o) => {
    sent = { url, body: JSON.parse(o.body) };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ area: 'Malviya Nagar', verdict: 'elsewhere', where: 'Jaipur, Rajasthan', pincode: '302017' }) } }] }) };
  };
  try {
    const r = await pm.checkPincode({ street: 'A 14, Malviya Nagar, call 9876543210', pincode: '382001' }, { officesOf, officesNamed, places: null, store: memStore(), fetch });
    assert.equal(r.use, '302017');
    const said = JSON.parse(sent.body.messages[1].content);
    assert.deepEqual(said, { address: 'A 14, Malviya Nagar, call', pincode: '382001', india_post: { district: 'Gandhi Nagar', state: 'Gujarat', post_offices: ['Gandhinagar Sector 6'] } });
    assert.deepEqual([sent.body.store, sent.body.model, sent.body.temperature], [false, 'gpt-4.1', 0]);
    // OpenAI has retired the first model: the second one answers. Any other refusal = no question.
    const models = [];
    const gone = (status) => async (url, o) => { const m = JSON.parse(o.body).model; models.push(m); return m === 'gpt-4.1' ? { ok: false, status, json: async () => ({ error: { message: 'no such model' } }) } : fetch(url, o); };
    const q = { street: 'B 9, Malviya Nagar', pincode: '382001' };
    assert.equal((await pm.checkPincode(q, { officesOf, officesNamed, places: null, store: memStore(), fetch: gone(404) })).use, '302017');
    assert.equal(sent.body.reasoning_effort, 'none');
    assert.equal((await pm.checkPincode(q, { officesOf, officesNamed, places: null, store: memStore(), fetch: gone(429) })).by, 'AI not reachable');
    assert.deepEqual(models, ['gpt-4.1', 'gpt-5.1', 'gpt-4.1']);
  } finally { if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key; }
});

test('India Post: kept after the first answer, an unknown pincode is asked again, no answer is not "unknown"', async () => {
  pm._mem.clear();
  const store = memStore(); let calls = 0; let body = [{ Status: 'Success', PostOffice: [{ Name: 'Juhapura', Pincode: '380055', District: 'Ahmedabad', State: 'Gujarat', Block: 'NA' }] }];
  const fetch = async () => { calls += 1; return { ok: true, json: async () => body }; };
  const d = { store, fetch };
  assert.deepEqual(await pm.officesOf('380055', d), [{ n: 'Juhapura', p: '380055', d: 'Ahmedabad', s: 'Gujarat', b: '' }]);
  pm._mem.clear(); await pm.officesOf('380055', d);
  assert.equal(calls, 1);
  body = [{ Status: 'Error', Message: 'No records found', PostOffice: null }];
  assert.deepEqual(await pm.officesOf('206014', d), []);
  assert.equal(store.m.has('off:206014'), false);
  assert.equal(await pm.officesOf('206015', { store, fetch: async () => { throw new Error('down'); } }), null);
  pm._mem.clear();
});

test('address-check: off until switched on, one question for the page, the answers counted', async () => {
  const post = (b) => ({ httpMethod: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4' }, body: JSON.stringify(b) });
  const body = { address: 'A 14, Malviya Nagar, Gandhi Nagar, Gujarat, 382001', pincode: '382001', street: 'A 14, Malviya Nagar', city: 'Gandhi Nagar', state: 'Gujarat', fit: 1 };
  const read = async (ev, deps) => JSON.parse((await _handle(ev, deps)).body);
  assert.equal(process.env.PINCODE_CHECK, undefined);
  assert.deepEqual(await read(post(body), {}), { checked: false });
  const id = 'a'.repeat(24);
  const question = { ask: true, id, kind: 'elsewhere', area: 'Malviya Nagar', typed: '382001', typed_place: 'Gandhi Nagar, Gujarat', use: '302017', use_place: 'Jaipur, Rajasthan' };
  let got;
  const checkPincode = async (p, d) => { got = { p, allowed: await d.allow() }; return question; };
  const overLimit = async (ip, kind, limit) => { assert.equal(`${ip} ${kind} ${limit}`, '1.2.3.4 pin 30'); return false; };
  assert.deepEqual((await read(post(body), { checkPincode, overLimit })).pin, question);
  assert.deepEqual(got, { p: { street: 'A 14, Malviya Nagar', city: 'Gandhi Nagar', state: 'Gujarat', pincode: '382001' }, allowed: true });
  assert.equal((await read(post({ ...body, fit: undefined }), { checkPincode, overLimit })).pin, undefined, 'an old open page is not asked');
  assert.equal((await read(post(body), { checkPincode: async () => ({ ask: false, by: 'x' }), overLimit })).pin, undefined);

  const store = memStore(); const asked = memStore(); const now = Date.parse('2027-01-03T05:00:00Z');
  await store.setJSON(`fit:${id}`, question);
  for (const b of [{ id, chose: 'use' }, { id: 'b'.repeat(24), chose: 'keep' }, { id, chose: 'sell' }, { id: '../x', chose: 'keep' }]) assert.deepEqual(await read(post(b), { store, asked, now }), { ok: true });
  assert.deepEqual([...asked.m.keys()], [`2027-01-03:${id}`], 'only an answer to a question we asked');
  const get = { httpMethod: 'GET', headers: {}, queryStringParameters: { report: '30' } };
  assert.equal((await _handle(get, { asked, now, requireAdmin: () => ({ statusCode: 401, body: '{}' }) })).statusCode, 401);
  const rep = await read(get, { asked, now, requireAdmin: () => null });
  assert.deepEqual([rep.on, rep.answered, rep.use, rep.keep, rep.list[0].area], [false, 1, 1, 0, 'Malviya Nagar']);
  assert.equal((await _handle(post({ test: ['x'] }), { requireAdmin: () => ({ statusCode: 401, body: '{}' }) })).statusCode, 401, 'the test list is for the owner');
});

test('the daily job keeps the place list next to the model, and rebuilds a model that has none', async () => {
  const { loadModel } = require('./address-ask');
  const store = memStore();
  const rows = Array.from({ length: 600 }, (_, i) => ({ customer_address: `${i + 1} House, Tagore Chowk, Vikhroli East, Mumbai, Maharashtra, 400083` }));
  const q = { select: () => q, eq: () => q, order: () => q, range: async (a) => ({ data: a ? [] : rows, error: null }) };
  const now = Date.parse('2027-01-02T10:00:00Z');
  await store.setJSON('model', { built_at: new Date(now).toISOString(), pins: {}, tri: {} });
  const model = await loadModel({ store, db: { from: () => q }, now: () => now });
  assert.ok(model.places > 0);
  assert.match(store.m.get('places').g['vikhroli east'], /^600 400083:600$/);
  const same = await loadModel({ store, db: { from: () => { throw new Error('read again'); } }, now: () => now + 3600e3 });
  assert.equal(same.places, model.places);
});

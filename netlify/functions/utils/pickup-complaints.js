'use strict';

/**
 * Customers who complain that their order has not been picked up (owner,
 * 1 Jan 2027: "auto prioritise order if customer complaints regarding non
 * pickup ... fetch customers via whatsapp/tickets/emails/whatsappbot").
 *
 * Reads what customers wrote in the WhatsApp bot's chats, support tickets and
 * emails to support@, and keeps one mark per order that NO courier has picked
 * up. Two kinds of message count:
 *   pickup  "pickup not done", "not picked up yet", "when will you ship it"
 *           -- on an order at least a day old when they wrote;
 *   late    "where is my order", "not received", "it is delayed"
 *           -- only on an order at least 3 days old when they wrote. Customers
 *           rarely know the word pickup; the order never having left is why
 *           it is late.
 * A mark says nothing about an order that has moved: every reader joins marks
 * to the Not Picked Up list, so a picked-up order drops out by itself.
 *
 * Marks are used by the Not Picked Up tab (top of the list), the warehouse pick
 * app and the 9 PM booking run (first in line), and the 4 PM label email
 * (complaint-labels-scheduled).
 *
 * KV store `pickup-complaints`, one writer per key so runs cannot undo each
 * other:
 *   marks    { scanned_at, read_to, orders: { <order id>: mark } }   the scan
 *   manual   { <order id>: { at, text, by } | { off_at, by } }        the admin button
 *   labels   { last_day, orders: { <order id>: { at, awb } } }        the 4 PM email
 *   replied  { <order id>: { at, known } }   told "today or tomorrow" on the shop's own number (utils/team-replies)
 *   cod-cancel                               unpaid COD orders cancelled on request (cod-chat-cancel-scheduled)
 */

const STORE = 'pickup-complaints';
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const PICKUP_MIN_AGE = DAY;          // the order's age when they wrote "when will it ship?"
const LATE_MIN_AGE = 3 * DAY;
const KEEP_GONE = 7 * DAY;           // a mark outlives its order leaving the list by this much
const FIRST_LOOK = { chats: 30 * DAY, tickets: 30 * DAY, mail: 14 * DAY };
const OVERLAP = { chats: DAY, tickets: DAY, mail: 2 * HOUR }; // read again; nothing is counted twice
const QUOTE = 220;

// ── what a message says ──────────────────────────────────────────────────────

const re = (s) => new RegExp(s, 'iu');
const W = (s) => `(?<![\\p{L}\\p{N}])(?:${s})(?![\\p{L}\\p{N}])`;  // \b does not know Hindi letters
const GAP = (n) => `[^.?!\\n]{0,${n}}?`;                            // same sentence
const NOT = "not|never|no|yet to|without|cannot|nahi+n?|nahin|nhi+n?|nai|nehi|nahe|ha?ve?nt|hasnt|didn?t|isnt|wasnt|dont|doesnt|wont|नहीं|नही|नहि";
const NO = `(?:${W(NOT)}|n't(?![\\p{L}]))`;

// Bare "pick" only with something to pick: "which book should I pick?" is no complaint.
const PICK = 'pick(?:ed|ing|s)(?:[\\s-]*(?:it\\s+)?ups?)?|pick[\\s-]*(?:it\\s+)?ups?|pick(?=\\s+(?:my|the|this|these|it|parcel|order|shipment|package))|pikup|पिक\\s*-?\\s*अप|पिकअप';
const PICKUP = 'pick(?:ed|ing)?[\\s-]*ups?|pikup|पिक\\s*-?\\s*अप|पिकअप';
const SHIP = 'ship(?:ped|ping|ment)?|dispatch(?:ed|ing)?|despatch(?:ed)?|bhej\\w*|rawana|भेज\\p{L}*|डिस्पैच';
const WHEN = 'when|which (?:date|day)|why|kab|kb|ka?b ?ta?k|kyu|kyun|kyo|kyon|how (?:many|much|long)|how come|कब|क्यों';
const THING = 'orders?|parcels?|parsal|package|books?|kitab|courier|shipment|delivery|deliver|items?|products?|ऑर्डर|आर्डर|किताब|पार्सल|बुक';
const GOT = 'rec(?:ei|ie|i|e)v\\w*|arriv\\w*|deli?ver\\w*|delever\\w*|come|coming|came|reach\\w*|got|get|aay?[aei]\\w*|ay[aei]|mil[aei]\\w*|pahu\\w*|poh\\w*ch\\w*|मिल\\p{L}*|आया|आयी|आई|आए\\p{L}*|आय\\p{L}*|पहुं\\p{L}*';
const COUNT = '\\d+(?:\\s*(?:-|to)\\s*\\d+)?|an?|one|two|three|four|five|six|seven|eight|nine|ten|so many|many|couple of|few|several|ek|do|teen|char|paanch|itne|kit+ne|kafi';
const SPAN = `(?:${COUNT})\\s*\\+?\\s*(?:more\\s+)?(?:working\\s+|business\\s+)?(?:days?|daus|weeks?|months?|din+|dino|hafte?|mahin[ae]|दिन|हफ्ते)`;

const PICKUP_SAYS = [
  // "not picked up yet", "hasn't been picked", "no pick up after 5 days"
  `${NO}${GAP(45)}${W(PICK)}`,
  // "pickup not done", "pick up is still pending", "pickup nahi hua", "pickup takes so long"
  `${W(PICKUP)}${GAP(30)}(?:${NO}|${W('pending|delay(?:ed)?|late|so long|exception|fail(?:ed)?|awaited|baki|पेंडिंग')})`,
  // "pending pickup", "waiting for pickup", "still pending on pickup"
  `${W('pending|awaiting|wait(?:ing)?')}\\s+(?:(?:for|on|in)\\s+)?(?:the\\s+|a\\s+|courier\\s+|your\\s+)*${W(PICKUP)}`,
  // "when will it be picked up", "did XpressBees pick up my order", "pick up kab hoga"
  `${W(`${WHEN}|did|has|have|tell|ask`)}${GAP(60)}${W(PICK)}`,
  `${W(PICKUP)}${GAP(40)}${W('kab|kb|when|कब')}`,
  // "not shipped", "abhi tak dispatch nahi hua", "yet to be dispatched", "order not moving"
  `${NO}${GAP(30)}${W(SHIP)}`,
  `${NO}${GAP(12)}${W('moving|moved')}`,
  `${W(SHIP)}${GAP(25)}${W('nahi+n?|nahin|nhi+n?|nai|kab|kb|pending|नहीं|नही|कब')}`,
  // "when will you ship this", "has my order been shipped yet?", "is my order dispatch?"
  `${W(WHEN)}${GAP(50)}${W('ship(?:ped|ping)?|dispatch(?:ed)?|despatch(?:ed)?')}`,
  `${W('has|have|is|did|was')}${GAP(40)}${W('ship(?:ped)?|dispatch(?:ed)?|despatch(?:ed)?')}(?:${GAP(20)}${W('yet|or not')}|\\s*\\?)`,
  // "I was informed it will be shipped on 31st December"
  `${W('informed|told|said|promised')}${GAP(40)}${W('ship(?:ped)?|dispatch(?:ed)?')}`,
].map(re);

const LATE_SAYS = [
  // "not received", "still don't get my order", "abhi tak nahi aaya"
  `${NO}${GAP(35)}${W(GOT)}`,
  `${W('aay?[aei]|ay[aei]|mil[aei]|mila|pahu\\w*|recei\\w*|deliver\\w*|मिला|आया')}${GAP(15)}${W('nahi+n?|nahin|nhi+n?|nai|ni|not|नहीं|नही')}`,
  // "where is my order", "what is the status of my order", "koi update nahi"
  `${W("where(?:'?s| is| are)?|status|kaha+n?|kidhar|कहाँ|कहां")}${GAP(35)}${W(THING)}`,
  `${W('w[ah]re is|were is')}${GAP(10)}${W('my')}`,
  `${W("what(?:'?s| is)")}\\s+(?:the |its |it's |my )?${W('status')}|${W(THING)}\\s+${W('arrival')}`,
  // "where is it?", with nothing after it ("where is it printed" is another question)
  `${W("where(?:'?s| is)")}\\s+(?:it|they)(?:\\s+now)?\\s*(?:[?.!,]|$)`,
  `${W(THING)}${GAP(25)}${W('kaha+n?|kidhar|kab|kb|status|कहाँ|कहां|कब')}`,
  `${W('any|an|give|need|send|share|provide|waiting for|koi|no|please|pls|plz|kindly')}\\s+(?:me\\s+)?(?:an?\\s+|the\\s+|some\\s+)?${W('updates?')}`,
  `${W('updates?')}${GAP(15)}${W('on|about|regarding|for|of')}${GAP(10)}${W(THING)}`,
  // "delayed", "it is late", "past the promised date"
  W('delay(?:ed|ing|s)?|overdue|late ho\\w*|longer than'),
  `${W("is|its|it's|why|order|delivery|parcel")}${GAP(15)}${W('late+')}`,
  `${W('taking|takes|take|been')}${GAP(8)}${W('(?:so|too|very|much) long(?:er)?|long\\w*')}`,
  `${W('past|after|crossed|over|missed|expired')}${GAP(12)}${W('(?:promised?|delivery|expected) date')}|${W('(?:promised?|delivery|expected) date')}${GAP(15)}${W('expired|passed|crossed|over|gone|missed')}`,
].map(re);

// Said of a refund as easily as of a parcel, so these do not count in a message about money.
const LATE_TOO = [
  // "it has been more than 10 days", "a week since I ordered", "told me 3-5 days"
  `${W("more than|over|already|been|since|past|almost|wait(?:ing|ed)?|after|from|se|it's|told me|tell|said|promised")}${GAP(20)}${W(SPAN)}`,
  `${W(SPAN)}${GAP(15)}${W('passed|over|since|ago|ho ga\\w*|hog\\w*|ho gy\\w*|beet|से|हो')}`,
  `${W('kafi|itne|bahut')}\\s+${W('din+|time')}`,
  `${W('kitn[aei]')}${GAP(12)}${W('time|din+|days?|samay')}`,
  // "What happened?", "what happened to my order", "order ka kya hua"
  `${W('what happened')}(?:${GAP(20)}${W(THING)}|\\s*(?:[?.!,]|$))`,
  `${W(THING)}${GAP(12)}${W('kya hua|kya ho ?gaya')}|${W('kya hua|kya ho ?gaya')}${GAP(12)}${W(THING)}`,
  // "I ordered on 20/12", "I placed my order on 17th Dec"
  `${W('ordered|placed|order kia|order kiya|booked')}${GAP(25)}${W('on')}\\s+(?:the\\s+)?\\d`,
  // "when will it come", "kab tak aayega", "how many days will it take", "delivery date"
  `${W(`${WHEN}|kah`)}${GAP(45)}${W(`${GOT}|aay\\w*|aa? ?ja\\w*|mil\\w*|expect|expected|take`)}`,
  W('(?:delivery|arrival) (?:date|time)|date of (?:delivery|the arrival|arrival)|(?:exact|expected|estimated?) date'),
  W('(?:quick|quickly|faster|fast|early|urgent|speedy) delivery|deliver (?:it )?(?:fast|asap|soon|urgently)|make it (?:quick|fast)|as soon as possible|asap|urgent(?:ly)?|jaldi'),
].map(re);
const MONEY = re(W('refund\\w*|money back|paisa|paise|payment back'));

// Not about a parcel that has yet to leave: returns, damage, collecting it themselves.
// Replacements stay in: a replacement waiting for pickup is a complaint like any other.
const PICK_TROUBLE = re(`${NO}${GAP(12)}${W('pick(?:ed)?')}|${W(PICKUP)}${GAP(12)}(?:${NO}|${W('pending|delay\\w*|so long')})|${W('pending')}${GAP(6)}${W(PICKUP)}`);
const OTHER = re(`${W('return(?:ed|ing|s)?|exchange|self[\\s-]*pick\\w*|unboxing|damaged|torn|wrong (?:book|item|copy)')}|${W('can|may|could|shall')}\\s+i\\s+(?:come\\s+(?:and|to)\\s+)?${W(PICK)}|${W('come|someone|somebody')}${GAP(12)}${W('to pick')}`);
const MOVED = re(W('pick(?:ed)?[\\s-]*up (?:is |was |has been )?(?:done|completed|successful)|has been picked up|out for delivery|in transit|has reached|reached my (?:city|town|area)|otp'));
// What did not come is a call or the money, not the parcel. And asking for a later delivery.
const NO_CALL = re(`${W('calls?|sim|phone|mobile')}${GAP(12)}${NO}${GAP(6)}${W('aa?y\\w*|aa? ?r\\w*|chal\\w*|lag\\w*|receiv\\w*|work\\w*')}|${NO}${GAP(20)}${W('refund|money|amount|otp|calls?|reply|response|answer|invoice|code|link|sms|messages?|e?mails?')}|${W('extend')}${GAP(15)}${W('deliver\\w*|time|date')}`);
const A_THING = re(W('order(?:s|ed)?|parcels?|books?|package|courier|shipment|kitab'));
// Taps on our own buttons, and our own messages pasted back.
const BUTTON = /^(?:future delivery|nobody came|i want this order|cancel this order|yes|no|ok(?:ay)?|hi|hello|hey|thanks?(?: you)?)[.!? ]*$/i;
const OURS = /ink\s*&\s*chai order is confirmed|your order just shipped|tap to track your parcel|your order has been placed/i;

const DROP = 'cancel|cancle|cancil|cancal|cancell|cancelation|cancellation|cancelling|कैंसिल|कैंसल';
const CANCEL = [
  W(DROP),
  `${W('please|pls|plz|kindly|want|need|get')}${GAP(25)}${W('cancell?ed')}|${W('cancell?ed it')}`,
  W('refund|money back|paise? wap[ai]s|paisa wap[ai]s|return my money|give (?:me )?my money'),
  `${NO}${GAP(8)}${W('need|want|chahiye')}${GAP(10)}${W('anymore|any more|now|it|(?:this|the|my) order')}`,
].map(re);
// About cancelling, but no request: "cancel ho gaya kya?", "why did you cancel it", "should I cancel?"
const ASKS_ABOUT = [
  `${W(DROP)}${GAP(12)}${W('ho ?ga?[iy]\\w*|ho ?ch?uk\\w*|hua|hui|hue|(?:kar|kr) (?:di|diya|diye|dia|dya)')}(?!\\s*ji)`,
  `${W('should')}\\s+(?:i|we)\\s+${W(DROP)}`,
  `${W('did|have|has')}\\s+(?:you|u|they|it)\\s+${W(DROP)}`,
  `${W('is|was')}\\s+(?:my |the |this |our )?(?:order|it|book|parcel)\\s+${W(DROP)}`,
].map(re);
// They want the books: "I don't want a refund", "dispatch it or refund me", "cancel this courier, use another one".
const KEEP_IT = [
  `${NO}\\s+(?:\\p{L}+\\s+){0,2}?${W('want|wanna|need|wish|like|going|looking|asking')}${GAP(20)}${W('cancel\\w*|cancle\\w*|refund')}`,
  `${NO}\\s+(?:please |pls |plz )?${W('cancel|cancle|cancal|cancell|cancellation|cancelation')}(?!\\s+(?:option|button|link|policy|available))`,
  `${W(DROP)}\\s+(?:order\\s+)?${W('nahi+n?|nahin|nhi+n?|ni|nai|mat|na|मत|नहीं|नही')}\\s+${W('ka?r(?:n[ai]|o|e|ein|w[ai]na|v[ai]na|ung\\w*)|chah\\w*|kijiye|kijie')}`,
  `${W('want')}\\s+(?:my |the |this |these |both )*${W('books?|orders?|shipment|parcel')}(?!${GAP(20)}${W('cancel\\w*|cancle\\w*|refund\\w*|return\\w*')})`,
  `${W('want|need')}${GAP(30)}${W('not')}\\s+(?:a |the |any |my )?${W('refund|cancel\\w*|money')}`,
  `${W('deliver|send|ship|dispatch')}${GAP(110)}${W('or')}${GAP(25)}${W('refund|cancel\\w*')}`,
  `${W(DROP)}${GAP(20)}${W('or')}${GAP(15)}${W('deliver\\w*|send|ship|dispatch|complete')}`,
  `${W(DROP)}${GAP(60)}${W('(?:other|another|different) (?:courier|delivery|service)\\w*')}`,
].map(re);
// "Please deliver it", said after a cancel request, takes the request back.
const SEND_IT = [
  `${W('please|pls+|plz+|kindly|jaldi|just')}${GAP(15)}${W('deliver|dispatch|ship')}`,
  `${W('help')}${GAP(15)}${W('with')}${GAP(12)}${W('delivery|deliver|delivering|shipping|dispatch')}`,
  `${W('deliver|delivery|dispatch|ship')}${GAP(25)}${W('asap|as soon as|soon|earliest|faster|fast|quick|quickly|urgently|immediately|jaldi')}`,
].map(re);
const DONT_SEND = re(`${NO}${GAP(10)}${W('deliver|delivery|dispatch|ship')}`);
const POLICY = re(`${W('policy|policies')}|${W('if')}${GAP(60)}${W('refund|return')}`);

const tidy = (text) => String(text || '').normalize('NFKC')
  .replace(/[\u2018\u2019\u02bc`\u00b4]/g, "'").replace(/[\u201c\u201d]/g, '"')
  .replace(/(\p{L})\.(?=\p{L})/gu, '$1 ')            // "When will.i receive"
  .replace(/[ \t\u00a0]+/g, ' ').trim();
const says = (list, t) => list.some((r) => r.test(t));

/**
 * { kind: 'pickup' | 'late' | '', cancel: true | false | null }
 * cancel: true = asks to cancel or for the money back, false = says to keep the
 * order, null = says neither.
 */
function readMessage(text) {
  const t = tidy(text);
  const nothing = { kind: '', cancel: null };
  if (!t || t.length > 4000 || /^\[[^\]]*\]$/.test(t) || OURS.test(t)) return nothing;
  const cancel = says(KEEP_IT, t) ? false
    : says(CANCEL, t) ? (POLICY.test(t) || says(ASKS_ABOUT, t) ? null : true)
      : says(SEND_IT, t) && !DONT_SEND.test(t) ? false : null;
  let kind = '';
  if (!BUTTON.test(t)) {
    const trouble = PICK_TROUBLE.test(t);
    if (trouble || !(OTHER.test(t) || MOVED.test(t) || (NO_CALL.test(t) && !A_THING.test(t)))) {
      kind = trouble || says(PICKUP_SAYS, t) ? 'pickup'
        : says(LATE_SAYS, t) || (!MONEY.test(t) && says(LATE_TOO, t)) ? 'late' : '';
    }
  }
  return { kind, cancel };
}

/** Order numbers written in a message, as "20261221-UWFVT": any prefix, any spacing. */
function orderRefs(text) {
  const out = new Set();
  const t = String(text || '').toUpperCase().replace(/[‐-―_./]/g, '-');
  for (const m of t.matchAll(/(?<!\d)(20\d{6})\s*-?\s*([A-Z0-9]{5})(?![A-Z0-9])/g)) out.add(`${m[1]}-${m[2]}`);
  return [...out];
}
/** Tracking numbers written in a message (customers paste those instead). */
const awbsIn = (text) => [...new Set(String(text || '').toUpperCase().match(/(?<![A-Z0-9])(?=(?:[A-Z]*\d){6})[A-Z0-9]{9,20}(?![A-Z0-9])/g) || [])];
const refOf = (orderId) => {
  const m = String(orderId || '').toUpperCase().match(/(20\d{6})-([A-Z0-9]{5})(?:-[A-Z]\d{1,2})?$/);
  return m ? `${m[1]}-${m[2]}` : '';
};

/** What the customer wrote in an email reply, without the quoted thread below it. */
function ownWords(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim());
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    const next = lines[i + 1] || '';
    if (/^On .{4,200}$/i.test(l) && /wrote:$/i.test(`${l} ${next} ${lines[i + 2] || ''}`.trim().replace(/wrote:.*$/is, 'wrote:'))) break;
    if (/^-{2,}\s*(?:original|forwarded) message/i.test(l) || /^_{10,}$/.test(l)) break;
    if (/^(?:from|sent|to|subject|date):\s/i.test(l) && /^(?:from|sent|to|subject|date|cc):\s/i.test(next)) break;
    if (/^>/.test(l) || /^(?:sent from my|get outlook for)/i.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function quote(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > QUOTE ? `${t.slice(0, QUOTE - 1)}…` : t;
}

// ── whose order it is about ──────────────────────────────────────────────────

const last10 = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const mailOf = (e) => String(e || '').trim().toLowerCase();

/** Orders nobody has picked up, by phone, email and order number. */
function indexOrders(orders) {
  const ix = { phone: new Map(), email: new Map(), ref: new Map(), code: new Map(), awb: new Map(), id: new Map() };
  const push = (m, k, o) => { if (k) m.set(k, [...(m.get(k) || []), o]); };
  for (const o of orders || []) {
    const ref = refOf(o.razorpay_order_id);
    push(ix.phone, last10(o.customer_phone), o);
    push(ix.email, mailOf(o.customer_email), o);
    push(ix.ref, ref, o);
    push(ix.code, ref.slice(9), o);
    push(ix.awb, String(o.tracking_id || '').trim().toUpperCase(), o);
    ix.id.set(String(o.razorpay_order_id || ''), o);
  }
  return ix;
}

/** "06XXF" for O6XXF: same date and at most two characters off. */
const near = (a, b) => a.slice(0, 8) === b.slice(0, 8) && [...a.slice(9)].filter((c, i) => c !== b[i + 9]).length <= 2;

/**
 * Pure. What people wrote -> what it says about each waiting order:
 * { <order id>: [{ at, via, kind, cancel, text, ticket }] }, oldest first.
 *   said: [{ via, who (one conversation), at (ms), text, phone?, email?, refs?, order_id?, ticket?, formal? }]
 * An order or tracking number in the message, or anywhere in the same
 * conversation, decides which order it is about; otherwise it is every waiting order of that phone or
 * email. `formal` (a "not delivered / shipping delay" ticket) is a complaint
 * whatever its words.
 */
function eventsFrom(said, orders) {
  const ix = indexOrders(orders);
  const talks = new Map();
  for (const s of said || []) {
    const k = s.who || s.phone || s.email || s.order_id;
    if (k && Number.isFinite(s.at)) talks.set(k, [...(talks.get(k) || []), s]);
  }
  const mine = (s) => (s.phone && ix.phone.get(last10(s.phone))) || (s.email && ix.email.get(mailOf(s.email))) || [];
  // { refs: numbers written here, found: the waiting orders they mean }
  const writes = (s) => {
    const refs = [...new Set([...orderRefs(s.text), ...(s.refs || [])])];
    const alone = /^\s*#?([a-z0-9]{5})\s*$/i.exec(s.text || '');
    const found = refs.flatMap((r) => ix.ref.get(r) || mine(s).filter((o) => near(r, refOf(o.razorpay_order_id))));
    if (alone) found.push(...(ix.code.get(alone[1].toUpperCase()) || []));
    for (const a of awbsIn(s.text)) found.push(...(ix.awb.get(a) || []));
    return { refs, found };
  };
  const out = {};
  for (const talk of talks.values()) {
    const wrote = talk.map(writes);
    const named = [...new Set(wrote.flatMap((w) => w.found))];
    talk.forEach((s, i) => {
      const m = readMessage(s.text);
      const kind = m.kind || (s.formal ? 'late' : '');
      if (!kind && m.cancel === null) return;
      const { refs, found } = wrote[i];
      const about = s.order_id ? [ix.id.get(s.order_id)].filter(Boolean)
        : found.length ? found
          : refs.length ? []          // it names an order that is not waiting
            : named.length ? named : mine(s);
      for (const o of new Set(about)) {
        const age = s.at - Date.parse(o.created_at);
        if (!(age >= 0)) continue;
        const counts = kind && age >= (kind === 'pickup' || s.formal ? PICKUP_MIN_AGE : LATE_MIN_AGE);
        if (!counts && m.cancel === null) continue;
        (out[o.razorpay_order_id] ||= []).push({ at: s.at, via: s.via, kind: counts ? kind : '', cancel: m.cancel, text: quote(s.text), ...(s.ticket ? { ticket: s.ticket } : {}) });
      }
    });
  }
  for (const list of Object.values(out)) list.sort((a, b) => a.at - b.at);
  return out;
}

/** Pure. A saved mark (or none) plus new events; an event already counted is skipped. */
function fold(mark, events) {
  const m = { times: 0, via: [], ...(mark || {}), seen: { ...((mark && mark.seen) || {}) } };
  const seen = { ...m.seen };
  for (const e of events || []) {
    if (e.at <= (seen[e.via] || 0)) continue;
    m.seen[e.via] = Math.max(m.seen[e.via] || 0, e.at);
    if (e.kind) {
      // A pickup complaint stays the quote until they say so again.
      if (!m.text || e.kind === 'pickup' || m.kind !== 'pickup') { m.text = e.text; m.text_at = e.at; }
      if (m.kind !== 'pickup') m.kind = e.kind;
      m.first_at = Math.min(m.first_at || e.at, e.at);
      m.last_at = Math.max(m.last_at || 0, e.at);
      m.times += 1;
      if (!m.via.includes(e.via)) m.via = [...m.via, e.via];
      if (e.ticket) m.ticket = e.ticket;
    }
    if (e.cancel !== null && e.at >= (m.cancel_at || 0)) {
      m.cancel = e.cancel; m.cancel_at = e.at;
      if (e.cancel) { m.cancel_text = e.text; m.cancel_via = e.via; }
    }
  }
  return m;
}

/** Pure. Saved marks plus what is new, without orders long gone from the list. */
function foldAll(saved, events, orders, now = Date.now()) {
  const waiting = new Set((orders || []).map((o) => o.razorpay_order_id));
  const out = {};
  for (const [id, m] of Object.entries(saved || {})) {
    if (!waiting.size || waiting.has(id) || now - (m.last_at || m.cancel_at || 0) < KEEP_GONE) out[id] = m;
  }
  for (const [id, list] of Object.entries(events || {})) out[id] = fold(out[id], list);
  return out;
}

// ── reading the three places ─────────────────────────────────────────────────

const PAGE = 1000;

async function readChats(db, since) {
  const said = [];
  for (let from = 0; from < 100 * PAGE; from += PAGE) {
    const { data, error } = await db.from('bot_messages').select('customer_phone,message,created_at')
      .eq('role', 'user').gte('created_at', new Date(since).toISOString())
      .order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw new Error(`chats: ${error.message}`);
    for (const m of data || []) {
      const insta = /^ig:/.test(m.customer_phone);
      said.push({ via: insta ? 'Instagram' : 'WhatsApp', who: `c:${m.customer_phone}`, at: Date.parse(m.created_at), text: m.message, ...(insta ? {} : { phone: m.customer_phone }) });
    }
    if (!data || data.length < PAGE) break;
  }
  return said;
}

async function readTickets(db, since) {
  const iso = new Date(since).toISOString();
  const { data: tickets, error } = await db.from('support_tickets')
    .select('id,ticket_no,order_id,category,message,created_at,last_customer_at')
    .or(`last_customer_at.gte.${iso},created_at.gte.${iso}`).order('created_at', { ascending: false }).limit(PAGE);
  if (error) throw new Error(`tickets: ${error.message}`);
  const said = [];
  const by = new Map();
  const add = (t, at, text) => said.push({ via: 'Ticket', who: `t:${t.id}`, at: Date.parse(at), text, order_id: t.order_id, ticket: t.ticket_no, formal: t.category === 'not_received' });
  for (const t of tickets || []) {
    if (!t.order_id) continue;
    by.set(t.id, t);
    if (Date.parse(t.created_at) >= since) add(t, t.created_at, t.message);
  }
  const ids = [...by.keys()];
  for (let i = 0; i < ids.length; i += 150) {
    const { data, error: e } = await db.from('support_ticket_events').select('ticket_id,body,created_at')
      .in('ticket_id', ids.slice(i, i + 150)).eq('actor', 'customer').eq('kind', 'message').gte('created_at', iso).limit(PAGE);
    if (e) throw new Error(`ticket messages: ${e.message}`);
    for (const ev of data || []) add(by.get(ev.ticket_id), ev.created_at, ev.body);
  }
  return said;
}

// Gmail matches whole words; this only leaves out mail that cannot be a complaint.
const MAIL_WORDS = '{pickup picked pick ship shipped shipping dispatch dispatched deliver delivered delivery receive received recieved arrive arrived delay delayed late waiting kab nahi cancel refund tracking status update}';
const MAIL_MAX = 400;
const MAIL_AT_ONCE = 8;

function mailText(payload) {
  const parts = [];
  const walk = (p) => { if (!p) return; if (p.parts) p.parts.forEach(walk); else if (p.body && p.body.data && !p.filename) parts.push(p); };
  walk(payload);
  const read = (type) => { const p = parts.find((x) => new RegExp(`^${type}`, 'i').test(x.mimeType || '')); return p ? Buffer.from(p.body.data, 'base64url').toString('utf8') : ''; };
  const plain = read('text/plain');
  if (plain.trim()) return plain;
  return read('text/html').replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<blockquote[\s\S]*$/i, '')
    .replace(/<(?:br|\/p|\/div|\/tr)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&(?:#39|rsquo|apos);/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Customer emails in support@ since then: { said, looked_at, more }. Reading only. */
async function readMail({ connect, gmail, hasOrder, team = [] }, since, max = MAIL_MAX) {
  const F = require('./support-mail-forward');
  const { token, support } = await connect();
  const ids = [];
  let pageToken;
  do {
    const q = new URLSearchParams({ q: `-in:sent -in:drafts -from:inkandchai.in after:${Math.floor(since / 1000)} ${MAIL_WORDS}`, maxResults: '100' });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await gmail(`/messages?${q}`, token);
    ids.push(...(r.messages || []).map((m) => m.id));
    pageToken = r.nextPageToken;
  } while (pageToken && ids.length < max);
  const todo = ids.slice(0, max);
  const said = [];
  const one = async (id) => {
    const m = await gmail(`/messages/${id}?format=full`, token).catch((e) => { if (e.status === 404) return null; throw e; });
    if (!m) return null;
    const h = F.headerMap(m.payload && m.payload.headers);
    const from = F.addressOf(h.from);
    const v = F.isCustomerMail(h, { support, team });
    if (!v.ok && !(v.ask && await hasOrder(from))) return null;
    const subject = F.decodeWords(h.subject);
    // The subject of a reply is ours: it says which order, not what they think.
    const theirs = /^\s*(?:re|fwd?)\s*:/i.test(subject) ? '' : `${subject}\n`;
    return { via: 'Email', who: `m:${m.threadId || id}`, at: Number(m.internalDate), email: from, refs: orderRefs(subject), text: `${theirs}${ownWords(mailText(m.payload))}`.trim() };
  };
  for (let i = 0; i < todo.length; i += MAIL_AT_ONCE) {
    said.push(...(await Promise.all(todo.slice(i, i + MAIL_AT_ONCE).map(one))).filter(Boolean));
  }
  return { said, looked_at: todo.length, more: ids.length > max || !!pageToken };
}

function mailDeps(db, env = process.env) {
  const G = require('./gmail');
  return {
    connect: G.connect,
    gmail: G.gmailFetch,
    team: [env.STORE_OWNER_EMAIL, env.ADMIN_EMAIL, ...String(env.SUPPORT_MAIL_FORWARD_TO || '').split(/[\s,;]+/)].map(mailOf).filter(Boolean),
    hasOrder: async (email) => {
      const { data, error } = await db.from('orders').select('id').ilike('customer_email', email.replace(/[\\%_]/g, '\\$&')).limit(1);
      if (error) throw error;
      return !!(data && data.length);
    },
  };
}

// ── what the website cannot read itself ──────────────────────────────────────
// People answer the shop's own WhatsApp number in the WhatsApp Business app. A
// daily job on the shop's computer hands in what customers wrote there, and the
// newest emails to support@ for when the website is signed out of that mailbox
// (POST pickup-complaints-scheduled {heard}). Kept as messages, not as marks, so
// they are read again whenever the rules or the list of orders change.

const TEAM = 'Team WhatsApp';
const HEARD_KEEP = 60 * DAY;
const HEARD_MAX = 4000;

const heardKey = (m) => `${m.phone || m.email}|${new Date(m.at + 5.5 * 3600e3).toISOString().slice(0, 10)}|${m.text.slice(0, 80).toLowerCase()}`;
const heardSaid = (list) => (list || []).map((m) => (m.email
  ? { via: 'Email', who: `m:${m.email}`, email: m.email, refs: m.refs, at: m.at, text: m.text }
  : { via: TEAM, who: `w:${m.phone}`, phone: m.phone, at: m.at, text: m.text }));
/** An email shown on one line, without the letter quoted behind it. */
const beforeQuote = (t) => String(t || '').replace(/(?:^|\s)On (?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b|\d{1,2} [A-Z][a-z]{2}|[A-Z][a-z]{2,8} \d).{0,60}?(?:Ink\s*(?:&|and)?\s*Chai|wrote:|[\w.]+@|\d{1,2}[:.]\d\d).*$/s, '').replace(/(?:^|\s)> .*$/s, '').trim();

/**
 * Pure. The saved messages plus those handed in, each once (same person, same
 * day, same words) and only what matters here: a message that complains, asks to
 * cancel or names an order, from someone with an order still waiting.
 *   messages: [{ phone, at, text }] or, for an email, [{ email, at, subject, text }]
 */
function addHeard(saved, messages, orders, now = Date.now(), { team = [] } = {}) {
  const keep = new Map((saved || []).filter((m) => now - m.at < HEARD_KEEP).map((m) => [heardKey(m), m]));
  const before = keep.size;
  const ix = indexOrders(orders);
  for (const raw of Array.isArray(messages) ? messages.slice(0, HEARD_MAX) : []) {
    const email = mailOf(raw && raw.email);
    const subject = String((raw && raw.subject) || '').trim();
    // The subject of a reply is ours: it says which order, not what they think.
    const about = email && !/^\s*(?:re|fwd?)\s*:/i.test(subject) ? `${subject}. ` : '';
    const words = String((raw && raw.text) || '');
    const text = `${about}${email ? beforeQuote(words) : words}`.replace(/\s+/g, ' ').trim().slice(0, 600);
    const m = { ...(email ? { email, refs: orderRefs(subject) } : { phone: last10(raw && raw.phone) }), at: Date.parse(raw && raw.at), text };
    if (!(m.phone || email) || text.length < 2 || !(m.at <= now + DAY) || now - m.at >= HEARD_KEEP || team.includes(email)) continue;
    const named = [...orderRefs(text), ...(m.refs || [])];
    const known = email ? ix.email.has(email) : ix.phone.has(m.phone);
    // Anyone may write about an order from another phone; an email from a company is no customer.
    const person = !email || require('./support-mail-forward').isCustomerMail({ from: email, subject }, { support: '' }).ok;
    if (!known && !(person && (named.some((r) => ix.ref.has(r)) || awbsIn(text).some((a) => ix.awb.has(a))))) continue;
    const says = readMessage(text);
    if (!says.kind && says.cancel === null && !named.length) continue;
    if (!keep.has(heardKey(m))) keep.set(heardKey(m), m);
  }
  return { list: [...keep.values()].sort((a, b) => a.at - b.at).slice(-HEARD_MAX), added: keep.size - before };
}

/** Pure. One mark out of two readings of the same order; the later word on cancelling counts. */
function bothMarks(a, b) {
  if (!a || !b) return a || b;
  const said = [a, b].filter((m) => m.last_at).sort((x, y) => (y.kind === 'pickup') - (x.kind === 'pickup') || y.text_at - x.text_at);
  const stop = [a, b].filter((m) => m.cancel_at).sort((x, y) => y.cancel_at - x.cancel_at)[0];
  const times = said.map((m) => m.first_at).filter(Boolean);
  return {
    ...a, ...b, ...(said[0] || {}),
    times: (a.times || 0) + (b.times || 0),
    via: [...new Set([...(a.via || []), ...(b.via || [])])],
    ...(said.length ? { first_at: Math.min(...times), last_at: Math.max(...said.map((m) => m.last_at)) } : {}),
    ...(stop ? { cancel: stop.cancel, cancel_at: stop.cancel_at, ...(stop.cancel_text ? { cancel_text: stop.cancel_text, cancel_via: stop.cancel_via } : {}) } : {}),
    ...(a.ticket || b.ticket ? { ticket: a.ticket || b.ticket } : {}),
  };
}

// ── the scan, and what it leaves for the others ──────────────────────────────

const store = () => require('@netlify/blobs').getStore(STORE);
const readJSON = async (s, key) => (await s.get(key, { type: 'json' })) || {};

/**
 * Read what is new, mark the orders, save. `orders`: raw rows of the orders no
 * courier has picked up. A place that cannot be read does not stop the others
 * and is read again from the same point next time.
 * opts.dryRun saves nothing; opts.days reads that many days back instead;
 * opts.fresh forgets the saved readings first (after the reading rules changed).
 */
async function scan({ db, kv = store(), orders, now = Date.now(), mail, heard }, { dryRun = false, days, fresh = false } = {}) {
  const saved = fresh ? {} : await readJSON(kv, 'marks');
  const readTo = { ...(saved.read_to || {}) };
  const errors = {};
  const counts = {};
  const grab = async (place, read) => {
    const since = days ? now - days * DAY : readTo[place] ? readTo[place] - OVERLAP[place] : now - FIRST_LOOK[place];
    try {
      const got = await read(since);
      counts[place] = got.length;
      readTo[place] = now;
      return got;
    } catch (e) {
      errors[place] = String((e && e.message) || e).slice(0, 200);
      return [];
    }
  };
  const said = (await Promise.all([
    grab('chats', (s) => readChats(db, s)),
    grab('tickets', (s) => readTickets(db, s)),
    grab('mail', async (s) => {
      const r = await readMail(mail || mailDeps(db), s);
      if (r.more) errors.mail_more = `only the newest ${r.looked_at} emails were read`;
      return r.said;
    }),
  ])).flat();
  const marks = foldAll(saved.orders, eventsFrom(said, orders), orders, now);
  const team = heard || await readJSON(kv, 'heard');
  // Emails handed in count only while the website cannot read the mailbox itself.
  const list = (team.list || []).filter((m) => !m.email || errors.mail || m.at < now - FIRST_LOOK.mail);
  const heardMarks = foldAll({}, eventsFrom(heardSaid(list), orders), orders, now);
  const doc = { scanned_at: now, read_to: readTo, orders: marks, heard: heardMarks };
  if (!dryRun) await kv.setJSON('marks', doc);
  const fromMail = list.filter((m) => m.email).length;
  return { marks: doc, read: { ...counts, team: list.length - fromMail, ...(fromMail ? { mail_by_hand: fromMail } : {}) }, errors, team_read_at: team.read_at || 0, mail_read_at: team.mail_at || 0 };
}

/**
 * Pure. The marks as every reader uses them: { <order id>: { kind, text, via,
 * first_at, last_at, times, cancel, ticket, label_at, label_awb } }. The admin
 * button's marks lie over the scan's; switching one off hides what was written
 * before that moment, not what the customer writes afterwards.
 * `cancels`: also the orders whose customer only asked to cancel.
 */
function joinMarks({ marks = {}, manual = {}, labels = {}, replied = {}, cancels = false }) {
  const out = {};
  const team = marks.heard || {};
  for (const id of new Set([...Object.keys(marks.orders || {}), ...Object.keys(team)])) {
    const m = bothMarks((marks.orders || {})[id], team[id]);
    if (!m.last_at && !(cancels && m.cancel === true)) continue;         // only asked to cancel: not a complaint
    const { seen, ...rest } = m;
    out[id] = rest;
  }
  for (const [id, h] of Object.entries(manual || {})) {
    const have = out[id];
    if (h.off_at && have && have.last_at <= h.off_at) delete out[id];
    if (h.at) {
      out[id] = { times: 0, ...(out[id] || {}), kind: 'pickup', text: h.text || (have && have.text) || '', text_at: h.at, by: h.by || '',
        first_at: Math.min(h.at, (have && have.first_at) || h.at), last_at: Math.max(h.at, (have && have.last_at) || 0),
        via: [...((have && have.via) || []), 'Marked by hand'] };
    }
  }
  for (const [id, l] of Object.entries((labels && labels.orders) || {})) if (out[id]) Object.assign(out[id], { label_at: l.at, label_awb: l.awb });
  for (const [id, r] of Object.entries(replied || {})) if (out[id]) out[id].told_at = r.at;
  return out;
}

/** Every mark, or {} when they cannot be read: no list may fail because of this. */
async function readMarks(kv) {
  try {
    const s = kv || store();
    const [marks, manual, labels] = await Promise.all(['marks', 'manual', 'labels'].map((k) => readJSON(s, k)));
    return joinMarks({ marks, manual, labels });
  } catch (e) {
    console.warn('[pickup-complaints] marks unreadable:', e.message);
    return {};
  }
}

/** The admin button: on marks the order (a phone call, the shop's other WhatsApp number), off takes the mark away. */
async function setByHand({ order_id, on, text = '', by = '' }, kv = store(), now = Date.now()) {
  const manual = await readJSON(kv, 'manual');
  for (const [id, h] of Object.entries(manual)) if (now - (h.at || h.off_at || 0) > 60 * DAY) delete manual[id];
  manual[order_id] = on ? { at: now, text: quote(text), by } : { off_at: now, by };
  await kv.setJSON('manual', manual);
  return manual[order_id];
}

/** Goes in front of other orders? Not when the customer asked to cancel: someone decides that first. */
const goesFirst = (mark) => !!mark && mark.cancel !== true && mark.old !== true;

// Owner, 1 Jan 2027: "filter orders which are either cancelled / too old (past 20 days)".
// Counted in whole days, the number every list shows.
const MAX_DAYS = 20;
const tooOld = (createdAt, now = Date.now()) => Math.floor((now - Date.parse(createdAt)) / DAY) > MAX_DAYS;

/** Pure. Not Picked Up rows with their complaint; one on an order past 20 days is marked `old` and does not go first. */
function withComplaints(rows, marks, now = Date.now()) {
  return rows.map((r) => {
    const mark = (marks || {})[r.order_id];
    return mark ? { ...r, complaint: { ...mark, ...(tooOld(r.created_at, now) ? { old: true } : {}) } } : r;
  });
}

/** Pure. Complaints first, each group keeping the order it came in. */
function complaintsFirst(list, marks, idOf = (x) => x.order_id) {
  const first = (x) => goesFirst((marks || {})[idOf(x)]);
  return [...list.filter(first), ...list.filter((x) => !first(x))];
}

module.exports = {
  STORE, readMessage, orderRefs, refOf, ownWords, mailText, eventsFrom, fold, foldAll, joinMarks,
  readChats, readTickets, readMail, mailDeps, addHeard, heardSaid, bothMarks, TEAM, last10, scan, readMarks, setByHand, goesFirst, tooOld, MAX_DAYS, withComplaints, complaintsFirst, store, readJSON,
};

/**
 * Owner, 26 Dec 2026: on the WhatsApp bot, someone who asks for a human agent
 * is given 92171 75546. Nobody else is.
 */
const test = require('node:test');
const assert = require('node:assert');
const H = require('./human-agent');
const AQ = require('./agent-queue');

const GOOD = 'Sure! You can talk to our team directly on WhatsApp at +91 92171 75546 👉 https://wa.me/919217175546 Please send your order ID there. The next available agent will also reply to you here. 🙏 [HUMAN] [ESCALATE]';

test('who is asking for a person: English, Hinglish, Hindi', () => {
  for (const t of [
    'Can I talk with human?', 'Please connect to your agent', 'Can you get a human to reply to me',
    'Can you connect me with any customer support representative', 'I want to speak to a real person', 'talk to agent',
    'agent', 'Human please', 'customer care', 'Customer care number', 'give me your number', 'share your contact number',
    'I need an agent', 'let me talk to your manager', 'connect me to someone',
    'Can you send me any mobile number to whom I can talk??', 'I want to speak with whoever is dealing with this', 'How can I get the contact at costumer care',
    'agent se baat karni hai', 'kisi se baat karwao', 'mujhe baat karni hai', 'manager se baat karao', 'apna number do', 'customer care ka number',
    'एजेंट से बात करनी है', 'मुझे बात करनी है', 'अपना नंबर दो',
  ]) assert.equal(H.asksForHuman(t), true, t);
});

test('who is not', () => {
  for (const t of [
    'Where is my order?', 'The delivery agent did not call me',
    'I got a call from the delivery agent', 'please talk to delivery agent', 'I want a human body book', 'Human Acts by Han Kang',
    'Sapiens: A Brief History of Humankind', 'my contact number is 9800000001', 'what is my order number', 'tracking number do',
    'customer support no response since 3 days', 'your team no one replied', 'refund kab milega', 'How to Talk to Anyone', 'Give me delivery boy number', "I'm not able to contact courier", 'nobody is even contacting me', '', null,
  ]) assert.equal(H.asksForHuman(t), false, String(t));
});

test('they asked: the number goes out and the chat is still handed over', () => {
  const out = H.finalReply({ reply: GOOD, userMessage: 'agent please', mayShare: true });
  assert.match(out, /\+91 92171 75546/);
  assert.match(out, /wa\.me\/919217175546/);
  assert.match(out, /next available agent/);
  assert.match(out, /\[ESCALATE\]$/);
  assert.doesNotMatch(out, /HUMAN\]/);
  // The model tagged it but forgot to hand over.
  assert.match(H.finalReply({ reply: 'Our team is on +91 92171 75546 [HUMAN]', userMessage: 'x', mayShare: true }), /\[ESCALATE\]$/);
});

test('they asked but the model left the number out, or wrote another link: the right one is added', () => {
  const plain = H.finalReply({ reply: `Sure! ${AQ.WAIT_TEXT} [ESCALATE]`, userMessage: 'I want to talk to a human', mayShare: true });
  assert.ok(plain.includes(H.NUMBER_LINE)); assert.match(plain, /\[ESCALATE\]$/); assert.match(plain, /^Sure!/);
  const wrong = H.finalReply({ reply: 'Sure. Message us at https://wa.me/919800000001 now. [HUMAN] [ESCALATE]', userMessage: 'agent', mayShare: true });
  assert.doesNotMatch(wrong, /9800000001/); assert.ok(wrong.includes(H.NUMBER_LINE)); assert.match(wrong, /\[ESCALATE\]$/);
  // Answered normally and also asked for the number: number added, no hand-over forced.
  const both = H.finalReply({ reply: 'Your order is out for delivery 📦', userMessage: 'where is it? also share your contact number', mayShare: true });
  assert.match(both, /out for delivery/); assert.match(both, /92171 75546/); assert.doesNotMatch(both, /ESCALATE/);
});

test('they did not ask: no number, as before', () => {
  const out = H.finalReply({ reply: 'Refunds are looked at by our team. Message https://wa.me/919217175546 [ESCALATE]', userMessage: 'refund kab milega', mayShare: true });
  assert.doesNotMatch(out, /9217|wa\.me/); assert.match(out, /next available agent/); assert.match(out, /\[ESCALATE\]$/);
  assert.equal(H.finalReply({ reply: 'It ships tomorrow.', userMessage: 'when?', mayShare: true }), 'It ships tomorrow.');
});

test('Instagram and "Belonging" customers never get it, even when they ask', () => {
  const out = H.finalReply({ reply: GOOD, userMessage: 'agent please', mayShare: false });
  assert.doesNotMatch(out, /9217|92171|wa\.me|HUMAN\]/);
  assert.match(out, /next available agent/); assert.match(out, /\[ESCALATE\]$/);
});

test('a chat already waiting: asking again gets the number once a day, until an agent joins', async () => {
  const no = async () => false; const yes = async () => true;
  const waiting = { chat: '919800000001', joined_at: null };
  const ok = { entry: waiting, sentRecently: no, isBelonging: no };
  assert.match(await H.waitingReply('hello? connect me to an agent', ok), /92171 75546[\s\S]*next available agent/);
  assert.equal(await H.waitingReply('hello?', ok), null);
  assert.equal(await H.waitingReply('agent please', { ...ok, sentRecently: yes }), null);
  assert.equal(await H.waitingReply('agent please', { ...ok, isBelonging: yes }), null);
  assert.equal(await H.waitingReply('agent please', { ...ok, entry: { ...waiting, joined_at: '2026-12-26T05:00:00Z' } }), null);
  assert.equal(await H.waitingReply('agent please', { ...ok, entry: null }), null, 'a person took over by hand');
});

test('the prompt: number only for people who ask, and the bot is wired to these rules', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'whatsapp-bot.js'), 'utf8');
  assert.match(src, /give that number ONLY when the customer asks for a human/);
  assert.match(src, /humanAgent\.finalReply\(\{ reply: text, userMessage, mayShare: !instagram && !belonging \}\)/);
  assert.match(src, /teamNumberWhileWaiting\(from, userText\)/);
});

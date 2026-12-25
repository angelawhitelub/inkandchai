/**
 * "I want to talk to a person" in the WhatsApp bot.
 *
 * Owner, 26 Dec 2026: a customer who ASKS for a human agent is given the team's
 * WhatsApp number 92171 75546. This replaces the 25 Nov 2026 rule that nobody
 * gets it. Every other reply still goes through belonging-guard's scrub(), so a
 * hand-over the customer did not ask for never carries the number, and people
 * asking about "Belonging" never get it at all (belonging-guard, 17 Nov).
 *
 * The chat still joins the Bot Inbox agent queue, so nobody is lost if they stay.
 *
 * Who counts as asking: the model marks the reply [HUMAN] (any language), or
 * asksForHuman() reads it in the message itself (English, Hinglish, Hindi).
 */
'use strict';

const guard = require('./belonging-guard');
const agentQueue = require('./agent-queue');

const NUMBER = '+91 92171 75546';
const LINK = 'https://wa.me/919217175546';
const TAG = '[HUMAN]';
const TAG_RE = /\s*\[HUMAN\]/gi;
const NUMBER_LINE = `You can talk to our team directly on WhatsApp at ${NUMBER} 👉 ${LINK} Please send your order ID there. Phone calls are answered from 4 PM to 5 PM.`;
const TEAM_LINK_RE = /(?:https?:\/\/)?wa\.me\/\+?919217175546(?!\d)(?:\?\S*)?/gi;

// The courier's people are not ours: "the delivery agent did not call me".
const COURIER_RE = /\b(?:delivery|courier|pick\s?-?up|shipping|dispatch|postal|xpress\s?bees|delhivery|ekart|dtdc)\s+(?:agent|person|boy|executive|guy|man|partner|team|staff|rider|customer\s+(?:care|support|service))s?\b/gi;

const PERSON = '(?:humans?|agents?|whoever|representatives?|executives?|real\\s+person|person|someone|somebody|manager|owner|staff|team\\s+member|(?:your|the|support)\\s+team|(?:customer|live|human)\\s+(?:care|support|service))';
const ASKS = [
  // talk to an agent, connect me with your team, transfer to a manager
  new RegExp(`\\b(?:talk|speak|chat|connect|transfer|contact)\\b[^.?!\\n]{0,30}\\b${PERSON}\\b`, 'i'),
  // I want / get me a human (but not "I want a human body book")
  /\b(?:get|give|need|want|have)\s+(?:me\s+|to\s+)?(?:an?|any|some|your)\s+(?:real\s+|live\s+|actual\s+)?(?:human|agent|person|representative|executive)(?=\s*(?:$|[.?!,\n])|\s+(?:to|for|who|please|pls|plz|here|now|agent|support|help|representative|person)\b)/i,
  /\b(?:human|live|support|customer\s+(?:care|support|service))\s+(?:agent|representative|executive|person)\b/i,
  // the message is only that word
  /^\W*(?:human|agent|live\s+agent|representative|executive|customer\s+(?:care|support|service)|real\s+person|operator)(?:\s+(?:please|pls|plz|chahiye|number|no))?\W*$/i,
  // your number, customer care number
  /\b(?:your|customer\s+(?:care|support|service)|support|help\s?line|team(?:'s)?)\s+(?:contact\s+|phone\s+|mobile\s+|calling\s+|whats\s?app\s+)?(?:number\b|no\b(?=\.?\s*(?:$|[?!,]|please|pls|plz|send|share|give|do\b|de\b|dedo|dijiye|chahiye|bhej|kya)))/i,
  // any number I can talk to, how do I contact customer care
  /\b(?:any|a|some)\s+(?:mobile|phone|contact|calling|whats\s?app)\s+(?:number|no)\b[^.?!\n]{0,20}\b(?:talk|speak|call|contact)\b/i,
  /\bcontact\b[^.?!\n]{0,12}\bcustomer\s+(?:care|support|service)\b/i,
  // Hinglish: agent se baat, kisi se baat karni hai, baat karwao, apna number do
  /\b(?:agent|human|insaan|insan|kisi|manager|owner|customer\s+care|aap\s?se|team)\s+(?:se|say|ko)?\s*(?:mujhe\s+)?(?:baat|bat)\b/i,
  /\b(?:baat|bat)\s+(?:kar(?:ni|na|wao|vao|wa|va|ao)|kr(?:ni|na|wao|vao))\b/i,
  /\b(?:apna|aapka|apka|customer\s+care\s+(?:ka|ki))\s+(?:contact\s+|phone\s+|mobile\s+|whats\s?app\s+)?(?:number\b|no\b(?=\.?\s*(?:$|[?!,]|please|pls|plz|send|share|give|do\b|de\b|dedo|dijiye|chahiye|bhej|kya)))/i,
  // Hindi
  /(?:एजेंट|इंसान|कस्टमर\s*केयर|मैनेजर|किसी)\s*(?:से|को)?[^।?!\n]{0,12}बात|बात\s*कर(?:नी|ना|वा|ा)|(?:अपना|आपका|कस्टमर\s*केयर\s*(?:का)?)\s*(?:फ़ोन|फोन|मोबाइल)?\s*नंबर/,
];

/** Is this customer asking for a person, or for a number to reach one? */
function asksForHuman(text) {
  const t = String(text || '').replace(COURIER_RE, ' ').replace(/\bcostum[ea]r\b/gi, 'customer').replace(/\s+/g, ' ').trim();
  return !!t && ASKS.some((re) => re.test(t));
}

/** Did the model mark this reply as "the customer asked for a person"? */
const tagged = (reply) => /\[HUMAN\]/i.test(String(reply || ''));
const untag = (reply) => String(reply || '').replace(TAG_RE, '').trim();

/** Holds the team number, and no other link that scrub() would remove. */
function numberIsRight(reply) {
  const rest = String(reply || '').replace(TEAM_LINK_RE, ' ');
  return guard.NUMBER_RE.test(rest) && !guard.LINK_RE.test(rest);
}

/** The reply to someone who asked for a person: always carries the right number, and is always handed over. */
function withNumber(reply) {
  const text = untag(reply);
  if (numberIsRight(text)) return tagged(reply) && !text.includes('[ESCALATE]') ? `${text} [ESCALATE]` : text;
  const clean = guard.scrub(text);
  const escalate = clean.includes('[ESCALATE]') || tagged(reply);
  // scrub() may have put its own "next available agent" line in; the number goes first.
  const body = clean.replace(/\[ESCALATE\]/g, '').replace(agentQueue.WAIT_TEXT, '').replace(/\n{3,}/g, '\n\n').trim();
  return `${[body, NUMBER_LINE].filter(Boolean).join('\n\n')}${escalate ? ' [ESCALATE]' : ''}`;
}

/** What the bot finally says. `mayShare` is false on Instagram and for "Belonging" customers. */
function finalReply({ reply, userMessage, mayShare }) {
  if (mayShare && (tagged(reply) || asksForHuman(userMessage))) return withNumber(reply);
  return guard.scrub(untag(reply));
}

/**
 * A chat already waiting for an agent: the bot is silent there, so someone who
 * asks for a person again would hear nothing. Give them the number, once a day,
 * and only while no agent has joined (deps.entry is the agent-queue entry).
 */
async function waitingReply(userText, { entry, isBelonging, sentRecently }) {
  if (!entry || entry.joined_at || !asksForHuman(userText)) return null;
  if (await sentRecently()) return null;
  if (await isBelonging()) return null;
  return `${NUMBER_LINE}\n\n${agentQueue.WAIT_TEXT}`;
}

module.exports = { NUMBER, LINK, TAG, NUMBER_LINE, asksForHuman, tagged, untag, withNumber, finalReply, waitingReply };

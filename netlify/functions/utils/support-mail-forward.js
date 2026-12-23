'use strict';

/**
 * Which emails in the support@ mailbox are from customers, and how each one is
 * passed on to the care team (owner, 23 Dec 2026: "forward all customers emails
 * which are received on support@inkandchai.in").
 *
 * Only customer mail leaves the mailbox. Sign-in codes, payment companies,
 * couriers, newsletters and our own notices stay where they are: the same
 * mailbox gets those, and the care team reads theirs outside the company. On
 * 23 Dec a list of known companies let 39 Cashfree emails through (their other
 * domain), so a business address now counts only if it has an order with us.
 * The addresses live in the secret SUPPORT_MAIL_FORWARD_TO, never in this
 * (public) repository. Empty = nothing is forwarded.
 */

const crypto = require('crypto');

const MAX_BYTES = 18 * 1024 * 1024;      // bigger ones get a short note instead
const HEADERS = ['From', 'To', 'Cc', 'Delivered-To', 'Reply-To', 'Subject', 'Date', 'Auto-Submitted', 'Precedence', 'List-Unsubscribe', 'List-Id', 'X-Autoreply', 'X-Ink-Forwarded'];

const OWN = /@(?:[a-z0-9-]+\.)*(?:inkandchai\.in|paperbound\.in)$/;
const PERSONAL = /@(?:gmail|googlemail|yahoo|ymail|rocketmail|outlook|hotmail|live|msn|icloud|me|mac|aol|proton|protonmail|pm|rediffmail|rediff|zohomail|gmx|fastmail|tutanota|yandex)\.[a-z.]{2,8}$/;
const ROBOT = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?|updates?|news(?:letter)?s?|marketing|promo(?:tions)?|mailer|info-?mailer|automated|system)(?:[-_.+0-9a-z]*)@/;
const COLLEGE = /\.(?:edu|ac|edu\.[a-z]{2}|ac\.[a-z]{2})$/;
// Companies we deal with, by any of their domains (cashfreemail.com, gocashfree.com).
// Their people write too (disputes, KYC), and that is for the owner.
const COMPANY = /@[^@]*(?:razorpay|phonepe|cashfree|paytm|payu|ccavenue|stripe|paypal|xpressbees|nimbuspost|dtdc|delhivery|ekart|shadowfax|bluedart|ithink|shiprocket|indiapost|google|youtube|facebook|instagram|whatsapp|cloudflare|github|supabase|openai|anthropic|shopify|mailjet|amazon|flipkart|meesho)/;
const SECRETIVE = /\b(?:otp|one[- ]time|verification code|security code|passcode|password reset|reset your password|security alert|new sign[- ]?in|log[- ]?in attempt)\b/i;

function forwardTo(env = process.env) {
  return [...new Set(String(env.SUPPORT_MAIL_FORWARD_TO || '').split(/[\s,;]+/).map((e) => e.trim().toLowerCase()))]
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && !OWN.test(e));
}

/** Gmail metadata headers → { from: '…', 'delivered-to': '…' } */
function headerMap(list) {
  const out = {};
  for (const h of list || []) {
    const k = String(h.name || '').toLowerCase();
    out[k] = out[k] ? `${out[k]}, ${h.value}` : String(h.value || '');
  }
  return out;
}

function addressOf(value) {
  const s = String(value || '');
  const m = s.match(/<([^<>\s]+@[^<>\s]+)>/) || s.match(/([^\s<>,;"']+@[^\s<>,;"']+)/);
  return m ? m[1].trim().toLowerCase() : '';
}

function decodeWords(value) {
  return String(value || '').replace(/(=\?[^?]+\?[bqBQ]\?[^?]*\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (all, charset, enc, text) => {
      try {
        const bytes = /b/i.test(enc) ? Buffer.from(text, 'base64')
          : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
        return new TextDecoder(charset.toLowerCase()).decode(bytes);
      } catch { return all; }
    });
}

function nameOf(value) {
  return decodeWords(String(value || '').replace(/<[^>]*>/g, '')).replace(/["\r\n]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** { ok, why, ask }: is this a customer? `ask`: only if this address has an order. */
function isCustomerMail(h, { support, team = [] }) {
  const from = addressOf(h.from);
  if (!from) return { ok: false, why: 'no sender' };
  if (h['x-ink-forwarded']) return { ok: false, why: 'already forwarded' };
  if (OWN.test(from) || from === support) return { ok: false, why: 'our own email' };
  if (team.includes(from)) return { ok: false, why: 'from the team' };
  // Written to another of our addresses that ends up in the same mailbox.
  const visible = `${h.to || ''}, ${h.cc || ''}`.toLowerCase().match(/[^\s<>,;"']+@inkandchai\.in/g) || [];
  if (visible.length && !visible.some((a) => a === support || /^(?:support|refunds?|help|care|orders?|contact|hello|info)@/.test(a))) return { ok: false, why: 'written to another address' };
  const auto = String(h['auto-submitted'] || '').trim().toLowerCase();
  if ((auto && auto !== 'no') || h['x-autoreply']) return { ok: false, why: 'automatic email' };
  if (/bulk|list|junk|auto_reply/i.test(h.precedence || '') || h['list-unsubscribe'] || h['list-id']) return { ok: false, why: 'newsletter' };
  if (ROBOT.test(from)) return { ok: false, why: 'automatic sender' };
  if (PERSONAL.test(from)) return { ok: true, why: 'personal email address' };
  if (COMPANY.test(from)) return { ok: false, why: 'company we deal with' };
  if (SECRETIVE.test(decodeWords(h.subject))) return { ok: false, why: 'looks like a sign-in code' };
  if (COLLEGE.test(from)) return { ok: true, why: 'college address' };
  return { ok: false, ask: true, why: 'business address with no order' };
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const words = (s) => `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
const b64Lines = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();

/** The top headers of a raw email (still folded) and where its body starts. */
function splitRaw(raw) {
  let at = raw.indexOf('\r\n\r\n'); let gap = 4;
  const lf = raw.indexOf('\n\n');
  if (at < 0 || (lf >= 0 && lf < at)) { at = lf; gap = 2; }
  if (at < 0) return { lines: [], body: raw };
  const lines = [];
  for (const l of raw.subarray(0, at).toString('latin1').split(/\r?\n/)) {
    if (/^[ \t]/.test(l) && lines.length) lines[lines.length - 1] += `\r\n${l}`;
    else lines.push(l);
  }
  return { lines, body: raw.subarray(at + gap) };
}

function banner({ from, name, date, support, note }) {
  return `<div style="font-family:Arial,sans-serif;font-size:13px;line-height:1.6;color:#444;background:#f6f1e7;border-left:4px solid #b8860b;padding:10px 14px;margin:0 0 14px">`
    + `<strong>Customer email to ${esc(support)}</strong><br/>From: ${esc(name ? `${name} (${from})` : from)}${date ? `<br/>Sent: ${esc(date)}` : ''}`
    + `<br/>Press Reply to answer the customer. They will see the email address you reply from.${note ? `<br/><strong>${esc(note)}</strong>` : ''}</div>`;
}

/**
 * The email to the team: our short header, then the customer's own message with
 * its photos and files exactly as they sent it.
 */
function buildForward({ raw, headers: h, to, support, note, boundary = `iac-${crypto.randomBytes(12).toString('hex')}` }) {
  const from = addressOf(h.from);
  const reply = addressOf(h['reply-to']) || from;
  const name = nameOf(h.from);
  const subject = decodeWords(h.subject).replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || '(no subject)';
  const head = [
    `From: ${words(`${name || from} via Ink & Chai support`)} <${support}>`,
    `To: ${to.join(', ')}`,
    `Reply-To: ${reply}`,
    // "Fwd:" and no References, so it never joins the customer's own thread in
    // the support mailbox: a Reply there would go to the team, not the customer.
    `Subject: ${words(`Fwd: ${subject}`)}`,
    'X-Ink-Forwarded: 1',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];
  const top = `${head.join('\r\n')}\r\n\r\n--${boundary}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Lines(banner({ from, name, date: h.date, support, note }))}\r\n`;
  if (!raw) return Buffer.from(`${top}--${boundary}--\r\n`, 'latin1');
  const { lines, body } = splitRaw(raw);
  const keep = lines.filter((l) => /^content-(?:type|transfer-encoding|disposition|language):/i.test(l));
  if (!keep.some((l) => /^content-type:/i.test(l))) keep.unshift('Content-Type: text/plain; charset=utf-8');
  return Buffer.concat([Buffer.from(`${top}--${boundary}\r\n${keep.join('\r\n')}\r\n\r\n`, 'latin1'), body, Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1')]);
}

module.exports = { MAX_BYTES, HEADERS, forwardTo, headerMap, addressOf, nameOf, decodeWords, isCustomerMail, splitRaw, buildForward };

/**
 * RTO: before refunding a prepaid order that came back to us, ask the customer
 * on WhatsApp and by email whether they still want the books.
 *
 * Owner's rules (25 Oct 2026, changed 29 Dec 2026):
 *   - Prepaid only (not COD, not partial COD, not a free replacement).
 *   - The question goes out as soon as the courier marks the order RTO: on
 *     WhatsApp and by email (signed link to /rto-answer/).
 *   - YES  → the same books ship again free, as a new replacement-style order
 *            (IC-R-…, cart_items[0]._replacement.original_order_id), and no
 *            refund. It never goes with a courier that already returned it
 *            (_replacement.avoid_couriers, utils/avoid-courier). The address is
 *            confirmed first; no reply to that for 24 h = the address shown.
 *   - NO   → what they paid less ₹154, as soon as the parcel is back with us.
 *   - Silence → the same refund, 48 h after the question AND the parcel's return,
 *            whichever is later, and only if both messages went out (utils/rto-ask).
 *   - ₹154 is for a parcel up to 500 g. Two books or more: the customer is asked
 *            too, but the refund waits for the owner's figure.
 *   - A customer who already said "cancel" when the delivery failed is not asked.
 *
 * Everything lives on the original order row (sql/orders_rto_reship.sql):
 *   rto_offer_sent_at     when the question last went out on a new channel
 *   rto_offer_state       sent → confirm_address → reshipping → reship
 *                         sent | confirm_address → refund
 *   rto_offer_updated_at  last change
 *   rto_reship_address    a new address the customer typed, if any
 *   rto_reship_phone      a new phone number the customer typed, if any
 *   rto_reship_order_id   the IC-R-… order created on YES
 *   rto_back_at           when the courier's delivered-back scan was first seen
 *
 * The question is closed the moment any refund starts (refund_id or refund_state
 * set), whether by the job or by the owner's Refund button, so a late YES can
 * never get both the books and the money.
 *
 * Without WHATSAPP_RTO_RESHIP_TEMPLATE (an approved template, see offerParams for
 * its four body variables) WhatsApp reaches only customers who wrote to us in
 * the last 23 hours; the email goes to everyone.
 */

const rto = require('./rto-refund');
const { isReplacementOrder } = require('./replacement-order');
const { isPartialCodOrder } = require('./missing-books');
const { pickPincode } = require('./np-normalize');
const rtoAsk = require('./rto-ask');
const { avoidAfterReturn, namesOf } = require('./avoid-courier');

const OPEN_STATES = ['sent', 'confirm_address'];
const HOLD_MS = 48 * 3600 * 1000;
const CONFIRM_MS = 24 * 3600 * 1000;      // YES, then silence about the address
const STUCK_MS = 30 * 60 * 1000;          // a new order that never finished being made
const WA_WINDOW_MS = 23 * 3600 * 1000;    // WhatsApp's free-text window, less an hour
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BUTTONS = ['Send it again', 'Cancel and refund'];
const OFFER_COLUMNS = 'rto_offer_sent_at, rto_offer_state, rto_offer_updated_at, rto_reship_address, rto_reship_phone, rto_reship_order_id, rto_back_at';

function offerTemplate() {
  return String(process.env.WHATSAPP_RTO_RESHIP_TEMPLATE || '').trim();
}

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const rs = (paise) => (Math.round(paise) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });

/** A column the SQL has not added yet: callers treat the feature as off. */
function missingColumn(error) {
  return !!error && /rto_(offer|reship|back)/.test(String(error.message || error));
}

function booksLine(order, max = 80) {
  const cart = Array.isArray(order.cart_items) ? order.cart_items : [];
  const s = cart.map(i => {
    const q = Math.max(1, Number(i.qty || i.quantity) || 1);
    return `${String(i.title || i.name || 'Book').trim()}${q > 1 ? ` × ${q}` : ''}`;
  }).join(', ');
  return s.length > max ? `${s.slice(0, max - 1)}…` : (s || 'your books');
}

/** Why this order may or may not get the offer. */
function offerEligible(order) {
  if (!order) return { ok: false, reason: 'no order' };
  if (String(order.status || '') !== 'rto') return { ok: false, reason: `status ${order.status}` };
  if (order.rto_offer_sent_at) return { ok: false, reason: 'offer already sent' };
  if (order.refund_id || order.refund_state) return { ok: false, reason: 'refund already started' };
  if (isReplacementOrder(order)) return { ok: false, reason: 'free replacement' };
  if (!rto.gatewayFor(order.razorpay_payment_id)) return { ok: false, reason: 'COD' };
  if (isPartialCodOrder(order)) return { ok: false, reason: 'partial COD' };
  if (order.late_cancel_at) return { ok: false, reason: 'the customer cancelled after pickup; that refund has its own rule' };
  if (saidCancel(order)) return { ok: false, reason: 'the customer already said cancel when the delivery failed' };
  // A booking no courier ever collected goes back to Unshipped by itself (utils/courier-reship).
  if ('shipment_moved_at' in order && !order.shipment_moved_at && !order.rto_back_at) return { ok: false, reason: 'the parcel never left us' };
  return { ok: true };
}

/** They answered the failed-delivery question with "cancel" (utils/delivery-failed-ask). */
const saidCancel = (order) => String((order && order.delivery_failed_choice) || '') === 'cancel';

const firstName = (order) => String(order.customer_name || '').trim().split(/\s+/)[0] || 'there';
const isHeavy = (order) => rto.rtoRefundFor(order).parcel.tier === 'heavy';

/** The refund in words, for a sentence: "₹345 (₹499 paid, less ₹154 courier charges)". */
function refundWords(order) {
  const calc = rto.rtoRefundFor(order);
  // No agreed figure above 500 g: never quote one.
  if (calc.parcel.tier === 'heavy') return 'what you paid, less the courier charges';
  if (calc.refund <= 0) return `₹0 (the ₹${rs(calc.gross)} you paid is less than the ₹${rs(calc.deduction)} courier charges)`;
  return `₹${rs(calc.refund)} (₹${rs(calc.gross)} paid, less ₹${rs(calc.deduction)} courier charges)`;
}

/** Template body: {{1}} first name, {{2}} order id, {{3}} books, {{4}} the refund in words. */
function offerParams(order) {
  return [firstName(order), String(order.razorpay_order_id || order.id), booksLine(order, 60), refundWords(order)];
}

const silenceLine = (order) => (isHeavy(order)
  ? 'If we do not hear from you, our team will arrange the refund after the parcel reaches us.'
  : 'If we do not hear from you, we will process the refund after the parcel reaches us.');

/** The same words as the template, for the chat log and the free-text message. Pure. */
function offerText(order) {
  const [name, id, books, refund] = offerParams(order);
  return `Hi ${name}, your Ink & Chai order ${id} (${books}) could not be delivered and is on its way back to us. `
    + `Would you like us to send it again at no extra cost, or cancel it and refund ${refund}? ${silenceLine(order)}`;
}

const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The email: { subject, html }. Both buttons open the page; nothing is decided by opening it. Pure. */
function offerEmail(order) {
  const [name, id, , refund] = offerParams(order);
  const link = rtoAsk.linkFor(id);
  const btn = (href, label, solid) => `<a href="${esc(href)}" style="display:inline-block;margin:0 8px 10px 0;padding:12px 20px;border:1px solid #8a6a1f;text-decoration:none;font-weight:bold;${solid ? 'background:#c9a84c;color:#1a1408;' : 'color:#8a6a1f;'}">${label}</a>`;
  return {
    subject: `Your order ${id} is coming back to us: send it again or refund?`,
    html: `<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:24px;color:#2b2118;line-height:1.6;">
  <h2 style="font-weight:400;color:#8a6a1f;margin:0 0 12px;">Ink &amp; Chai</h2>
  <p>Hi ${esc(name)},</p>
  <p>Your order <strong>${esc(id)}</strong> (${esc(booksLine(order, 200))}) could not be delivered and is on its way back to us. What would you like us to do?</p>
  <p><strong>Send it again</strong> at no extra cost, with a different courier. You can correct the address or phone number.<br>
     <strong>Cancel it</strong> and get a refund of ${esc(refund)}, to the account you paid from.</p>
  <p>${btn(`${link}&a=again`, 'Send it again', true)}${btn(`${link}&a=refund`, 'Cancel and refund', false)}</p>
  <p style="font-size:13px;color:#6b5a48;">${esc(silenceLine(order))}</p>
  <p>Sorry for the trouble,<br>Ink &amp; Chai</p>
</div>`,
  };
}

/** Which channels are still to do for this order. Pure. */
function channelsToDo(order, rec, { template, optedOut, windowOpen, canButton } = {}) {
  const email = rec.email_at || (rec.email_tries || 0) >= rtoAsk.EMAIL_TRIES ? null
    : EMAIL_RE.test(String(order.customer_email || '').trim()) ? 'email' : null;
  let wa = null; let waNone = '';
  if (!rec.wa_at) {
    if (last10(order.customer_phone).length < 10) waNone = 'no phone';
    else if (optedOut) waNone = 'opted out of WhatsApp';
    else if ((rec.wa_tries || 0) < rtoAsk.WA_TRIES) wa = template ? 'template' : (windowOpen && canButton ? 'buttons' : null);
  }
  return { email, wa, waNone };
}

/**
 * Asks every eligible RTO order that has not been fully asked, and finishes the
 * YESes that went quiet. A later run adds the channel an earlier one could not
 * use (the template was not set yet), which restarts the 48 hours.
 * deps { supabase, send({to,template,params}), sendButtons(to,text,titles),
 *        sendEmail({to,subject,html}), isOptedOut(db,phone), lastInboundAt(db,phone),
 *        logMessage(phone,text), ownerAlert(text), askStore, now }
 */
async function sendOffers(deps, opts = {}) {
  const { supabase } = deps;
  const now = deps.now ? deps.now() : Date.now();
  const template = opts.template != null ? opts.template : offerTemplate();
  const dryRun = !!opts.dryRun;
  const days = opts.days || 90;
  const max = opts.max || 30;
  const summary = { dry_run: dryRun, template: template || null, sent: [], would_send: [], reshipped: [], on_hold: [], skipped: [], failed: [] };

  const { data, error } = await supabase.from('orders').select('*')
    .eq('status', 'rto')
    .is('refund_id', null)
    .is('refund_state', null)
    .not('razorpay_payment_id', 'is', null)
    .gte('created_at', new Date(now - days * 86400000).toISOString())
    .order('created_at', { ascending: true })
    .limit(1000);
  if (error) throw new Error(error.message);
  const held = await rtoAsk.heldBacklog(supabase, { ...deps, dryRun });

  for (const order of data || []) {
    const id = String(order.razorpay_order_id || order.id);
    const state = order.rto_offer_state || '';
    const skip = (reason) => summary.skipped.push({ order_id: id, reason });
    if (state === 'refund' || state === 'reship') continue;
    if (state === 'confirm_address' || state === 'reshipping') {
      if (dryRun) { skip('the customer wants it again; address being confirmed'); continue; }
      try {
        const out = await finishQuietYes(deps, order, now);
        if (out && out.replacement_id) summary.reshipped.push({ order_id: id, new_order: out.replacement_id });
      } catch (e) { summary.failed.push({ order_id: id, error: String(e.message || e).slice(0, 160) }); }
      continue;
    }
    if (!state) {
      const elig = offerEligible(order);
      if (!elig.ok) { skip(elig.reason); continue; }
      if (held.has(id.toUpperCase())) { summary.on_hold.push({ order_id: id }); continue; }
    }

    try {
      const rec = (await rtoAsk.getRecord(id, deps)) || {};
      const phone = order.customer_phone;
      const optedOut = !!(deps.isOptedOut && last10(phone).length === 10 && await deps.isOptedOut(supabase, phone));
      const windowOpen = !template && !rec.wa_at && !!deps.lastInboundAt && last10(phone).length === 10
        && now - (await deps.lastInboundAt(supabase, phone)) < WA_WINDOW_MS;
      const todo = channelsToDo(order, rec, { template, optedOut, windowOpen, canButton: !!deps.sendButtons });
      if (todo.waNone && !rec.wa_none) { rec.wa_none = todo.waNone; if (!dryRun && state) await rtoAsk.putRecord(id, rec, deps); }
      if (!todo.email && !todo.wa) {
        if (!state) skip(`could not be asked: ${todo.waNone || 'WhatsApp template not set'}, ${rec.email_tries ? 'email refused' : 'no email address'}`);
        continue;
      }
      if (dryRun) { summary.would_send.push({ order_id: id, channels: [todo.email, todo.wa && `whatsapp (${todo.wa})`].filter(Boolean), params: offerParams(order) }); continue; }
      if (summary.sent.length + summary.failed.length >= max) { skip('per-run cap; next run'); continue; }

      const stamp = new Date(now).toISOString();
      if (!state) {
        // Claim first: two overlapping runs cannot both message the customer.
        const { data: claimed, error: claimErr } = await supabase.from('orders')
          .update({ rto_offer_sent_at: stamp, rto_offer_state: 'sent', rto_offer_updated_at: stamp })
          .eq('id', order.id).eq('status', 'rto').is('rto_offer_state', null).is('refund_id', null).is('refund_state', null)
          .select('id');
        if (claimErr || !claimed || !claimed.length) { skip(claimErr ? `claim failed: ${claimErr.message}` : 'changed since it was read'); continue; }
      }
      // Counted before sending, so a crash in between cannot message them for ever.
      if (todo.email) rec.email_tries = (rec.email_tries || 0) + 1;
      if (todo.wa) rec.wa_tries = (rec.wa_tries || 0) + 1;
      const errors = [];
      let went = [];
      try {
        await rtoAsk.putRecord(id, rec, deps);
        if (todo.email) {
          const m = offerEmail(order);
          const r = await deps.sendEmail({ to: String(order.customer_email).trim(), ...m });
          if (r && r.ok) { rec.email_at = stamp; went.push('email'); } else errors.push(`email: ${(r && r.error) || 'refused'}`);
        }
        if (todo.wa) {
          const r = todo.wa === 'template'
            ? await deps.send({ to: phone, template, params: offerParams(order) })
            : await deps.sendButtons(phone, offerText(order), BUTTONS);
          const code = r && r.data && r.data.error && r.data.error.code;
          if (r && r.ok) {
            rec.wa_at = stamp; rec.wa_via = todo.wa; went.push('whatsapp');
            if (deps.logMessage) await Promise.resolve(deps.logMessage(phone, offerText(order))).catch(() => {});
          } else if (code === 'wa_blocked') rec.wa_none = 'number is on our WhatsApp block list';
          else errors.push(`whatsapp: ${(r && r.data && r.data.error && r.data.error.message) || (r && (r.error || r.status)) || 'send failed'}`);
        }
        await rtoAsk.putRecord(id, rec, deps);
      } catch (e) { errors.push(String(e.message || e)); }

      if (went.length) {
        summary.sent.push({ order_id: id, channels: went });
        // A second channel that went out later restarts the 48 hours.
        if (state) await transition(supabase, order, 'sent', { rto_offer_sent_at: stamp }).catch(() => {});
      } else if (!state) {
        // Nothing reached them: not asked, so the next run starts afresh.
        await supabase.from('orders')
          .update({ rto_offer_sent_at: null, rto_offer_state: null, rto_offer_updated_at: null })
          .eq('id', order.id).eq('rto_offer_state', 'sent')
          .then(() => {}, () => {});
      }
      if (errors.length) summary.failed.push({ order_id: id, error: errors.join('; ').slice(0, 200) });
    } catch (e) {
      summary.failed.push({ order_id: id, error: String(e.message || e).slice(0, 160) });
    }
  }
  return summary;
}

const NOT_MONEY = /(don'?t|do not|not|no|nahi|mat)\s+(want\s+)?(to\s+)?(a\s+|the\s+|my\s+|any\s+)?(refund|cancel|money back)|(refund|cancel)\s+(nahi|nahin|nhi|mat)\b/;
const MONEY = /refund|paise wapas|money back|\bcancel\b/;
const AGAIN = /send (it |them |the books? |my (order|books?) )?again|re-?ship|re-?send|still want|want (it|them|the books?|my (order|books?))\b|bhej do|bhejo|bhej dijiye/;
const ASKS = /^(why|when|how|what|where|who|will|kab|kyu|kyun|kyon|kaise|kahan)\b/;

/** YES / NO from a reply or a template button. null = something else, or not clear enough for money. */
function decisionOf(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[’`]/g, "'");
  if (!t) return null;
  const again = AGAIN.test(t);
  if (NOT_MONEY.test(t)) return again ? 'yes' : null;
  const money = MONEY.test(t);
  if (money && again) return null;                          // "refund or send again?"
  if (ASKS.test(t) || (money && /\?\s*$/.test(t))) return null; // a question about it is not an answer
  if (/\bnot (send|deliver)|(don'?t|do not|mat) (send|want|bhej)|nahi (chahiye|chaiye|bhej)/.test(t)) return 'no';
  if (money || /^(no|n|nope|nah|nahi|nahin|nhi|na|mat|❌|👎)(?![a-z])/.test(t)) return 'no';
  if (again || /^(yes|y|yeah|yup|yep|ok|okay|sure|please|haan|haanji|han|ha|ji|confirm|confirmed|✅|👍)(?![a-z])/.test(t)) return 'yes';
  return null;
}

/** An address the customer typed: needs a 6-digit pincode and some substance. */
function addressFrom(text) {
  const raw = String(text || '').trim();
  if (raw.length < 20) return null;
  const { pincode } = pickPincode(raw);
  if (!pincode) return null;
  const m = raw.match(/(?:\+?91[\s-]?)?\b([6-9]\d{9})\b/);
  const phone = m ? m[1] : '';
  const address = (m ? raw.replace(m[0], ' ') : raw)
    .replace(/^(yes|haan|ok|okay)\b[\s,.:-]*/i, '')
    .replace(/\b(phone|mobile|mob|ph|contact)( no\.?| number)?\s*[:\-]?\s*$/i, '')
    .replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();
  return { address, phone, pincode };
}

const shipAddress = (o) => o.rto_reship_address || o.customer_address || '';
const shipPhone = (o) => o.rto_reship_phone || last10(o.customer_phone);

/** The customer's offer still waiting for an answer, newest first. */
async function findOpenOffer(supabase, phone) {
  const key = last10(phone);
  if (key.length < 10) return null;
  const { data, error } = await supabase.from('orders')
    .select('*')
    .in('rto_offer_state', OPEN_STATES)
    .eq('status', 'rto')
    .is('refund_id', null)
    .is('refund_state', null)
    .order('rto_offer_sent_at', { ascending: false })
    .limit(100);
  if (error) {
    if (!missingColumn(error)) console.warn('[rto-reship] open offer lookup:', error.message);
    return null;
  }
  return (data || []).find(o => last10(o.customer_phone) === key) || null;
}

/** Moves the offer on, only from the state it was read in. */
async function transition(supabase, order, from, fields) {
  const { data, error } = await supabase.from('orders')
    .update({ ...fields, rto_offer_updated_at: new Date().toISOString() })
    .eq('id', order.id).eq('status', 'rto').eq('rto_offer_state', from).is('refund_id', null).is('refund_state', null)
    .select('id');
  if (error) throw new Error(error.message);
  return !!(data && data.length);
}

function replacementId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = Array.from({ length: 5 }, () =>
    'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');
  return `IC-R-${datePart}-${randPart}`;
}

/**
 * The free re-shipment: the same row shape admin-create-replacement writes, so
 * the unshipped list, the courier pushes (always prepaid for replacements) and
 * the RTO refund job's replacement check all see it with no special case. Booked
 * like any unshipped order (the 9 PM run or a Ship button), never with a
 * courier in avoid_couriers.
 */
async function createReshipOrder(supabase, order, { via = 'WhatsApp' } = {}) {
  const cart = (Array.isArray(order.cart_items) ? order.cart_items : []).map((src) => {
    const { _missing, _missing_at, _missing_qty, _missing_photos, _replacement, _payment, _clone, _split, ...rest } = src || {};
    return { ...rest };
  });
  if (!cart.length) throw new Error('the original order has no books on it');
  const originalId = String(order.razorpay_order_id || order.id);
  const avoid = avoidAfterReturn(order);
  cart[0]._replacement = {
    original_order_id: originalId,
    reason: 'rto_reship',
    reason_label: `Re-ship after RTO (customer said yes: ${via})`,
    note: `The parcel came back to us; the customer asked for it again (${via}). Free, no refund.${avoid.length ? ` Not with ${namesOf(avoid)}.` : ''}`,
    created_by: via === 'WhatsApp' ? 'whatsapp_bot' : 'rto_answer_page',
    ...(avoid.length ? { avoid_couriers: avoid } : {}),
    photos: [],
    requested_at: new Date().toISOString(),
  };
  const replId = replacementId();
  const { data, error } = await supabase.from('orders').insert({
    razorpay_order_id:     replId,
    razorpay_payment_id:   null,
    amount_paise:          0,
    status:                'replacement_pending',
    shipment_payment_type: 'prepaid',
    customer_name:         order.customer_name || '',
    customer_email:        order.customer_email || '',
    customer_phone:        shipPhone(order) || order.customer_phone || '',
    customer_address:      shipAddress(order),
    cart_items:            cart,
    ...(order.user_id ? { user_id: order.user_id } : {}),
    source:                'replacement',
  }).select('razorpay_order_id').single();
  if (error) throw new Error(error.message);
  return (data && data.razorpay_order_id) || replId;
}

function addressPrompt(order) {
  return `Please check where we should send it:\n\n📍 ${shipAddress(order) || '(no address on file)'}\n📞 ${shipPhone(order) || '(no phone on file)'}\n\n`
    + `Reply *YES* to ship it here, or type the correct full address with pincode (and a new phone number if it has changed). If we don't hear from you by this time tomorrow, we'll send it to this address.`;
}

function refundPromise(order) {
  const id = order.razorpay_order_id || order.id;
  const calc = rto.rtoRefundFor(order);
  if (calc.parcel.tier === 'heavy') {
    return `No problem, we've cancelled order ${id}. We'll refund what you paid, less the courier charges, once the parcel is back with us. Our team works out the charge for parcels with more than one book, so you'll get the exact amount in the refund message.`;
  }
  if (calc.refund <= 0) return `We've noted that you don't want order ${id} again. The courier charges (₹${rs(calc.deduction)}) were more than the ₹${rs(calc.gross)} you paid, so there is nothing left to refund.`;
  return `No problem, we've cancelled order ${id}. We'll refund ₹${rs(calc.refund)} (₹${rs(calc.gross)} paid, less ₹${rs(calc.deduction)} courier charges) to the account you paid from, within a day of the parcel reaching us. You'll get a message when it's done.`;
}

const noteAnswer = (order, choice, via, deps) => rtoAsk.patchRecord(order.razorpay_order_id || order.id,
  { answer: { choice, via, at: new Date().toISOString() } }, deps)
  .catch((e) => console.warn('[rto-reship] answer not noted:', e.message));

/** The customer wants the money. { ok, reply } -- ok false: it moved on meanwhile. */
async function chooseRefund(deps, order, { via = 'WhatsApp' } = {}) {
  if (!await transition(deps.supabase, order, order.rto_offer_state, { rto_offer_state: 'refund' })) return { ok: false };
  await noteAnswer(order, 'refund', via, deps);
  if (isHeavy(order) && deps.ownerAlert) {
    const calc = rto.rtoRefundFor(order);
    await deps.ownerAlert(`↩️ ${order.razorpay_order_id} wants a refund instead of a new parcel (${via}).\n${calc.parcel.books} books, ₹${rs(calc.gross)} paid: more than 500 g, so the ₹154 rule does not cover it. Set the amount in admin → RTO Refunds once it is back.`);
  }
  return { ok: true, reply: refundPromise(order) };
}

/**
 * The customer wants the books: make the new order. `fields` may carry a new
 * rto_reship_address / rto_reship_phone. A double tap finds the state already
 * moved on and creates nothing.
 * { ok, replacement_id, reply } | { ok: false, error? }
 */
async function chooseAgain(deps, order, { via = 'WhatsApp', fields = {} } = {}) {
  const { supabase } = deps;
  const id = order.razorpay_order_id || order.id;
  if (!await transition(supabase, order, order.rto_offer_state, { ...fields, rto_offer_state: 'reshipping' })) return { ok: false };
  const row = { ...order, ...fields };
  let replId;
  try {
    replId = await createReshipOrder(supabase, row, { via });
  } catch (e) {
    console.error('[rto-reship] create failed:', id, e.message);
    await transition(supabase, order, 'reshipping', { rto_offer_state: 'confirm_address' }).catch(() => {});
    if (deps.ownerAlert) await deps.ownerAlert(`⚠️ RTO re-ship for ${id} failed: ${e.message}. The customer said YES; it is tried again within a day.`);
    return { ok: false, error: e.message };
  }
  await recordReship(deps, row, replId, via);
  return {
    ok: true, replacement_id: replId,
    reply: `✅ Done! Your free re-shipment is order *${replId}* for ${booksLine(order)}.\n\n📍 ${shipAddress(row)}\n\nThere's nothing to pay. You'll get tracking on WhatsApp as soon as it's dispatched.`,
  };
}

async function recordReship(deps, order, replId, via) {
  const id = order.razorpay_order_id || order.id;
  await transition(deps.supabase, order, 'reshipping', { rto_offer_state: 'reship', rto_reship_order_id: replId })
    .catch((e) => console.error('[rto-reship] record failed:', id, e.message));
  await noteAnswer(order, 'again', via, deps);
  if (!deps.ownerAlert) return;
  const avoid = avoidAfterReturn(order);
  await deps.ownerAlert(`🔁 RTO re-ship: ${id} → ${replId} (${booksLine(order)}), free, no refund (${via}).\nShip to: ${shipAddress(order)} · ${shipPhone(order)}\n`
    + (avoid.length ? `It will not be booked with ${namesOf(avoid)}, which returned it.` : `⚠️ The first courier is not on record (${order.courier_name || 'no name'}, AWB ${order.tracking_id || 'none'}): pick a different one yourself.`));
}

/** YES, then nothing about the address for a day: send it to the address shown. Also mends a half-made order. */
async function finishQuietYes(deps, order, now = Date.now()) {
  const since = now - (Date.parse(order.rto_offer_updated_at || '') || 0);
  if (order.rto_offer_state === 'reshipping') {
    if (since < STUCK_MS) return null;
    const { data, error } = await deps.supabase.from('orders').select('razorpay_order_id')
      .eq('source', 'replacement').eq('cart_items->0->_replacement->>original_order_id', order.razorpay_order_id).limit(1);
    if (error) throw new Error(error.message);
    if (data && data.length) { await recordReship(deps, order, data[0].razorpay_order_id, 'WhatsApp'); return { replacement_id: data[0].razorpay_order_id }; }
    await transition(deps.supabase, order, 'reshipping', { rto_offer_state: 'confirm_address' });
    return null;
  }
  if (since < CONFIRM_MS) return null;
  return chooseAgain(deps, order, { via: 'WhatsApp' });
}

/**
 * Answers a customer's reply to the offer, in code. Returns { handled, reply }
 * where reply is the text to send; handled false lets the AI answer instead.
 * deps { supabase, ownerAlert(text) }
 */
async function handleOfferReply(deps, phone, text, { offer = null } = {}) {
  const { supabase } = deps;
  const order = offer || await findOpenOffer(supabase, phone);
  if (!order) return { handled: false };
  const id = order.razorpay_order_id || order.id;
  const state = order.rto_offer_state;
  const decision = decisionOf(text);

  // A typed address is checked before YES/NO: "No. 12, MG Road …" is an
  // address, and sending one at all means they want the books.
  const typed = addressFrom(text);
  if (typed) {
    const fields = { rto_reship_address: typed.address, rto_offer_state: 'confirm_address' };
    if (typed.phone) fields.rto_reship_phone = typed.phone;
    if (!await transition(supabase, order, state, fields)) return { handled: false };
    return { handled: true, reply: `Got it, thank you! 📝\n\n${addressPrompt({ ...order, ...fields })}` };
  }

  if (decision === 'no') {
    // "No" to "ship it here?" is about the address, not about the books.
    if (state === 'confirm_address' && !MONEY.test(String(text).toLowerCase())) {
      return { handled: true, reply: `No problem. Please type the correct full address with pincode for order ${id}, and a new phone number if it has changed. If you would rather have a refund, reply *REFUND*.` };
    }
    const out = await chooseRefund(deps, order);
    return out.ok ? { handled: true, reply: out.reply } : { handled: false };
  }

  if (decision !== 'yes') return { handled: false };

  if (state === 'sent') {
    if (!await transition(supabase, order, 'sent', { rto_offer_state: 'confirm_address' })) return { handled: false };
    return { handled: true, reply: `Great, we'll send ${booksLine(order)} again, free of charge 📚\n\n${addressPrompt(order)}` };
  }

  const out = await chooseAgain(deps, order);
  if (out.ok) return { handled: true, reply: out.reply, replacement_id: out.replacement_id };
  if (!out.error) return { handled: false };
  return { handled: true, reply: `Sorry, something went wrong on our side while creating the new shipment. We've been told and will send it as soon as it's sorted; you don't need to do anything.` };
}

/** A line for the AI, so a question in the middle of the offer is answered in context. */
function offerContext(order) {
  if (!order) return '';
  const id = order.razorpay_order_id || order.id;
  const ask = order.rto_offer_state === 'confirm_address'
    ? `The customer said they want it again. We are waiting for them to reply YES to ship to: ${shipAddress(order)} (phone ${shipPhone(order)}), or to type a corrected full address with pincode.`
    : `We asked whether they still want it (free re-shipment) or a refund of ${refundWords(order)}. No answer yet. ${silenceLine(order)}`;
  return `RTO RE-SHIP OFFER OPEN — order ${id} (${booksLine(order)}) was not delivered and is returning to us. ${ask} `
    + `Answer their question, then remind them to reply YES or NO. Never create an order or promise a refund yourself; their YES/NO reply is handled automatically.`;
}

/**
 * The refund job's view: may this verified-back order be refunded now?
 * `rec` is its utils/rto-ask record. Returns { hold: false, why } or
 * { hold: true, reason, markBack? }. Nobody is refunded without being asked,
 * except a customer who already said cancel.
 */
function refundHold(order, now = Date.now(), rec = null) {
  const state = (order && order.rto_offer_state) || '';
  if (!order) return { hold: true, reason: 'no order' };
  if (state === 'refund') return { hold: false, why: 'chose', via: (rec && rec.answer && rec.answer.via) || '' };
  if (state === 'reship') return { hold: true, reason: `sent again as ${order.rto_reship_order_id || 'a new order'}` };
  if (state === 'reshipping') return { hold: true, reason: 'the customer is confirming a free re-shipment right now' };
  if (state === 'confirm_address') return { hold: true, reason: 'the customer wants it again; address being confirmed' };
  if (!state) return saidCancel(order) ? { hold: false, why: 'cancelled' } : { hold: true, reason: 'the customer has not been asked yet' };
  const missing = rtoAsk.notFullyAsked(rec);
  if (missing) return { hold: true, reason: missing };
  const sentAt = Date.parse(order.rto_offer_sent_at || '');
  if (!Number.isFinite(sentAt)) return { hold: true, reason: 'the customer has not been asked yet' };
  const backAt = Date.parse(order.rto_back_at || '');
  if (!Number.isFinite(backAt)) return { hold: true, reason: 'back with us; waiting 48 h for the customer to answer', markBack: true };
  const until = Math.max(sentAt, backAt) + HOLD_MS;
  if (now < until) return { hold: true, reason: `waiting for the customer to answer until ${new Date(until).toISOString()}` };
  return { hold: false, why: 'silent' };
}

/** One line for the RTO Refunds tab. Pure. */
function askSummary(order, { onHold = false } = {}) {
  const day = (iso) => new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
  const state = order.rto_offer_state || '';
  if (state === 'refund') return 'Customer chose a refund';
  if (state === 'reship') return `Sent again as ${order.rto_reship_order_id || 'a new order'}: no refund due`;
  if (state === 'reshipping' || state === 'confirm_address') return 'Customer wants it again; confirming the address';
  if (state === 'sent') return `Asked ${order.rto_offer_sent_at ? day(order.rto_offer_sent_at) : ''}, no answer yet`.replace(' ,', ',');
  if (saidCancel(order)) return 'Customer said cancel when the delivery failed';
  if (isPartialCodOrder(order)) return 'Part paid: not asked';
  return onHold ? 'Older return, on hold: not asked' : 'Not asked yet';
}

module.exports = {
  OPEN_STATES, HOLD_MS, CONFIRM_MS, OFFER_COLUMNS, BUTTONS,
  offerTemplate, offerEligible, offerParams, offerText, offerEmail, refundWords, saidCancel, isHeavy, sendOffers, decisionOf, addressFrom,
  findOpenOffer, handleOfferReply, chooseAgain, chooseRefund, finishQuietYes, createReshipOrder, offerContext, refundHold, askSummary, missingColumn, booksLine, shipAddress, shipPhone,
};

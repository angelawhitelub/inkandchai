const { sendEmail } = require('./email');
const { sendWhatsApp } = require('./whatsapp');
const { createClient } = require('@supabase/supabase-js');
const { issuePhonePeRefund } = require('./phonepe-refund-core');
const { issueRazorpayRefund, fetchRazorpayRefundStatus } = require('./razorpay-refund');
const { notifyOwnerRefund } = require('./refund-notifications');
const { pincodeOf } = require('./cancel-reasons');

function moneyFromPaise(paise) {
  const amount = Number(paise || 0) / 100;
  return amount > 0 ? `Rs. ${amount.toLocaleString('en-IN')}` : '';
}

function orderId(order) {
  return order.razorpay_order_id || order.id;
}

// What we can honestly tell the customer about their money.
//
// This is the whole reason the cancellation copy is not one fixed paragraph.
// COD is ~two thirds of orders and about a third of those cancel, so a blanket
// "your refund is on its way" would be wrong far more often than it is right --
// and it would send those customers looking for money that was never taken.
//
// The states, and why each is worded the way it is:
//   prepaid + refund confirmed  -> say it plainly, with a timeline
//   prepaid + refund not confirmed (gateway error, still pending, RTO, or the
//                                   refund already in flight from an earlier
//                                   event) -> promise the refund, never claim
//                                   it is already issued
//   COD / nothing captured      -> say clearly that nothing was charged
function refundSentence(order, refund, opts = {}) {
  const paid = Number(order.amount_paise || 0) > 0 && !!order.razorpay_payment_id;
  if (opts.skipRefund || !paid) {
    return 'You were not charged for this order — there is nothing to refund.';
  }
  const total = moneyFromPaise(order.amount_paise);
  const amount = total ? ` of ${total}` : '';
  // `ok` only means the gateway ACCEPTED the request. A PhonePe refund sits at
  // PENDING for hours before it settles, and we do not tell a customer their
  // money is issued until it actually is -- nextStatus is 'refunded' only once
  // the gateway confirms (Razorpay immediately, PhonePe via the reconcile cron).
  if (refund && refund.ok && refund.nextStatus === 'refunded') {
    return `Your refund${amount} has been issued automatically to your original payment method. `
      + 'Banks usually take 3-7 working days to show it on your statement.';
  }
  // Not confirmed: pending, failed, RTO, or already under way. Never state it as done.
  return `Your refund${amount} is being processed back to your original payment method `
    + 'and will reach you within 3-7 working days. You do not need to do anything.';
}

// Plain-text form of the same sentence, for the WhatsApp template variable.
// Carries the amount, so the customer can reconcile it against their statement
// without opening the email.
function refundSentenceShort(order, refund, opts = {}) {
  const paid = Number(order.amount_paise || 0) > 0 && !!order.razorpay_payment_id;
  if (opts.skipRefund || !paid) return 'You were not charged, so there is nothing to refund.';
  const total = moneyFromPaise(order.amount_paise);
  const amount = total ? ` of ${total}` : '';
  if (refund && refund.ok && refund.nextStatus === 'refunded') {
    return `Your refund${amount} has been issued to your original payment method and takes 3-7 working days.`;
  }
  return `Your refund${amount} is being processed to your original payment method and takes 3-7 working days.`;
}

// The books, on ONE line, for a WhatsApp body variable.
//
// Meta rejects the whole send if a body parameter contains a newline, a tab, or
// a run of four or more spaces, and caps a parameter at 1024 characters. A book
// title is customer-supplied-ish data that can carry any of those, so this
// flattens whitespace and truncates on a title boundary rather than mid-word.
function bookListShort(order, maxChars = 220) {
  const items = Array.isArray(order.cart_items) ? order.cart_items : [];
  const titles = items
    .map(i => {
      const name = String(i.title || i.name || '').replace(/\s+/g, ' ').trim();
      if (!name) return '';
      const qty = Number(i.qty) || 1;
      return qty > 1 ? `${name} x${qty}` : name;
    })
    .filter(Boolean);

  if (!titles.length) return 'your order';

  const kept = [];
  let used = 0;
  for (const t of titles) {
    const cost = t.length + (kept.length ? 2 : 0);
    if (kept.length && used + cost > maxChars) break;
    kept.push(t);
    used += cost;
  }
  const dropped = titles.length - kept.length;
  // A single title longer than the budget still has to fit somehow.
  if (kept.length === 1 && kept[0].length > maxChars) kept[0] = kept[0].slice(0, maxChars - 1).trim() + '\u2026';
  return kept.join(', ') + (dropped > 0 ? ` +${dropped} more` : '');
}

// Who cancelled, and therefore what the customer should be told. Getting this
// wrong is worse than saying little: an out-of-stock apology sent to someone who
// cancelled the order themselves reads as a form letter, and sending it after a
// failed payment tells them a story that never happened.
//
//   customer       they asked us to cancel it
//   store          we cancelled it -- no stock, or the courier cancelled the
//                  shipment and we could not re-book
//   payment_failed the payment never completed, so nothing was ever charged
//   address        we cancelled: the delivery address was incomplete
//   pincode        we cancelled: no courier delivers to that pincode
//   other          we cancelled for a reason the admin typed (opts.note)
// The last three come from the admin's reason picker (utils/cancel-reasons).
const KINDS = ['customer', 'store', 'payment_failed', 'address', 'pincode', 'other'];
function cancellationKind(opts = {}) {
  if (opts.paymentFailed) return 'payment_failed';
  const kind = String(opts.kind || '').toLowerCase();
  if (kind === 'other' && !String(opts.note || '').trim()) return 'store';
  return KINDS.includes(kind) ? kind : 'store';
}

// Headline + body for each. The refund box and the book table are shared, and
// appended by orderCancelledEmailHtml after this.
function cancellationCopy(kind, firstName, extra = {}) {
  const htmlEsc = (v) => String(v || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  if (kind === 'address') {
    return {
      heading: 'Your order was cancelled \u2014 the address was incomplete',
      body: `Hi ${firstName}, we had to cancel your Ink &amp; Chai order because the delivery address was `
        + `incomplete or unclear, and the courier cannot accept a parcel without a full address.`,
      cta: 'Order again',
      tail: `Please place the order again with the complete address: house or flat number, building, `
        + `street, area, a landmark, city and the correct 6-digit pincode. Reply to this email or message `
        + `us on WhatsApp if you'd like help.`,
    };
  }
  if (kind === 'pincode') {
    const pin = extra.pincode ? ` <strong>${htmlEsc(extra.pincode)}</strong>` : '';
    return {
      heading: 'Your order was cancelled \u2014 we can\u2019t deliver to this pincode yet',
      body: `Hi ${firstName}, we had to cancel your Ink &amp; Chai order because none of our courier partners `
        + `deliver to your pincode${pin} at the moment.`,
      cta: 'Order again',
      tail: `If you have another address in a different area \u2014 work, family or a friend \u2014 please place `
        + `the order again with that address. Reply to this email or message us on WhatsApp if you'd like help.`,
    };
  }
  if (kind === 'other' && extra.note) {
    return {
      heading: 'Your order has been cancelled',
      body: `Hi ${firstName}, we had to cancel your Ink &amp; Chai order. ${htmlEsc(extra.note)}`,
      cta: 'Browse books',
      tail: `We're sorry for the trouble. If you have any questions, just reply to this email or `
        + `message us on WhatsApp.`,
    };
  }
  if (kind === 'customer') {
    return {
      heading: 'Your order has been cancelled',
      body: `Hi ${firstName}, your Ink &amp; Chai order has been cancelled as you requested. `
        + `Nothing further is needed from you.`,
      cta: 'Browse books',
      tail: `Changed your mind, or cancelled by accident? Just reply to this email `
        + `or message us on WhatsApp and we'll help you reorder.`,
    };
  }
  if (kind === 'payment_failed') {
    return {
      heading: 'Your payment didn\u2019t go through',
      body: `Hi ${firstName}, your Ink &amp; Chai order was cancelled because the payment did not complete. `
        + `This usually means the bank or UPI app declined it, or the app was closed before it finished.`,
      cta: 'Try again',
      tail: `The books are still there. If the payment keeps failing, reply to this email or `
        + `message us on WhatsApp and we'll help you place the order another way.`,
    };
  }
  return {
    heading: 'We\u2019re sorry \u2014 your order has been cancelled',
    body: `Hi ${firstName}, your Ink &amp; Chai order has been cancelled unexpectedly because the `
      + `supplier/publisher had no stock. We tried to arrange the books for you and were unable to. `
      + `We're genuinely sorry \u2014 this is not the experience we want you to have.`,
    cta: 'Order again',
    tail: `We hope to serve you better in future. If you'd like help finding the same book or a `
      + `similar one, just reply to this email or message us on WhatsApp \u2014 we'll look for it personally.`,
  };
}

// The subject has to match the body, or the inbox preview contradicts the mail.
function subjectFor(kind, id) {
  if (kind === 'customer') return `Order ${id} cancelled as requested`;
  if (kind === 'payment_failed') return `Payment didn't go through — order ${id} cancelled`;
  if (kind === 'address') return `Order ${id} cancelled — incomplete delivery address`;
  if (kind === 'pincode') return `Order ${id} cancelled — pincode not serviceable`;
  if (kind === 'other') return `Order ${id} has been cancelled`;
  return `Sorry — order ${id} was cancelled (out of stock)`;
}

function orderCancelledEmailHtml(order, refund, opts = {}) {
  const items = Array.isArray(order.cart_items) ? order.cart_items : [];
  const rows = items.map(i => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;">${i.title || i.name || ''}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;text-align:center;">${i.qty || 1}</td>
    </tr>`).join('');
  const total = moneyFromPaise(order.amount_paise);
  // Send them back to the exact book where we can, so re-ordering is one tap.
  // Falls back to the catalogue when the cart line carries no url.
  // The big number states a COMPLETED fact, so it may only appear once the
  // gateway has confirmed the refund -- the same test refundSentence applies,
  // so the two can never contradict each other.
  //
  // This used to key off "was there money to refund", which is true the moment
  // a prepaid order is cancelled. A pending or failed refund therefore printed
  //     Rs 239 refunded
  //     Your refund of Rs 239 is being processed...
  // telling the customer in the headline that they had their money back while
  // the sentence underneath said it was still on the way. Never claim a refund
  // is issued while the gateway says PENDING or FAILED.
  const refundable = !opts.skipRefund
    && Number(order.amount_paise || 0) > 0
    && !!order.razorpay_payment_id
    && !!(refund && refund.ok && refund.nextStatus === 'refunded');
  const firstUrl = items.map(i => i.url || i.id || '').find(u => String(u).startsWith('/product/'));
  const reorderUrl = firstUrl ? `https://inkandchai.in${firstUrl}` : 'https://inkandchai.in/books/';
  const kind = cancellationKind(opts);
  const copy = cancellationCopy(kind, String(order.customer_name || 'there').split(' ')[0],
    { pincode: pincodeOf(order), note: opts.note });

  return `
    <div style="background:#0d0b08;color:#f0e8d8;font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:32px;">
      <h1 style="color:#c9a84c;font-size:24px;font-weight:400;margin-bottom:4px;">Ink &amp; Chai</h1>
      <p style="color:#a09080;font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-bottom:32px;">inkandchai.in</p>
      <h2 style="color:#f0e8d8;font-size:20px;font-weight:400;">${copy.heading}</h2>
      <p style="color:#a09080;line-height:1.8;margin:14px 0;">${copy.body}</p>
      ${kind === 'store' ? `<p style="color:#a09080;line-height:1.8;margin:14px 0;">
        Stock does come back in. <strong style="color:#f0e8d8;">Please do place the order again</strong> —
        we will try to arrange it for you this time.
      </p>` : ''}
      <p style="margin:22px 0;">
        <a href="${reorderUrl}" style="display:inline-block;background:#c9a84c;color:#0d0b08;text-decoration:none;padding:12px 26px;font-size:14px;font-weight:bold;letter-spacing:0.5px;">${copy.cta} &rarr;</a>
      </p>
      <p style="color:#a09080;font-size:13px;">Order ID: <strong style="color:#c9a84c;">${orderId(order)}</strong></p>
      ${rows ? `<table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
        <thead><tr style="background:#1c1916;">
          <th style="padding:8px 12px;text-align:left;color:#c9a84c;font-weight:500;">Book</th>
          <th style="padding:8px 12px;text-align:center;color:#c9a84c;font-weight:500;">Qty</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ''}
      ${total ? `<p style="color:#a09080;font-size:13px;">Order total: <strong style="color:#f0e8d8;">${total}</strong></p>` : ''}
      <div style="background:#1c1916;border-left:3px solid #6dbf6d;padding:14px 18px;margin:18px 0;">
        ${refundable ? `<p style="color:#6dbf6d;margin:0 0 6px;font-size:20px;font-weight:bold;">${total} refunded</p>` : ''}
        <p style="color:#f0e8d8;margin:0;font-size:14px;line-height:1.7;">${refundSentence(order, refund, opts)}</p>
      </div>
      <p style="color:#a09080;font-size:13px;line-height:1.8;margin-top:18px;">${copy.tail}</p>
      <hr style="border:none;border-top:1px solid #2a2a2a;margin:32px 0;"/>
      <p style="color:#7a6330;font-size:11px;">Ink &amp; Chai &middot; support@inkandchai.in</p>
    </div>`;
}

// ── Auto-refund a cancelled order if it was PREPAID (PhonePe OR Razorpay) ─────
// Fires from the single cancellation chokepoint below, so it works no matter how
// the order got cancelled (admin, courier webhook, etc.). Safe by construction:
//   • both gateways: Razorpay ('pay_...' ids) and PhonePe (all other txn ids)
//   • only orders with a captured amount
//   • never double-refunds (skips refunded / partially_refunded / refund_pending)
//   • never throws — a refund problem must not break the cancellation flow
// Payment-FAILURE cancellations (never paid) pass opts.skipRefund:true.
async function maybeAutoRefund(order) {
  // Always re-fetch the authoritative row — callers may pass a partial order
  // object (missing payment fields), and the fresh row also guards double-refund.
  const col = order.id ? 'id' : 'razorpay_order_id';
  const key = order.id || order.razorpay_order_id;
  if (!key) return { skipped: 'no-id' };

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data: fresh } = await supabase.from('orders').select('*').eq(col, key).maybeSingle();
  const row = fresh || order;

  if (['refunded', 'partially_refunded', 'refund_pending'].includes(row.status)) {
    return { skipped: 'already-refunded' };
  }
  // Never AUTO-refund an RTO order. When a shipment returns to origin the
  // customer often still wants it (we can re-ship), so refunds on RTO must be a
  // deliberate manual decision, not automatic. Applies to both Razorpay and
  // PhonePe (this is the shared auto-refund path). Genuine cancellations have
  // status 'cancelled'/'paid', never 'rto', so this doesn't block those.
  if (String(row.status || '').toLowerCase() === 'rto') {
    return { skipped: 'rto-no-auto-refund' };
  }
  // A customer who cancelled after dispatch is owed the paid amount MINUS
  // shipping (refund_amount_paise), and utils/prepaid-late-cancel.js pays it.
  // Any other cancellation of the same order -- admin, courier -- must not pay
  // the full amount on top.
  if (row.late_cancel_at) {
    return { skipped: 'late-cancel-owns-refund' };
  }
  // Some books were already refunded while the order was still shipping
  // (utils/prior-refund). Paying the full amount now would pay them twice;
  // the owner refunds what is left.
  if (require('./prior-refund').hasPriorRefund(row)) {
    const displayId = row.razorpay_order_id || row.id;
    const already = require('./prior-refund').priorRefundRs(row);
    console.warn(`[AUTO-REFUND] ${displayId} skipped: part refund ${row.refund_id} already sent`);
    if (process.env.STORE_OWNER_PHONE) {
      await require('./whatsapp').sendText(process.env.STORE_OWNER_PHONE,
        `⚠️ Cancelled order needs a refund by hand\nOrder: ${displayId}\nPart of it was already refunded${already ? ` (₹${already})` : ''}, so the automatic full refund was NOT sent. Refund the rest from admin → Orders → 💸 Refund (Partial).`).catch(() => {});
    }
    return { skipped: 'prior-partial-refund' };
  }
  const pid = row.razorpay_payment_id || '';
  if (!pid) return { skipped: 'no-payment-id' };
  const amountPaise = Number(row.amount_paise || 0);
  if (!amountPaise || amountPaise <= 0) return { skipped: 'no-amount' };

  const displayId = row.razorpay_order_id || row.id;
  // Razorpay payment ids start with 'pay_'; everything else is a PhonePe txn.
  const isRazorpay = pid.startsWith('pay_');

  // Mark refund_pending BEFORE calling the gateway so a concurrent cancellation
  // event can't fire a second refund for the same order.
  await supabase.from('orders').update({ status: 'refund_pending' }).eq('id', row.id);

  // ── Razorpay ──────────────────────────────────────────────────────────────
  if (isRazorpay) {
    try {
      const refund = await issueRazorpayRefund(pid, amountPaise, {
        notes: { reason: 'Order cancelled', order_id: displayId },
        supabase,
      });
      await supabase.from('orders').update({ status: 'refunded' }).eq('id', row.id);
      console.log(`[AUTO-REFUND] ${displayId} → Razorpay refunded refundId=${refund.id}`);
      // Confirm the true status straight from Razorpay for the owner email
      // (a fresh normal-speed refund reads 'pending' until the bank settles).
      const rzpStatus = (await fetchRazorpayRefundStatus(pid).catch(() => null))?.status || refund.status;
      await notifyRefundIssued(row, amountPaise, refund.id, { provider: 'Razorpay', state: rzpStatus });
      return { ok: true, provider: 'razorpay', state: 'refunded', nextStatus: 'refunded', merchantRefundId: refund.id };
    } catch (err) {
      // Leave it at refund_pending so the admin sees it and can retry manually.
      console.error(`[AUTO-REFUND] ${displayId} Razorpay failed: ${err.message} — left as refund_pending`);
      return { ok: false, provider: 'razorpay', error: err.message };
    }
  }

  // ── PhonePe ───────────────────────────────────────────────────────────────
  // The refund id is derived from the attempt number so it stays findable later
  // (utils/refund-id.js). Record the id and the attempt alongside the status, or
  // the retry cron cannot reconstruct what this call already used.
  const attempt = Math.max(0, Number(row.refund_attempts) || 0);
  const res = await issuePhonePeRefund({ displayId, amountPaise, attempt });
  if (res.ok) {
    await supabase.from('orders').update({
      status: res.nextStatus,
      refund_id: res.merchantRefundId,
      refund_attempts: attempt + 1,
      refund_updated_at: new Date().toISOString(),
    }).eq('id', row.id);
    console.log(`[AUTO-REFUND] ${displayId} → ${res.state} (${res.nextStatus}) refundId=${res.merchantRefundId}`);
    // Tell the customer their money is on its way + email the owner.
    await notifyRefundIssued(row, amountPaise, res.merchantRefundId, { provider: require('./cashfree').gatewayLabel(row), state: res.state });
  } else {
    // Leave it at refund_pending so the admin sees it and can retry manually.
    console.error(`[AUTO-REFUND] ${displayId} failed: ${res.error} — left as refund_pending for manual retry`);
  }
  return res;
}

function refundProcessedEmailHtml(order, amountPaise, refundId) {
  const amount = moneyFromPaise(amountPaise);
  const first = String(order.customer_name || 'there').split(' ')[0];
  return `
    <div style="background:#0d0b08;color:#f0e8d8;font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:32px;">
      <h1 style="color:#c9a84c;font-size:24px;font-weight:400;margin-bottom:4px;">Ink &amp; Chai</h1>
      <p style="color:#a09080;font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-bottom:32px;">inkandchai.in</p>
      <h2 style="color:#f0e8d8;font-size:20px;font-weight:400;">Your refund is on its way 💛</h2>
      <p style="color:#a09080;line-height:1.8;margin:14px 0;">
        Hi ${first}, your order <strong style="color:#c9a84c;">${orderId(order)}</strong> was cancelled and
        we've issued a refund${amount ? ` of <strong style="color:#f0e8d8;">${amount}</strong>` : ''} to your
        original payment method.
      </p>
      <div style="background:#1c1916;border-left:3px solid #c9a84c;padding:14px 18px;margin:16px 0;">
        <p style="color:#f0e8d8;margin:0;font-size:14px;">Refund reference: <strong style="color:#c9a84c;">${refundId}</strong></p>
        <p style="color:#a09080;margin:8px 0 0;font-size:13px;">The amount will reflect in your account within <strong style="color:#f0e8d8;">5–7 business days</strong>.</p>
      </div>
      <p style="color:#a09080;font-size:13px;line-height:1.8;">If you don't see it after 7 days, just reply to this email or message us on WhatsApp and we'll help right away.</p>
      <hr style="border:none;border-top:1px solid #2a2a2a;margin:32px 0;"/>
      <p style="color:#7a6330;font-size:11px;">Ink &amp; Chai &middot; support@inkandchai.in</p>
    </div>`;
}

// Best-effort refund confirmation — customer email + WhatsApp, AND an owner
// email. Only ever called on the success branches of maybeAutoRefund (i.e. the
// gateway accepted/processed the refund), so the owner is notified only when a
// refund has actually been issued. `meta` carries { provider, state } for the
// owner email. Never throws.
async function notifyRefundIssued(order, amountPaise, refundId, meta = {}) {
  try {
    if (order.customer_email) {
      await sendEmail({
        to: order.customer_email,
        subject: `Refund issued — ${orderId(order)}`,
        html: refundProcessedEmailHtml(order, amountPaise, refundId),
      });
    }
    if (order.customer_phone) {
      await sendWhatsApp({
        to: order.customer_phone,
        template: process.env.WHATSAPP_REFUND_TEMPLATE || 'refund_processed',
        params: [
          String(order.customer_name || 'there').split(' ')[0],
          orderId(order),
          moneyFromPaise(amountPaise) || 'the order amount',
        ],
      });
    }
    // Owner notification — the store owner asked to be emailed on every issued refund.
    await notifyOwnerRefund(order, amountPaise, { ...meta, refundId });
  } catch (e) {
    console.error('[AUTO-REFUND] confirmation notify error:', e.message);
  }
}

const esc = (v) => String(v || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Who and by which route, from the run we are in (utils/refund-log.js). */
function cancelledBy() {
  const log = require('./refund-log');
  const me = log.current();
  return [log.whoText(me.by), log.routeLabel(me.via), me.how].filter(Boolean).join(' · ');
}

function ownerCancelledEmailHtml(order, reason, refundResult) {
  const items = Array.isArray(order.cart_items) ? order.cart_items : [];
  const rows = items.map(i => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;">${i.title || i.name || ''}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;text-align:center;">${i.qty || 1}</td>
    </tr>`).join('');
  const total = moneyFromPaise(order.amount_paise);
  const paidVia = order.razorpay_payment_id
    ? require('./cashfree').gatewayLabel(order)
    : 'Cash on Delivery';
  const refundLine = refundResult && refundResult.ok
    ? `<p style="color:#6dbf6d;font-size:13px;">💛 Auto-refund initiated — ref: <strong style="color:#c9a84c;">${refundResult.merchantRefundId || '—'}</strong> · state: ${refundResult.state || '—'}</p>`
    : refundResult && refundResult.skipped
      ? `<p style="color:#a09080;font-size:12px;">Refund step: skipped (${refundResult.skipped}).</p>`
      : refundResult && refundResult.error
        ? `<p style="color:#e87070;font-size:13px;">⚠️ Auto-refund attempt failed: ${refundResult.error}. Order left as refund_pending — retry from admin panel.</p>`
        : '';

  return `
    <div style="background:#0d0b08;color:#f0e8d8;font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:32px;">
      <h1 style="color:#c9a84c;font-size:24px;font-weight:400;margin-bottom:4px;">Ink &amp; Chai</h1>
      <p style="color:#a09080;font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-bottom:24px;">Admin notification</p>
      <h2 style="color:#e87070;font-size:20px;font-weight:400;">Order Cancelled</h2>
      <p style="color:#a09080;font-size:13px;">Order ID: <strong style="color:#c9a84c;">${orderId(order)}</strong></p>
      <div style="background:#1c1916;border-left:3px solid #e87070;padding:14px 18px;margin:16px 0;">
        <p style="color:#f0e8d8;margin:0;font-size:14px;">${esc(reason) || 'No reason provided'}</p>
      </div>
      <table style="font-size:14px;line-height:1.8;color:#f0e8d8;">
        <tr><td style="color:#a09080;padding-right:16px;">Name</td><td>${order.customer_name || '—'}</td></tr>
        <tr><td style="color:#a09080;padding-right:16px;">Phone</td><td>${order.customer_phone || '—'}</td></tr>
        <tr><td style="color:#a09080;padding-right:16px;">Email</td><td>${order.customer_email || '—'}</td></tr>
        <tr><td style="color:#a09080;padding-right:16px;">Address</td><td>${order.customer_address || '—'}</td></tr>
        <tr><td style="color:#a09080;padding-right:16px;">Paid via</td><td>${paidVia}</td></tr>
        <tr><td style="color:#a09080;padding-right:16px;vertical-align:top;">Cancelled by</td><td>${esc(cancelledBy())}</td></tr>
        ${total ? `<tr><td style="color:#a09080;padding-right:16px;">Total</td><td><strong style="color:#c9a84c;">${total}</strong></td></tr>` : ''}
      </table>
      ${rows ? `<table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
        <thead><tr style="background:#1c1916;">
          <th style="padding:8px 12px;text-align:left;color:#c9a84c;font-weight:500;">Book</th>
          <th style="padding:8px 12px;text-align:center;color:#c9a84c;font-weight:500;">Qty</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ''}
      ${refundLine}
      <hr style="border:none;border-top:1px solid #2a2a2a;margin:32px 0;"/>
      <p style="color:#7a6330;font-size:11px;">Sent to the store owner &middot; inkandchai.in</p>
    </div>`;
}

async function notifyOrderCancelled(order, opts = {}) {
  if (!order) return { email: false, whatsapp: false };

  const id = orderId(order);
  const firstName = String(order.customer_name || 'there').split(' ')[0];
  const reason = opts.reason || 'The courier/order status update marked this order as cancelled.';
  const result = { email: false, whatsapp: false, ownerEmail: false };

  // Auto-refund prepaid PhonePe orders (unless the caller opted out, e.g. a
  // payment-failure cancellation where nothing was ever captured).
  if (!opts.skipRefund) {
    try {
      const r = await maybeAutoRefund(order);
      result.refund = r;
    } catch (e) {
      console.error('[AUTO-REFUND] error:', e.message);
    }
  }

  // Store credit used on this order goes back to the customer (owner, 16 Nov
  // 2026). Fails quietly: a cancellation must never stop on this.
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
    try {
      const { releaseStoreCreditForOrder } = require('./scratch-cards');
      const db = opts.supabase || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
      result.creditReturned = await releaseStoreCreditForOrder(db, order);
      if (result.creditReturned.length) console.log(`[store-credit] ${id}: returned ${result.creditReturned.join(', ')}`);
    } catch (e) {
      console.error('[store-credit] release failed:', e.message);
    }
  }

  if (!opts.skipEmail && order.customer_email) {
    const email = await sendEmail({
      to: order.customer_email,
      subject: subjectFor(cancellationKind(opts), id),
      html: orderCancelledEmailHtml(order, result.refund, opts),
    });
    result.email = !!email?.ok;
  }

  if (!opts.skipWhatsApp && order.customer_phone) {
    // TWO templates, because a customer who cancelled their own order and a
    // customer we cancelled on need different messages. The wording lives in
    // Meta; we only supply the variables.
    //
    //   order_cancelled        — they asked us to cancel. Short, plus the refund
    //                            line. Also used for a failed payment, where the
    //                            refund line reads "you were not charged".
    //   order_cancelled_stock  — we cancelled it. Carries the out-of-stock
    //                            explanation and the "please order again" ask.
    //
    // Both are rolled out without a window where sends break, because Meta
    // rejects any message whose parameter count differs from the approved body:
    //   • the stock template is NEW, so it is used only once its name is in
    //     WHATSAPP_ORDER_CANCELLED_STOCK_TEMPLATE;
    //   • order_cancelled is being EDITED from 2 variables to 4, so the extra
    //     variables are sent only once WHATSAPP_ORDER_CANCELLED_V2 is set.
    // Until each flag is set, that path keeps sending the body Meta has approved.
    const kind = cancellationKind(opts);
    // Address / pincode / other each have their own template, used once its
    // name is set (Meta approves it first). Until then those customers get
    // the email only -- the stock or "as requested" WhatsApp would tell them
    // something untrue.
    const reasonTemplates = {
      address: process.env.WHATSAPP_ORDER_CANCELLED_ADDRESS_TEMPLATE,
      pincode: process.env.WHATSAPP_ORDER_CANCELLED_PINCODE_TEMPLATE,
      other: process.env.WHATSAPP_ORDER_CANCELLED_OTHER_TEMPLATE,
    };
    if (kind in reasonTemplates) {
      const tpl = reasonTemplates[kind];
      // These bodies end "{{4}}." -- drop our own full stop or it reads "..".
      const refundLine = refundSentenceShort(order, result.refund, opts).replace(/\.\s*$/, '');
      const third = kind === 'address' ? bookListShort(order)
        : kind === 'pincode' ? (pincodeOf(order) || 'your pincode')
        : String(opts.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (tpl) {
        const sent = await sendWhatsApp({ to: order.customer_phone, template: tpl, params: [firstName, id, third, refundLine] });
        result.whatsapp = !!(sent && sent.ok !== false);
        result.whatsapp_template = kind;
      } else {
        result.whatsapp = false;
        result.whatsapp_skipped = `no ${kind} template configured`;
      }
      return finishOwner();
    }
    const stockTemplate = process.env.WHATSAPP_ORDER_CANCELLED_STOCK_TEMPLATE;
    const useStock = kind === 'store' && !!stockTemplate;
    const v2 = /^(1|true|yes)$/i.test(String(process.env.WHATSAPP_ORDER_CANCELLED_V2 || ''));
    // Approved bodies, read off WhatsApp Manager on 13 Oct 2026:
    //   order_cancelled_stock  3 variables: name, order id, refund line
    //   order_cancelled        4 variables: name, order id, books, refund line
    // order_cancelled had been edited to 4 while V2 was never set, so every
    // send of it since 29 Aug went out with 2 and Meta rejected all of them.
    await sendWhatsApp({
      to: order.customer_phone,
      template: useStock ? stockTemplate : (process.env.WHATSAPP_ORDER_CANCELLED_TEMPLATE || 'order_cancelled'),
      params: useStock
        ? [firstName, id, refundSentenceShort(order, result.refund, opts)]
        : v2
          ? [firstName, id, bookListShort(order), refundSentenceShort(order, result.refund, opts)]
          : [firstName, id],
    });
    result.whatsapp = true;
    result.whatsapp_template = useStock ? 'stock' : 'default';
  }

  return finishOwner();

  // Owner notification — same pattern as the "new order" email so the store
  // owner sees every cancellation in their inbox alongside new orders.
  // Suppressed for payment-failure cancellations (opts.paymentFailed): those
  // are just abandoned/failed checkouts where nothing was ever captured, and
  // emailing the owner about every failed payment is noise. The customer-facing
  // notification still goes out as normal.
  async function finishOwner() {
    const ownerEmail = process.env.STORE_OWNER_EMAIL;
    if (ownerEmail && !opts.skipOwnerEmail && !opts.paymentFailed) {
      try {
        const total = moneyFromPaise(order.amount_paise);
        const sent = await sendEmail({
          to: ownerEmail,
          subject: `❌ Order Cancelled ${id}${total ? ` — ${total}` : ''}`,
          html: ownerCancelledEmailHtml(order, opts.reasonLabel ? `${opts.reasonLabel}${opts.note ? ` — ${opts.note}` : ''}. ${reason}` : reason, result.refund),
        });
        result.ownerEmail = !!sent?.ok;
      } catch (e) {
        console.error('[notifyOrderCancelled] owner email:', e.message);
      }
    }
    return result;
  }
}

module.exports = { notifyOrderCancelled, refundSentence, refundSentenceShort, bookListShort, cancellationKind, cancellationCopy };
module.exports.__test = { orderCancelledEmailHtml };

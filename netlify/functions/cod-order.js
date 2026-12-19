/**
 * Netlify Function: cod-order
 * POST /.netlify/functions/cod-order
 * Saves COD order to Supabase + sends email notification via Resend.
 */

const { shortCodeHtml } = require('./utils/order-ref');
const { createClient } = require('@supabase/supabase-js');
const { recordMarketingOptIn } = require('./utils/marketing-optin');
const { afterResponse } = require('./utils/after-response');
const { sendOrderConfirmed, coverAndTitleHtml } = require('./utils/order-cover');
const { sendEmail }    = require('./utils/email');
const { handlingNoticeHtml } = require('./utils/handling-notice');
const { stashLostOrder, mirrorOrder } = require('./utils/order-fallback');
const { recordAdClick } = require('./utils/ad-click');
const { autoPushOrderToShiprocket } = require('./utils/shiprocket');
const { nimbusAutoPushOn, pushUnlessPreorder } = require('./utils/nimbus-push-once');
const { resolveCartPrices, makeOrderId, cartHasNoCod } = require('./utils/pricing');
const { codGate } = require('./utils/cod-risk');
const { pincodeRejection } = require('./utils/pincode-valid');
const { findShippingRestriction } = require('./utils/shipping-restrictions');
const { findCountryBlock } = require('./utils/country-blocks');
const { orderShipping } = require('./utils/free-delivery');
const { siteSaleDiscount } = require('./utils/site-sale');
const { storeCreditCheck, claimScratchCardForOrder } = require('./utils/scratch-cards');
const { neonMirrorOrder } = require('./utils/neon-mirror');

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

// ── Send email via Resend (with auto-fallback to onboarding@resend.dev) ───

function cartTable(cart, shippingFee, codFee = 0, discount = 0, coupon = '') {
  const rows = cart.map(i => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;">${coverAndTitleHtml(i)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;text-align:center;">${i.qty}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #2a2a2a;text-align:right;color:#c9a84c;">₹${(i.price*i.qty).toLocaleString('en-IN')}</td>
    </tr>`).join('');
  const subtotal = cart.reduce((s,i)=>s+i.price*i.qty,0);
  const ship = (typeof shippingFee === 'number') ? shippingFee : (subtotal >= 499 ? 0 : 40);
  const safeDiscount = Math.max(0, Number(discount) || 0);
  const safeCodFee = Math.max(0, Number(codFee) || 0);
  const total = Math.max(1, subtotal + ship + safeCodFee - safeDiscount);
  return `
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
      <thead>
        <tr style="background:#1c1916;">
          <th style="padding:8px 12px;text-align:left;color:#c9a84c;font-weight:500;">Book</th>
          <th style="padding:8px 12px;text-align:center;color:#c9a84c;font-weight:500;">Qty</th>
          <th style="padding:8px 12px;text-align:right;color:#c9a84c;font-weight:500;">Amount</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
      <tfoot>
        <tr>
          <td colspan="2" style="padding:8px 12px;color:#a09080;">Subtotal</td>
          <td style="padding:8px 12px;text-align:right;color:#f0e8d8;">₹${subtotal.toLocaleString('en-IN')}</td>
        </tr>
        ${safeDiscount > 0 ? `<tr>
          <td colspan="2" style="padding:8px 12px;color:#a09080;">Discount${coupon ? ` (${coupon})` : ''}</td>
          <td style="padding:8px 12px;text-align:right;color:#6dbf6d;">- ₹${safeDiscount.toLocaleString('en-IN')}</td>
        </tr>` : ''}
        ${safeCodFee > 0 ? `<tr>
          <td colspan="2" style="padding:8px 12px;color:#a09080;">COD handling</td>
          <td style="padding:8px 12px;text-align:right;color:#f0e8d8;">₹${safeCodFee.toLocaleString('en-IN')}</td>
        </tr>` : ''}
        <tr>
          <td colspan="2" style="padding:8px 12px;color:#a09080;">Shipping (Delhivery)</td>
          <td style="padding:8px 12px;text-align:right;color:${ship === 0 ? '#6dbf6d' : '#f0e8d8'};">${ship === 0 ? 'FREE' : '₹' + ship}</td>
        </tr>
        <tr style="border-top:2px solid #2a2a2a;">
          <td colspan="2" style="padding:10px 12px;font-weight:500;color:#f0e8d8;">Total</td>
          <td style="padding:10px 12px;text-align:right;font-size:18px;color:#c9a84c;font-weight:600;">₹${total.toLocaleString('en-IN')}</td>
        </tr>
      </tfoot>
    </table>`;
}

function emailBase(content) {
  return `
    <div style="background:#0d0b08;color:#f0e8d8;font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:32px;">
      <h1 style="color:#c9a84c;font-size:24px;font-weight:400;margin-bottom:4px;">Ink &amp; Chai</h1>
      <p style="color:#a09080;font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-bottom:32px;">inkandchai.in</p>
      ${content}
      <hr style="border:none;border-top:1px solid #2a2a2a;margin:32px 0;"/>
      <p style="color:#7a6330;font-size:11px;">Ink &amp; Chai · inkandchai.in · For support, reply to this email.</p>
    </div>`;
}

exports.handler = async (event, context) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST')    return { statusCode: 405, headers: CORS, body: 'Method Not Allowed' };

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { cart: rawCart, customer, user_id } = body;
  if (!Array.isArray(rawCart) || !rawCart.length || !customer?.phone) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Missing cart or phone' }) };
  }

  // International orders: Razorpay only (utils/international).
  if ((customer && customer.country && String(customer.country).toUpperCase() !== 'IN')
      || require('./utils/international').countryFromAddress(customer && customer.address)) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'International orders are paid online with Razorpay (cards accepted worldwide). Cash on Delivery is only for addresses in India.', code: 'international_razorpay_only' }) };
  }

  // Exactly 10 digits (utils/indian-mobile); +91 / 0 prefixes are stripped.
  {
    const { indianMobile, mobileProblem } = require('./utils/indian-mobile');
    const mobile = indianMobile(customer && customer.phone);
    if (!mobile) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: mobileProblem(customer && customer.phone), code: 'bad_phone' }) };
    customer.phone = mobile;
  }

  // Reject junk pincodes (123456 …) AND pincodes India Post has no record of.
  // The browser checks this too, but that check is a 500ms debounce the
  // customer can out-click — this is the gate that decides. Fails open on a
  // missing pincode or an unreachable lookup.
  {
    const bad = await pincodeRejection(customer);
    if (bad) return { statusCode: 400, headers: CORS, body: JSON.stringify(bad) };
  }

  // Shipping (utils/free-delivery orderShipping) and fees — must match cart.js +
  // checkout. Calculated server-side rather than trusting client input. Prices
  // come from the catalogue, NEVER from cart items (the browser is hostile).
  const COD_HANDLING_FEE = 30;            // matches generate_site.py CHECKOUT_HTML
  const COD_FEE_WAIVER_THRESHOLD = 999;   // fee waived on subtotal >= ₹999
  // Minimum item value for COD. Mirrors COD_MIN_SUBTOTAL in generate_site.py,
  // which disables the button — enforced here as well because the browser is
  // hostile and the UI can be bypassed.
  const COD_MIN_SUBTOTAL = 199;
  const _sbForPrice = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const priced = await resolveCartPrices(rawCart, _sbForPrice, { discountGrants: body.discount_grants });
  if (!priced.cart.length) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'No catalogue items in cart' }) };
  }
  const cart = priced.cart;

  // COD minimum. Uses the server-derived subtotal, never a client figure.
  if (priced.subtotal < COD_MIN_SUBTOTAL) {
    const short = Math.ceil(COD_MIN_SUBTOTAL - priced.subtotal);
    return { statusCode: 400, headers: CORS, body: JSON.stringify({
      error: `Add more items of ₹${short.toLocaleString('en-IN')} to avail Cash on Delivery `
        + `(minimum ₹${COD_MIN_SUBTOTAL} order value). You can also pay now with UPI, card or net banking — no minimum.`,
      code: 'cod_below_minimum',
      minimum_inr: COD_MIN_SUBTOTAL,
      shortfall_inr: short,
    }) };
  }

  const countryBlock = await findCountryBlock(cart, { headers: event.headers });
  if (countryBlock.blocked) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify(countryBlock) };
  }
  const shippingRestriction = findShippingRestriction(cart, customer || {});
  if (shippingRestriction.blocked) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify(shippingRestriction) };
  }

  // Server-side COD guard: the crossword.in import (no-cod tag) and books the
  // admin switched off (utils/cod-rules) both arrive here as _no_cod.
  // Reject even if the client UI was bypassed — steer to partial COD / prepaid.
  if (cartHasNoCod(cart)) {
    // A book switched off in the admin carries the owner's reason (utils/cod-rules).
    const ruled = cart.find(i => i && i._no_cod === true && i._cod_note);
    return { statusCode: 400, headers: CORS, body: JSON.stringify({
      error: ruled
        ? `"${ruled.title || 'One title'}": ${ruled._cod_note}`
        : 'Cash on Delivery is not available for one or more titles in your cart. Please choose Partial COD (pay 10% now) or prepaid checkout.',
      code: 'cod_disabled',
    }) };
  }

  // RTO risk guard: customers who previously refused a COD parcel (it went RTO)
  // can't use COD again — steer them to prepaid. Enforced here so a bypassed UI
  // still can't place a COD order. Fails open on any DB error.
  // Also: more than 10 copies (of a book or in all) and the owner's COD
  // blocklist (utils/cod-risk codGate, owner rules 29 Nov 2026).
  const codRisk = await codGate(_sbForPrice, { cart, phone: customer.phone, email: customer.email, ip: require('./utils/order-ip').clientIp(event.headers), address: customer.address, mode: 'cod' });
  if (codRisk.blocked) {
    return { statusCode: 403, headers: CORS, body: JSON.stringify({
      error: codRisk.message,
      code: codRisk.code,
    }) };
  }

  // Google address check (advisory, utils/address-validation): kept on the
  // order as cart[0]._addr_check so admin sees a suspect address before it
  // ships. Usually a cache hit from the checkout's own check; never blocks.
  try {
    const { checkAddress, forOrder } = require('./utils/address-validation');
    const pin = (String(customer.address || '').match(/\b\d{6}\b/g) || []).pop() || '';
    const ac = forOrder(await checkAddress({ address: customer.address, pincode: pin }));
    if (ac && cart[0] && typeof cart[0] === 'object') cart[0]._addr_check = ac;
  } catch (e) { console.warn('[cod-order] address check:', e.message); }

  // The checkout warned "you already ordered this book" and the customer chose
  // "Place it anyway" (owner, 8 Dec 2026): the duplicate hold must not stop it
  // (utils/duplicate-orders isAcked).
  if (body.dup_ack === true && cart[0] && typeof cart[0] === 'object') cart[0]._dup_ack = true;

  // Order ID — IC-CW-... for Crossword-migrated genuine-tag carts, IC-... otherwise.
  const orderId = await makeOrderId('IC', cart);
  const subtotal = priced.subtotal;
  const shipping = orderShipping(cart, subtotal, 'cod');
  const codFee   = subtotal >= COD_FEE_WAIVER_THRESHOLD ? 0 : COD_HANDLING_FEE;
  // The site sale is the one discount on COD; an opt-in sale needs its code.
  const couponInfo = siteSaleDiscount(subtotal, Date.now(), body.coupon);

  // Store credit (a SCRATCH- refund code) is the customer's own money and
  // works on COD too. Claimed now, before the order is saved or mirrored
  // anywhere: if it cannot be claimed the order is refused with the reason,
  // never placed at full price behind the customer's back.
  let creditDiscount = 0;
  let creditCode = '';
  const askedCode = String(body.coupon || '').toUpperCase().trim();
  if (askedCode.startsWith('SCRATCH-')) {
    const check = await storeCreditCheck(_sbForPrice, askedCode, subtotal);
    if (!check.ok && check.code === 'already_used' && check.card) {
      // A double-tap: the first submit already placed the order with it.
      const { data: prior } = await _sbForPrice.from('orders').select('razorpay_order_id, amount_paise, customer_phone, status, created_at')
        .eq('razorpay_order_id', String(check.card.redeemed_order_id || '')).maybeSingle();
      const recent = prior && String(prior.customer_phone || '').replace(/\D/g, '').slice(-10) === String(customer.phone || '').replace(/\D/g, '').slice(-10)
        && ['cod_pending', 'cod_awaiting_confirmation'].includes(prior.status)
        && Date.now() - Date.parse(prior.created_at) < 10 * 60 * 1000;
      if (recent) {
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ success: true, order_id: prior.razorpay_order_id, deduped: true, amount: Math.round(prior.amount_paise / 100) }) };
      }
    }
    if (!check.ok) {
      return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: check.error, code: check.code || 'store_credit' }) };
    }
    const claim = await claimScratchCardForOrder(_sbForPrice, askedCode, orderId);
    if (!claim.claimed) {
      return { statusCode: 409, headers: CORS, body: JSON.stringify({ error: `${askedCode} could not be applied (${claim.reason || 'already used'}). Remove it to place the order without it.`, code: 'store_credit' }) };
    }
    creditDiscount = Math.round(Number(claim.value_paise || check.card.value_paise) / 100);
    creditCode = askedCode;
  }

  const total    = Math.max(1, subtotal + shipping + codFee - couponInfo.discount - creditDiscount);
  if (couponInfo.code && cart[0]) {
    cart[0]._coupon = { code: couponInfo.code, discount: couponInfo.discount, source: couponInfo.source };
  }
  if (creditCode && cart[0]) {
    cart[0]._store_credit = { code: creditCode, discount: creditDiscount };
  }
  const discountShown = couponInfo.discount + creditDiscount;
  const discountLabel = [couponInfo.code, creditCode && `store credit ${creditCode}`].filter(Boolean).join(' + ');

  // ── 1. Save to Supabase (non-fatal — emails still send even if DB is down) ──
  const amountPaiseVal = Math.round(total * 100);
  // High-value COD used to be parked in 'cod_awaiting_confirmation' until the
  // customer tapped Confirm on a WhatsApp template, to cut RTO losses. That
  // duplicates NimbusPost's own IVR confirmation, which now does the job on
  // every COD shipment, so orders go straight to cod_pending and ship without
  // waiting on a tap that a customer may never give.
  const initialStatus = 'cod_pending';

  // Built before the try so the catch below can still stash it: when Supabase is
  // unreachable the duplicate-check query throws before the insert is reached,
  // and an order that never got as far as being attempted is still an order.
  const orderRow = {
    razorpay_order_id:   orderId,
    razorpay_payment_id: null,
    amount_paise:        amountPaiseVal,
    status:              initialStatus,
    customer_name:       customer.name    || '',
    customer_email:      customer.email   || '',
    customer_phone:      customer.phone,
    customer_address:    customer.address || '',
    cart_items:          cart,
    user_id:             user_id || null,
  };
  // Set once the row is safely in the database, so a throw from any of the
  // follow-up work inside the same try does not park a copy of an order that
  // already exists.
  let orderSaved = false;

  // Mirror first, and outside the try: this copy is the point of the exercise
  // when the database is unreachable, so it must not depend on anything below
  // it succeeding.
  await mirrorOrder(event, orderRow, { source: 'cod-order' });
  await neonMirrorOrder(orderRow, { source: 'cod-order' });

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // ── Idempotency guard ──────────────────────────────────────────────────────
    // COD has no payment id, so a double-submit / retry would create a duplicate
    // order. Skip if an identical COD order (same phone + amount) was just placed.
    const dupeWindow = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { data: recentDupe } = await supabase
      .from('orders')
      .select('razorpay_order_id')
      .eq('customer_phone', customer.phone)
      .eq('amount_paise', amountPaiseVal)
      .in('status', ['cod_pending', 'cod_awaiting_confirmation'])
      .gte('created_at', dupeWindow)
      .limit(1)
      .maybeSingle();
    if (recentDupe) {
      return {
        statusCode: 200,
        headers: CORS,
        body: JSON.stringify({ success: true, order_id: recentDupe.razorpay_order_id, deduped: true, amount: total }),
      };
    }

    const { error } = await supabase.from('orders').insert(orderRow);
    // Google Ads click or not, for the retraction feed. Never affects the order.
    if (!error) await recordAdClick(supabase, orderRow.razorpay_order_id, body.ad_click);
    if (!error) await require('./utils/order-source').recordOrderSource(orderRow.razorpay_order_id, event, body);
    // The shopper's IP, for the owner's COD IP block (utils/order-ip).
    if (!error) await require('./utils/order-ip').recordOrderIp(orderId, event, { phone: customer.phone });
    // Marketing consent, if the customer ticked the box. Never blocks the order.
    if (customer && customer.whatsapp_optin) {
      await recordMarketingOptIn(supabase, customer.phone, 'checkout_cod');
    }

    // A rejected insert used to be logged and forgotten. On 24 Aug that lost 20
    // real orders — customers had confirmation emails and NimbusPost had the
    // shipments, but nothing had a row here. The order now goes to Netlify
    // Blobs, a different service with a different failure domain, and
    // replay-lost-orders drains it once the database answers again.
    if (error) {
      console.error('Supabase insert failed, stashing order:', error.message);
      await stashLostOrder(event, orderRow, { source: 'cod-order', reason: error.message });
    } else {
      orderSaved = true;
    }

    // ── Auto-push to Shiprocket panel ─────────────────────────────────────
    autoPushOrderToShiprocket({
      inkOrderId:      orderId,
      customerName:    customer.name    || '',
      customerEmail:   customer.email   || '',
      customerPhone:   customer.phone   || '',
      customerAddress: customer.address || '',
      cartItems:       cart,
      amountPaise:     Math.round(total * 100),
      status:          'cod_pending',
      createdAt:       new Date().toISOString(),
    }).catch(e => console.error('[Shiprocket] push failed (non-fatal):', e.message));

    // ── Auto-push to NimbusPost panel (no AWB) ─────────────────────────────
    // Runs AFTER the response so checkout is not held open for the courier
    // API, but registered with waitUntil so Workers does not cancel it the
    // moment the response is sent -- which is how COD orders were silently
    // going unpushed. nimbuspost-push-sweep-scheduled is the net under this.
    //
    // Gated by NIMBUS_AUTO_PUSH like every other automatic push (see
    // utils/nimbus-push-once). This call goes straight to the importer, not
    // through pushToNimbusOnce, so the switch there never saw it -- which is
    // why COD orders kept arriving in the panel after auto-push was turned off.
    if (!nimbusAutoPushOn()) {
      console.log(`[NimbusPost] cod-order auto-push skipped for ${orderId}: NIMBUS_AUTO_PUSH is off`);
    } else afterResponse(context, pushUnlessPreorder(supabase, {
      razorpay_order_id: orderId,
      status: 'cod_pending',
      customer_name: customer.name || '',
      customer_phone: customer.phone || '',
      customer_address: customer.address || '',
      // The SAME value written to the row above. These were two independent
      // expressions off `total`, so a bad total could persist ₹359 to the
      // database while handing the courier something else entirely — which is
      // exactly the divergence that made IC-20260826-YD4LD unexplainable from
      // the order row alone. One variable, one number, no way to disagree.
      amount_paise: amountPaiseVal,
      cart_items: cart,
    })
      // Stamp the row so a later manual bulk push never re-pushes this order
      // (best-effort; needs orders_nimbus_pushed_at.sql).
      .then(() => supabase.from('orders').update({ nimbus_pushed_at: new Date().toISOString() }).eq('razorpay_order_id', orderId)),
      'NimbusPost cod-order auto-push');

  } catch (err) {
    console.error('Supabase error (non-fatal):', err.message);
    // Thrown rather than returned — typically the whole database being
    // unreachable, which is when orders are most likely to be lost.
    if (!orderSaved) {
      await stashLostOrder(event, orderRow, { source: 'cod-order:exception', reason: err.message });
    }
  }

  // ── 2. Email YOU (store owner) ────────────────────────────────────────────
  const ownerEmail = process.env.STORE_OWNER_EMAIL;
  if (ownerEmail) {
    await sendEmail({
      to: ownerEmail,
      subject: `🚚 New COD Order ${orderId} — ₹${total.toLocaleString('en-IN')}`,
      html: emailBase(`
        <h2 style="color:#f0e8d8;font-size:20px;font-weight:400;">New Cash on Delivery Order</h2>
        <p style="color:#a09080;margin-bottom:16px;">Order ID: <strong style="color:#c9a84c;">${orderId}</strong></p>
        <table style="font-size:14px;line-height:1.8;color:#f0e8d8;">
          <tr><td style="color:#a09080;padding-right:16px;">Name</td><td>${customer.name||'—'}</td></tr>
          <tr><td style="color:#a09080;padding-right:16px;">Phone</td><td>${customer.phone}</td></tr>
          <tr><td style="color:#a09080;padding-right:16px;">Email</td><td>${customer.email||'—'}</td></tr>
          <tr><td style="color:#a09080;padding-right:16px;">Address</td><td>${customer.address||'—'}</td></tr>
        </table>
        ${cartTable(cart, shipping, codFee, discountShown, discountLabel)}
        <p style="color:#6dbf6d;font-size:13px;">💰 Collect ₹${total.toLocaleString('en-IN')} cash at delivery.</p>
      `),
    });
  }

  // ── 3. Confirmation email to CUSTOMER ─────────────────────────────────────
  if (customer.email) {
    await sendEmail({
      to: customer.email,
      subject: `Your Ink & Chai order is confirmed! (${orderId})`,
      html: emailBase(`
        <h2 style="color:#f0e8d8;font-size:20px;font-weight:400;">Order Confirmed 📚</h2>
        <p style="color:#a09080;line-height:1.8;margin-bottom:16px;">
          Hi ${customer.name?.split(' ')[0]||'there'}, your books are on their way!<br/>
          You'll pay <strong style="color:#c9a84c;">₹${total.toLocaleString('en-IN')}</strong> in cash when they arrive.
        </p>
        ${cartTable(cart, shipping, codFee, discountShown, discountLabel)}
        ${handlingNoticeHtml(cart)}
        <p style="color:#a09080;font-size:13px;line-height:1.8;">
          <strong style="color:#f0e8d8;">Delivery address:</strong><br/>${customer.address||'—'}
        </p>
        <p style="margin-top:16px;color:#7a6330;font-size:12px;">Order ID: <strong style="color:#c9a84c;">${orderId}</strong></p>${shortCodeHtml(orderId)}
        <div style="margin-top:20px;padding:14px 16px;background:#1c1916;border-left:3px solid #c9a84c;">
          <p style="color:#f0e8d8;font-size:13px;margin:0 0 10px;">📦 Track your order any time</p>
          <a href="https://inkandchai.in/track/?id=${encodeURIComponent(orderId)}&q=${encodeURIComponent(customer.email||customer.phone)}" style="display:inline-block;background:#c9a84c;color:#0d0b08;padding:10px 22px;text-decoration:none;font-size:11px;letter-spacing:2px;text-transform:uppercase;font-weight:600;">Track Order →</a>
          <p style="color:#a09080;font-size:11px;line-height:1.7;margin:10px 0 0;">
            We'll email you again as soon as the courier picks up your books, with a tracking number you can use on the courier's site.
          </p>
        </div>
      `),
    });
  }

  // ── 4. WhatsApp to CUSTOMER ──────────────────────────────────────────────
  if (customer.phone) {
    const firstName = (customer.name || 'there').split(' ')[0];
    const bookList = Array.isArray(cart) && cart.length
      ? cart.map(i => i.title || i.name || '').filter(Boolean).join(', ').slice(0, 200)
      : 'your books';
    // Every COD order gets the same confirmation now. High-value ones used to
    // get the 'cod_confirm' Confirm/Cancel template instead, which meant the
    // customer never actually received an order confirmation.
    const addrShort = (customer.address || '').slice(0, 80);
    await sendOrderConfirmed({
      to: customer.phone,
      cart: cart,
      params: [firstName, orderId, `₹${total.toLocaleString('en-IN')} (COD)`, addrShort, bookList],
    });
  }

  return {
    statusCode: 200,
    headers: CORS,
    // server_cart carries each line's Merchant Center offer id, which the
    // purchase conversion needs for cart data.
    body: JSON.stringify({ success: true, order_id: orderId, amount: total, server_cart: cart }),
  };
};

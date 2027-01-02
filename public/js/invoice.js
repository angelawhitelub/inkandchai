/**
 * The invoice, one copy for everybody: My Orders (auth.js) and the admin's
 * "Download invoice" button. Returns a page to print or save as PDF.
 *
 * Sold By carries the address on the GST certificate (owner, 19 Dec 2026), not the
 * warehouse address shown on the rest of the site (owner, 20 Dec 2026).
 */
(function () {
  'use strict';
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const paise = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const rs = (n) => '₹' + paise(n).toLocaleString('en-IN', { minimumFractionDigits: paise(n) % 1 ? 2 : 0, maximumFractionDigits: 2 });
  const low = (v) => String(v || '').toLowerCase();
  const qty = (i) => (Number(i.qty) > 0 ? Number(i.qty) : 1);

  function linesOf(o) {
    let cart = o.cart_items;
    if (typeof cart === 'string') { try { cart = JSON.parse(cart); } catch (e) { cart = []; } }
    return (Array.isArray(cart) ? cart : []).filter(Boolean);
  }
  function cartOf(o) {
    const cart = linesOf(o);
    const split = (cart[0] && cart[0]._split) || {};
    // A split order's invoice lists everything bought: it holds the whole payment.
    return !split.of && low(o.source) !== 'split' && Array.isArray(split.original_cart) ? split.original_cart : cart;
  }
  // Payment terms and the coupon stay on the order's own first line; the list of
  // everything bought (original_cart) is only the books.
  const partMeta = (o) => (linesOf(o).find((i) => i._payment && i._payment.mode === 'partial_cod') || {})._payment || null;

  /** What was charged, adding up line by line. Delivery and coupons are not
      stored as totals: whatever the books do not explain is one or the other. */
  function invoiceMoney(o) {
    const items = cartOf(o), part = partMeta(o);
    const subtotal = paise(items.reduce((s, i) => s + (Number(i.price) || 0) * qty(i), 0));
    const paid = (Number(o.amount_paise) || 0) / 100;
    // Part COD: amount_paise is only the deposit.
    const total = paise(part ? Number(part.full_total) || paid + (Number(part.balance) || 0) : paid || subtotal);
    const seen = new Set(); let coupons = 0;
    for (const { _coupon: c } of linesOf(o)) {
      const off = paise(c && c.discount), key = c && (c.code || off);
      if (off > 0 && !seen.has(key)) { seen.add(key); coupons += off; }
    }
    // A copied order can carry a coupon that was not taken off its price.
    if (paise(total - subtotal) === 0) coupons = 0;
    const rest = paise(total - (subtotal - coupons));
    return { items, subtotal, total, partial: !!part, discount: paise(coupons + Math.max(0, -rest)), shipping: Math.max(0, rest) };
  }

  // Books sent again: nothing was charged, and nothing is collected.
  const isReplacement = (o) => low(o.source) === 'replacement' || low(o.status) === 'replacement_pending'
    || /^IC-R-/i.test(o.razorpay_order_id || '') || cartOf(o).some((i) => i._replacement);
  const isFreeCopy = (o) => !(Number(o.amount_paise) > 0) && (['clone', 'split'].includes(low(o.source)) || isReplacement(o));
  const isCod = (o) => !isFreeCopy(o) && !partMeta(o) && !o.razorpay_payment_id
    && low(o.payment_status) !== 'paid' && !['paid', 'confirmed'].includes(low(o.status));
  function payLabel(o) {
    // Labelling a free copy Prepaid/COD on the invoice is wrong in both directions.
    if (isFreeCopy(o)) return isReplacement(o) ? 'Free Replacement (No Charge)' : 'Prepaid (No Charge on This Parcel)';
    if (low(o.status) === 'delivered') return 'Paid';
    if (partMeta(o)) return 'Part Paid Online, Rest on Delivery';
    return isCod(o) ? 'Cash on Delivery' : 'Prepaid (Online)';
  }

  function iacInvoiceHtml(o, opts) {
    const m = invoiceMoney(o), orderId = o.razorpay_order_id || o.id || '—';
    const date = new Date(o.created_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric' });
    const lines = m.items.map((i, idx) => `
      <tr style="${idx % 2 ? 'background:#f9f7f4;' : ''}">
        <td style="padding:10px 12px;font-size:13px;color:#2a1a08;">${esc(i.title || i.name || 'Book')}</td>
        <td style="padding:10px 12px;text-align:center;font-size:13px;">${qty(i)}</td>
        <td style="padding:10px 12px;text-align:right;font-size:13px;">${rs(i.price)}</td>
        <td style="padding:10px 12px;text-align:right;font-size:13px;font-weight:600;">${rs((Number(i.price) || 0) * qty(i))}</td>
      </tr>`).join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>Invoice ${esc(orderId)} — Ink &amp; Chai</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', Arial, sans-serif; background: #fff; color: #2a1a08; font-size: 14px; }
  .page { max-width: 760px; margin: 0 auto; padding: 40px 36px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 32px; border-bottom: 2px solid #c9a84c; padding-bottom: 20px; }
  .logo { font-family: Georgia, serif; font-size: 28px; color: #8a6a1f; font-weight: 700; letter-spacing: 0.02em; }
  .logo span { font-weight: 300; color: #a09080; }
  .invoice-meta { text-align: right; }
  .invoice-meta h2 { font-size: 22px; color: #8a6a1f; letter-spacing: 0.12em; text-transform: uppercase; font-weight: 600; margin-bottom: 6px; }
  .invoice-meta p { font-size: 12px; color: #888; line-height: 1.6; }
  .parties { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 28px; }
  .party-box { background: #fdf8ef; border: 1px solid #e8d9b0; padding: 16px 18px; border-radius: 4px; }
  .party-box h4 { font-size: 10px; letter-spacing: 0.22em; text-transform: uppercase; color: #8a6a1f; margin-bottom: 8px; font-weight: 600; }
  .party-box p { font-size: 13px; line-height: 1.7; color: #2a1a08; }
  .party-box strong { font-weight: 600; font-size: 14px; }
  .order-info { display: flex; gap: 16px; margin-bottom: 24px; flex-wrap: wrap; }
  .info-chip { background: #fdf8ef; border: 1px solid #e8d9b0; padding: 10px 16px; border-radius: 4px; font-size: 12px; }
  .info-chip span { display: block; font-size: 10px; color: #8a6a1f; letter-spacing: 0.15em; text-transform: uppercase; margin-bottom: 3px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 0; }
  thead th { background: #8a6a1f; color: #fff; padding: 11px 12px; font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; text-align: left; font-weight: 600; }
  thead th:nth-child(2), thead th:nth-child(3), thead th:nth-child(4) { text-align: center; }
  thead th:nth-child(3), thead th:nth-child(4) { text-align: right; }
  tbody tr:last-child td { border-bottom: 2px solid #c9a84c; }
  .totals { display: flex; justify-content: flex-end; margin-top: 0; }
  .totals-box { min-width: 240px; }
  .totals-row { display: flex; justify-content: space-between; padding: 7px 12px; font-size: 13px; border-bottom: 1px solid #f0e8d0; }
  .totals-row.grand { background: #8a6a1f; color: #fff; font-weight: 700; font-size: 15px; padding: 10px 12px; border-radius: 0 0 4px 4px; }
  .footer { margin-top: 36px; border-top: 1px solid #e8d9b0; padding-top: 18px; display: flex; justify-content: space-between; align-items: flex-end; }
  .footer-note { font-size: 11px; color: #a09080; line-height: 1.7; }
  .thanks { font-family: Georgia, serif; font-size: 18px; color: #8a6a1f; }
  @media print {
    body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .no-print { display: none !important; }
  }
</style>
</head>
<body>
<div class="page">

  <!-- Print / Save button (hidden on print) -->
  <div class="no-print" style="text-align:right;margin-bottom:20px;">
    <button onclick="window.print()"
      style="background:#8a6a1f;color:#fff;border:none;padding:10px 24px;font-size:13px;
             letter-spacing:0.1em;text-transform:uppercase;cursor:pointer;border-radius:3px;">
      🖨 Print / Save as PDF
    </button>
  </div>

  <!-- Header -->
  <div class="header">
    <div>
      <div class="logo">Ink &amp; <span>Chai</span></div>
      <p style="font-size:12px;color:#a09080;margin-top:4px;">inkandchai.in</p>
    </div>
    <div class="invoice-meta">
      <h2>Tax Invoice</h2>
      <p>${esc(orderId)}<br/>${date}</p>
    </div>
  </div>

  <!-- Sold By / Ship To -->
  <div class="parties">
    <div class="party-box">
      <h4>Sold By</h4>
      <p>
        <strong>Ink &amp; Chai</strong><br/>
        2379, Third Floor, Kucha Meer Hashim<br/>
        Turkman Gate, Near Masjid<br/>
        New Delhi, Delhi – 110006, India<br/>
        <span style="color:#8a6a1f;">support@inkandchai.in</span>
      </p>
    </div>
    <div class="party-box">
      <h4>Ship To</h4>
      <p>
        <strong>${esc(o.customer_name || '—')}</strong><br/>
        ${esc(o.customer_address || '—')}<br/>
        ${o.customer_phone ? `<span style="color:#555;">📞 ${esc(o.customer_phone)}</span>` : ''}
      </p>
    </div>
  </div>

  <!-- Order chips -->
  <div class="order-info">
    <div class="info-chip"><span>Order ID</span>${esc(orderId)}</div>
    <div class="info-chip"><span>Order Date</span>${date}</div>
    <div class="info-chip"><span>Payment</span>${payLabel(o)}</div>
    ${o.tracking_id ? `<div class="info-chip"><span>AWB / Tracking</span>${esc(o.tracking_id)}</div>` : ''}
  </div>

  <!-- Items table -->
  <table>
    <thead>
      <tr>
        <th>Description</th>
        <th style="text-align:center;">Qty</th>
        <th style="text-align:right;">Unit Price</th>
        <th style="text-align:right;">Amount</th>
      </tr>
    </thead>
    <tbody>${lines}</tbody>
  </table>

  <!-- Totals -->
  <div class="totals">
    <div class="totals-box">
      <div class="totals-row"><span>Subtotal</span><span>${rs(m.subtotal)}</span></div>
      ${m.discount ? `<div class="totals-row"><span>Discount</span><span>−${rs(m.discount)}</span></div>` : ''}
      <div class="totals-row"><span>${m.partial || isCod(o) ? 'Shipping + COD charge' : 'Shipping'}</span><span>${m.shipping ? rs(m.shipping) : 'FREE'}</span></div>
      <div class="totals-row grand"><span>Total</span><span>${rs(m.total)}</span></div>
    </div>
  </div>

  <!-- Footer -->
  <div class="footer">
    <div class="footer-note">
      Books are non-returnable after 7 days of delivery.<br/>
      For support: support@inkandchai.in · +91 76784 00508<br/>
      This is a computer-generated invoice.
    </div>
    <div class="thanks">Thank you! 📚☕</div>
  </div>

</div>${opts && opts.print ? '\n<script>window.onload = function () { window.print(); };<\/script>' : ''}
</body>
</html>`;
  }

  window.iacInvoiceMoney = invoiceMoney;
  window.iacInvoiceHtml = iacInvoiceHtml;
})();

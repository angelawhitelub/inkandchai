// Display only. The historical razorpay_payment_id column is shared by all
// gateways. Keep manual markers and fallback order/link IDs distinct from
// payment references. See utils/cashfree.js and utils/push-bot-order.js.
window.adminPayment = (() => {
  function describe(order) {
    const id = String(order.razorpay_payment_id || '').trim();
    const pending = !id && ['pending', 'pending_phonepe', 'pending_partial_phonepe'].includes(order.status);
    const label = 'Payment reference';
    if (/^pay_/.test(id)) return { gateway: 'Razorpay', label, ref: id };
    if (/^cf_order_/.test(id)) return { gateway: 'Cashfree', label: 'Gateway order ID', ref: id.slice(9) };
    if (/^cf_/.test(id)) return { gateway: 'Cashfree', label, ref: id.slice(3) };
    if (/^plink:/i.test(id)) return { gateway: 'Razorpay', label: 'Payment link ID', ref: id.slice(6) };
    if (id && !/^(prepaid|manual|cod)\s*:/i.test(id)) {
      return { gateway: 'PhonePe', label: /_L\d{1,3}$/.test(id) ? 'Payment link order ID' : label, ref: id };
    }
    const gateway = pending && order.cart_items?.[0]?._gateway === 'cashfree' ? 'Cashfree'
      : pending && order.status.endsWith('phonepe') ? 'PhonePe' : '';
    return { gateway, label, ref: '', pending };
  }

  function html(order, kind, esc) {
    if (kind === 'free') return '';   // books sent again: no payment of its own to show
    const { gateway, label, ref, pending } = describe(order);
    if (!gateway && !ref && !pending && kind === 'cod') return '';
    const awaiting = pending || kind === 'prepaid_pending';
    const title = kind === 'partial' ? 'Advance gateway' : 'Payment gateway';
    return `<div class="payment-info op-noid">
      <div class="payment-route">${title} <strong>${gateway || 'Not recorded'}</strong></div>
      <div class="payment-line"><div>${label}
        ${ref ? `<code>${esc(ref)}</code>` : `<span>${awaiting ? 'Awaiting payment' : 'Not recorded'}</span>`}
      </div>${ref ? `<button type="button" aria-label="Copy ${label.toLowerCase()}" aria-live="polite">Copy</button>` : ''}</div>
    </div>`;
  }

  document.addEventListener('click', async event => {
    const button = event.target.closest('.payment-line button');
    if (!button) return;
    const code = button.closest('.payment-line').querySelector('code');
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = 'Selected';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1800);
  });
  return { describe, html };
})();

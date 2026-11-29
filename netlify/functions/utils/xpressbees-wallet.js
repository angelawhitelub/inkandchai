/**
 * XpressBees wallet: read the balance and the COD remittance due, and recharge
 * the wallet FROM the COD remittance (no card, no bank) -- the same calls the
 * panel's "Recharge from COD Remittance" link makes (shipmentv2 bundle,
 * rechargeFromRemittance / previewRemittanceRecharge, 29 Nov 2026):
 *
 *   GET  {UCP}/wallet/headerbalance            -> data.balance | data.available_balance
 *   GET  {UCP}/billing/total-remittance-due    -> data.amount
 *   POST {UCP}/recharge/remittance/preview {amount}  -> status true, data
 *   POST {UCP}/recharge/remittance         {amount}  -> status true = recharged
 *
 * UCP is the panel API admin-xpressbees-labels already signs in to with the
 * booking login. The remittance form refuses less than ₹1,000 ("Minimum amount
 * should be 1000"); the ₹200 minimum in the panel is for card recharges only.
 * The preview names the amount and the COD AWBs whose remittance pays for it.
 *
 * Used only by the owner's Auto-ship run (xpressbees-auto-ship.js), which is
 * OFF until the owner switches it on. The money moves between the owner's own
 * XpressBees balances (remittance -> wallet); nothing is paid to anyone else.
 */

const MIN_RECHARGE = 1000;

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

/**
 * Pure: how much to recharge so `freight` can be booked with `buffer` left,
 * never below the ₹1,000 remittance minimum and never above what is due.
 * 0 = no recharge needed (or not possible).
 */
function rechargeAmount({ freight, balance, due = null, buffer = 200, min = MIN_RECHARGE }) {
  const need = Math.ceil((Number(freight) || 0) + buffer - (Number(balance) || 0));
  if (need <= 0) return { amount: 0, need: Math.max(0, need), reason: 'enough' };
  let amount = Math.max(min, need);
  if (due != null && amount > due) {
    amount = Math.floor(due);
    if (amount < min) return { amount: 0, need, reason: 'remittance_too_low' };
    return { amount, need, reason: 'capped_by_remittance' };
  }
  return { amount, need, reason: 'shortfall' };
}

async function balance(call) {
  const out = await call('/wallet/headerbalance');
  const d = out.data && out.data.data;
  const b = d ? num(d.balance ?? d.available_balance) : null;
  if (out.httpStatus !== 200 || b == null) throw new Error(`Could not read the XpressBees wallet (HTTP ${out.httpStatus}): ${String(out.raw || '').slice(0, 160)}`);
  return b;
}

async function remittanceDue(call) {
  const out = await call('/billing/total-remittance-due');
  const d = out.data && out.data.data;
  const a = d ? num(d.amount) : null;
  return out.httpStatus === 200 && a != null ? a : null;   // unknown is allowed; the recharge call decides
}

async function rechargePreview(call, amount) {
  const out = await call('/recharge/remittance/preview', { method: 'POST', body: { amount } });
  const d = out.data && out.data.data;
  const ok = out.httpStatus === 200 && out.data && out.data.status === true && !!d;
  // Live answer (29 Nov): { requested_amount, remittance_amount, selected_awb_count, awbs[] }
  // -- the COD AWBs whose remittance pays for it. Older bundles showed amounts.walletCreditAmount.
  const credit = d ? num((d.amounts && d.amounts.walletCreditAmount) ?? d.requested_amount) : null;
  const awbs = d && num(d.selected_awb_count);
  const msg = (out.data && (out.data.message || out.data.error)) || (ok ? '' : out.raw) || '';
  return { ok, data: d, credit, awbs, message: String(msg).slice(0, 300) };
}

async function recharge(call, amount) {
  const out = await call('/recharge/remittance', { method: 'POST', body: { amount }, ms: 45000 });
  const d = out.data || {};
  const ok = out.httpStatus === 200 && d.status === true;
  return { ok, message: String((typeof d.data === 'string' ? d.data : (d.message || d.error)) || out.raw || '').slice(0, 300) };
}

module.exports = { rechargeAmount, balance, remittanceDue, rechargePreview, recharge, MIN_RECHARGE };

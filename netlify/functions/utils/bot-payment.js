'use strict';

/**
 * A prepaid WhatsApp-bot order was paid: mark it, move it to Orders, tell the
 * customer and the owner. Shared by the 2-minute poll, the PhonePe webhook and
 * the customer's own return from PhonePe, so it claims the row first: only the
 * one that flips payment_status to 'paid' goes on.
 */
async function settleBotPayment(db, row, deps = {}) {
  const push = deps.pushBotOrder || require('./push-bot-order').pushBotOrder;
  const send = deps.sendText || require('./whatsapp').sendText;
  const { data, error } = await db.from('bot_order_requests')
    .update({ payment_status: 'paid', paid_at: new Date().toISOString() })
    .eq('id', row.id)
    .in('payment_status', ['created', 'partially_paid', 'expired', 'cancelled'])
    .select('id');
  if (error) throw new Error(error.message);
  if (!data || !data.length) return { ok: true, already: true };

  const cancelled = !!row.customer_cancelled_at || /cancel|discard/i.test(row.status || '');
  let problem = cancelled ? 'the customer had cancelled this order before paying, so it was not moved to Orders. Ship it or refund it' : '';
  if (row.order_pushed_id && !problem) problem = `it was already in Orders as ${row.order_pushed_id}, check it is not shipping as COD`;
  if (!problem) {
    try {
      const pushed = await push(db, { ...row, payment_status: 'paid' }, { paymentMode: 'prepaid' });
      if (!pushed.ok) problem = `it did not move to Orders: ${pushed.error}`;
      else console.log(`[bot-payment] pushed ${row.order_id} → ${pushed.order_id} (${pushed.status})`);
    } catch (e) { problem = `it did not move to Orders: ${e.message}`; }
  }
  if (problem) console.warn(`[bot-payment] ${row.order_id}: ${problem}`);

  const tell = async (to, text) => { try { await send(to, text); } catch (e) { console.error('[bot-payment] WhatsApp:', e.message); } };
  if (!cancelled) await tell(row.customer_phone, `✅ Payment received for order ${row.order_id}! Thank you 💚 We're dispatching your books shortly — you'll get a tracking link on WhatsApp once the courier picks it up. 📚`);
  if (process.env.STORE_OWNER_PHONE) {
    await tell(process.env.STORE_OWNER_PHONE, `💰 Payment received (WhatsApp bot order)\n🆔 ${row.order_id}\n👤 ${row.customer_name}\n📞 ${row.customer_phone}\n💳 ₹${Math.round((row.amount_paise || 0) / 100)}${problem ? `\n⚠️ But ${problem}.` : ''}`);
  }
  return { ok: true, problem };
}

module.exports = { settleBotPayment };

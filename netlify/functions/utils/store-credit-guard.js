'use strict';

/**
 * One order, one store credit (owner, 25 Dec 2026: "prevent double store credit
 * issuance if one has already been issued"). Used by everything that makes a
 * new credit: the admin's Issue Store Credit and the credit a return gives.
 *
 * An order counts together with its replacement, clone and split orders: the
 * customer paid for them once. Prepaid cashback and reward scratch cards are not
 * store credit. A failed read throws: "could not check" is never "none".
 */

const { isCashback } = require('./cashback');

const parse = (c) => { try { return Array.isArray(c) ? c : JSON.parse(c || '[]'); } catch { return []; } };
const LINKS = [['_replacement', 'original_order_id'], ['_clone', 'of'], ['_split', 'of']];

function parentOf(order) {
  const first = parse(order && order.cart_items)[0] || {};
  for (const [meta, key] of LINKS) {
    const id = first[meta] && first[meta][key];
    if (id) return String(id);
  }
  return '';
}

/** Order numbers of the same purchase: this order, the one it came from, and those made from either. */
async function family(db, order) {
  const own = String(order.razorpay_order_id || order.id || '');
  const ids = new Set([own, parentOf(order)].filter(Boolean));
  const roots = [...ids];
  const found = await Promise.all(LINKS.map(([meta, key]) => db.from('orders').select('razorpay_order_id')
    .in(`cart_items->0->${meta}->>${key}`, roots).limit(50)));
  for (const { data, error } of found) {
    if (error) throw new Error(`linked orders: ${error.message}`);
    for (const o of data || []) if (o.razorpay_order_id) ids.add(o.razorpay_order_id);
  }
  return [...ids];
}

const isStoreCredit = (c) => !!c && Number(c.min_subtotal_paise) === Number(c.value_paise) && !isCashback(c);

/** Every store credit already made for this purchase, oldest first. */
async function creditsFor(db, order) {
  const ids = await family(db, order);
  // A credit made without an order number carries the row id instead.
  const sources = [...new Set([...ids, String(order.id || '')].filter(Boolean))];
  const { data, error } = await db.from('scratch_cards')
    .select('id, code, value_paise, min_subtotal_paise, status, created_at, redeemed_order_id, source_order_id')
    .in('source_order_id', sources).order('created_at', { ascending: true });
  if (error) throw new Error(`store credits: ${error.message}`);
  return (data || []).filter(isStoreCredit);
}

module.exports = { creditsFor, family, isStoreCredit, parentOf };

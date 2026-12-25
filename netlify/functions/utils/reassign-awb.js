'use strict';

/**
 * A new AWB for one booked order, from the same courier (owner, 25 Dec 2026:
 * "add a reassign awb feature in admin panel for a particular order which will
 * do these things 1. cancel the current awb 2. ship with the same courier and
 * assign different awb").
 *
 *   plan()  reads only. Says whether it can be done, on which service and at
 *           what price. Everything that could stop the second booking (pincode,
 *           price, wallet, address, holds, a second live booking) is checked
 *           HERE, while the old AWB is still alive.
 *   run()   plan() again, then: cancel the old AWB with whoever booked it, move
 *           the order to Unshipped with that AWB filed in previous_tracking_ids
 *           (utils/courier-reship, same as a courier cancel), book the same
 *           courier, save the new AWB, send the customer the new number.
 *
 * If the booking is refused after the cancel, the order stays in Unshipped, so
 * the Ship buttons and the 9 PM run still pick it up. Nothing is lost.
 *
 * XpressBees: booked again through xpressbees-ship under a "-R1" number (a
 * cancelled number stays reserved there). NimbusPost: its order is cancelled
 * for good and pushed again under a free "-C" number, so the new label carries
 * the address and amount as they are now, not as they were at the first push.
 */

const { reshipOrder, unshippedStatus, prevAwbs, prevAwbsText } = require('./courier-reship');

const OPEN = ['shipped', 'paid', 'confirmed', 'cod_pending', 'partial_cod_pending', 'replacement_pending'];
const NP_SUFFIXES = ['-C', '-C2', '-C3', '-C1'];
const NP_WAIT = { tries: 8, ms: 2500 };

const idOf = (o) => String((o && (o.razorpay_order_id || o.id)) || '');
const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rs = (n) => (n == null ? null : Math.round(Number(n) * 100) / 100);

/** Pure: why this order can not get a new AWB, from its own row. '' = go on. */
function refusal(o) {
  const status = String((o && o.status) || '').toLowerCase();
  if (!String((o && o.tracking_id) || '').trim()) return 'This order has no AWB yet. Use the Ship buttons.';
  if (!OPEN.includes(status)) return `The order is marked ${status.replace(/_/g, ' ') || 'unknown'}, so its parcel is not waiting for pickup.`;
  if (o.shipment_moved_at) return 'The courier has already picked this parcel up.';
  if (o.late_cancel_at || o.cancellation_requested_at) return 'The customer has asked to cancel this order.';
  if (/india\s*post/i.test(o.courier_name || '')) return 'India Post parcels are booked by hand, so their number can not be changed here.';
  const abroad = require('./international').shipCountry(o);
  if (abroad) return `This parcel goes to ${abroad.name}. International parcels are booked by hand.`;
  return '';
}

/** Pure: the order as it is once its AWB is gone. */
function clearedRow(o) {
  const next = unshippedStatus(o);
  return {
    ...o,
    // A free replacement has no unshipped status of its own in courier-reship.
    status: next === 'shipped' ? 'replacement_pending' : next,
    tracking_id: null, courier_name: null, tracking_url: null, awb_assigned_at: null,
    previous_tracking_ids: prevAwbsText([...prevAwbs(o.previous_tracking_ids), String(o.tracking_id).trim()]),
  };
}

/** Pure: the courier on this NimbusPost booking, in a list of quotes. Same service only. */
function sameCourier(available, shipment, storedName) {
  const list = (available || []).filter(Boolean);
  const id = String((shipment && shipment.courier_id) || '');
  const names = [shipment && shipment.courier_name, storedName].map(squash).filter(Boolean);
  const c = list.find((x) => id && String(x.courierId || '') === id)
    || names.map((n) => list.find((x) => squash(x.courierName) === n)).find(Boolean);
  if (!c) return [];
  const paise = Number(c.result && c.result.totalPaise);
  return [{ key: 'same', id: c.courierId, name: c.courierName, paise: Number.isFinite(paise) ? paise : null }];
}

const no = (reason, extra) => ({ ok: false, reason, ...extra });

async function planXpressbees(ctx) {
  const { order, next, deps } = ctx;
  const xb = deps.xb || require('./xpressbees');
  const ship = deps.xbShip || require('../xpressbees-ship');
  const built = await ship.buildOrder(next, ship.reshipSuffix(next));
  const p = built.payload;
  const quotes = await xb.serviceability({
    origin: xb.pickupFromEnv().pincode, destination: built._meta.pincode,
    paymentType: p.payment_type, orderAmount: p.order_amount,
    weight: p.package_weight, length: p.package_length, breadth: p.package_breadth, height: p.package_height,
  });
  const c = ship.xbCouriers(quotes)[0];
  if (!c) return no(`XpressBees does not serve pincode ${built._meta.pincode} right now.`);
  const wallet = await (deps.xbWallet || (async () => {
    const call = require('../admin-xpressbees-labels').lib.makeCaller({});
    return require('./xpressbees-wallet').balance(call);
  }))().catch(() => null);
  return {
    ok: true, via: 'xpressbees', courier: c.name, price: rs(c.total_charges), wallet: rs(wallet),
    collect: Number(built._meta.collectable) || 0, pincode: String(built._meta.pincode), was: order.courier_name || 'XpressBees',
  };
}

async function planNimbus(ctx) {
  const { order, next, id, awb, deps } = ctx;
  const v2 = require('./nimbuspost-v2');
  const npAuto = deps.npAuto || require('./np-auto-ship');
  if (!deps.pushOrder && !process.env.NIMBUSPOST_API_KEY) return no('The NimbusPost push key is missing.');
  const list = deps.listOrders || v2.listOrders;
  const call = ctx.call || (ctx.call = deps.call || v2.makeV2Caller());
  const same = (a) => String(a || '').trim().toUpperCase() === awb.toUpperCase();
  const row = (await list(call, { awb, order_status: 'all' }, { max: 20, pageSize: 20 })).find((r) => same(r && r.shipment && r.shipment.awb));
  if (!row) return no(`NimbusPost does not know AWB ${awb} (${order.courier_name || 'unknown courier'}), so it can not be cancelled from here. Cancel it in that courier's panel.`);

  const cancel = deps.cancelNimbus || require('./nimbuspost-order-cancel').cancelNimbusOrderForGood;
  const dry = await cancel({ orderNumber: id, awb, dryRun: true });
  if (!dry.handled) return no(dry.error || 'NimbusPost could not be read. Try again in a minute.');
  if (dry.moving.length) return no(`NimbusPost says a parcel for this order has already left: ${dry.moving.map((x) => `${x.awb || x.order_number} (${String(x.status).replace(/_/g, ' ')})`).join(', ')}.`);
  if (!(dry.would_cancel || []).some((x) => same(x.awb))) return no(`NimbusPost will not cancel AWB ${awb}.`);

  const numbers = npAuto.NUMBERS.map((s) => id + s);
  const taken = new Set((await list(call, { order_number: numbers.join(','), order_status: 'all' }, { max: 50, pageSize: 50 }))
    .map((r) => String((r && r.order_number) || '').trim().toUpperCase()));
  const suffix = NP_SUFFIXES.find((s) => !taken.has((id + s).toUpperCase()));
  if (!suffix) return no('This order has been booked in NimbusPost too many times already. Book it by hand in the panel.');

  const payload = await (deps.buildPayload || require('../nimbuspost-order-push').buildPayload)(next);
  const slim = {
    ...npAuto.slimNp(row), pin: String(payload.pincode), value: Number(payload.amount) || 500,
    pay: /pre/i.test(payload.payment_method) ? 'prepaid' : 'cod',
  };
  const pickup = await (deps.pickupPincode || npAuto.pickupPincode)(call);
  const [q] = await npAuto.quoteChunk(call, [slim], { pickup }, { sleep: deps.sleep, rank: (avail) => sameCourier(avail, row.shipment, order.courier_name) });
  const name = (row.shipment && row.shipment.courier_name) || order.courier_name || 'This courier';
  if (!q.couriers) return no(q.none ? `${name} does not serve pincode ${slim.pin} right now, so the same courier can not take it again.` : `NimbusPost gave no price: ${q.error}`);
  const c = q.couriers[0];
  const wallet = await npAuto.walletBalance(call).catch(() => null);
  const others = (dry.would_cancel || []).filter((x) => x.awb && !same(x.awb)).map((x) => x.awb);
  return {
    ok: true, via: 'nimbuspost', courier: c.name, price: c.paise == null ? null : rs((c.paise / 100) * (1 + npAuto.GST)), wallet: rs(wallet),
    collect: slim.pay === 'cod' ? slim.value : 0, pincode: slim.pin, was: name,
    ...(others.length ? { also_cancels: others } : {}),
    np: { suffix, pick: c },
  };
}

/** Everything that must hold before the old AWB is touched. Reads only. */
async function plan(sb, order, deps = {}) {
  const id = idOf(order);
  const awb = String(order.tracking_id || '').trim();
  const stop = refusal(order);
  if (stop) return no(stop);

  const live = (await (deps.checkPickups || require('./pickup-live').checkPickups)([order])).get(order.id) || {};
  if (live.state === 'cancelled') return no(`The courier has already cancelled AWB ${awb}. The order goes back to Unshipped by itself within the hour, then book it again.`);
  if (live.state === 'moved') return no(`The courier says "${live.status}" for AWB ${awb}: the parcel has already left, so it can not be cancelled.`);
  if (live.state !== 'waiting') return no(`No courier answered for AWB ${awb}, so it was left alone. Try again in a minute.`);

  const via = live.channel === 'xpressbees' ? 'xpressbees' : 'nimbuspost';
  const next = clearedRow(order);
  const hold = (await (deps.preorderChecker || require('./preorder-hold').preorderChecker)(sb))(next);
  if (hold) return no(`It would not be booked again yet: ${hold.reason}.`);
  const guard = await (deps.bookingGuard || require('./booking-guard').bookingGuard)({ courier: via, released: [id] });
  const block = guard(order, { rebookingAwb: awb });
  if (block) return no(`It would not be booked again: ${block.reason}.`);

  const ctx = { order, next, id, awb, deps };
  let p;
  try { p = await (via === 'xpressbees' ? planXpressbees : planNimbus)(ctx); }
  catch (e) { return no(String(e.message || e).slice(0, 300)); }
  if (!p.ok) return p;
  if (p.wallet != null && p.price != null && p.wallet < p.price) {
    return no(`The ${via === 'xpressbees' ? 'XpressBees' : 'NimbusPost'} wallet has ₹${p.wallet} and the new booking costs about ₹${p.price}. Recharge it first.`);
  }
  return { ...p, order_id: id, awb, live: live.status, next, call: ctx.call };
}

/** What the admin screen may see of a plan. */
function publicPlan(p) {
  if (!p.ok) return { ok: false, reason: p.reason };
  const { next, call, np, ...rest } = p;
  return rest;
}

async function bookXpressbees(sb, p, deps) {
  const ship = deps.xbShip || require('../xpressbees-ship');
  require('./booking-guard').resetPanelCache();
  // The guard ran in plan(); the panel can still show the old booking for a minute.
  const out = await ship.processOrders([p.order_id], { supabase: sb, force: true, bookingGuard: () => null });
  const b = out.booked[0];
  if (b) return { awb: String(b.awb), courier: b.courier_name, price: rs(b.courier_charges), saved: b.db_updated !== false, notified: !!(b.notified && (b.notified.whatsapp || b.notified.email)) };
  const f = out.failed[0] || out.skipped[0] || {};
  return { error: f.hint || f.error || f.reason || 'XpressBees gave no reason' };
}

async function bookNimbus(sb, p, deps) {
  const v2 = require('./nimbuspost-v2');
  const npAuto = deps.npAuto || require('./np-auto-ship');
  const list = deps.listOrders || v2.listOrders;
  const wait = deps.sleep || sleep;
  const number = p.order_id + p.np.suffix;
  await (deps.pushOrder || require('../nimbuspost-order-push').pushOrder)({ ...p.next, razorpay_order_id: number }, process.env.NIMBUSPOST_API_KEY);
  await sb.from('orders').update({ nimbus_pushed_at: new Date().toISOString() }).eq('id', p.next.id);
  let row = null;
  for (let i = 0; i < NP_WAIT.tries && !row; i++) {
    await wait(NP_WAIT.ms);
    const rows = await list(p.call, { order_number: number, order_status: 'all' }, { max: 20, pageSize: 20 }).catch(() => []);
    row = rows.find((r) => r && r.order_id && String(r.status_tab || '').toLowerCase() === 'new' && !(r.shipment && r.shipment.awb)) || null;
  }
  if (!row) return { error: 'NimbusPost has not listed the new order yet. Use "Ship via NimbusPost" in a minute' };
  const out = await npAuto.bookChunk({ call: p.call, supabase: sb }, [{ ...npAuto.slimNp(row), order_id: p.order_id, couriers: [p.np.pick] }], deps);
  const b = out.booked[0];
  if (b) return { awb: b.awb, courier: b.courier, price: b.price, saved: b.saved, notified: b.notified };
  return { error: (out.failed[0] && out.failed[0].error) || 'NimbusPost gave no reason' };
}

/**
 * Cancel and book again. `awb` is the AWB the admin saw: anything else on the
 * order now means it changed (or the button was pressed twice), and it stops.
 * { ok, changed, old_awb, awb, courier, ... } -- changed: the old AWB is gone.
 */
async function run(sb, order, { awb } = {}, deps = {}) {
  const now = String(order.tracking_id || '').trim();
  if (awb && now !== String(awb).trim()) return { ok: false, changed: false, reason: `This order now has ${now ? `AWB ${now}` : 'no AWB'}, not ${awb}. Open it again to see the latest.` };
  const p = await plan(sb, order, deps);
  if (!p.ok) return { ok: false, changed: false, reason: p.reason };

  let clean = true, note = '';
  if (p.via === 'xpressbees') {
    const c = await (deps.cancelCourier || require('./courier-shipment-cancel').cancelCourierShipment)(order);
    if (!['cancelled', 'already_cancelled'].includes(c.action)) return { ok: false, changed: false, reason: c.message };
  } else {
    const cancel = deps.cancelNimbus || require('./nimbuspost-order-cancel').cancelNimbusOrderForGood;
    const c = await cancel({ orderNumber: p.order_id, awb: p.awb, reason: 'New AWB requested by the store' });
    const gone = [...(c.cancelled || []), ...(c.already || [])].some((x) => String(x.awb).toUpperCase() === p.awb.toUpperCase());
    if (!gone) return { ok: false, changed: false, reason: c.message || c.error || `NimbusPost did not cancel AWB ${p.awb}.` };
    // Another copy of the same order could not be stopped: do not add a parcel.
    if (!c.ok && !c.alreadyCancelled) { clean = false; note = c.message; }
  }

  const base = { changed: true, order_id: p.order_id, old_awb: p.awb, via: p.via };
  const r = await reshipOrder(sb, order, { awb: p.awb, status: p.next.status });
  if (r.outcome !== 'reshipping') return { ...base, ok: false, reason: `AWB ${p.awb} is cancelled, but the order could not be updated (${r.reason}). Open it again before booking.` };
  const waiting = `AWB ${p.awb} is cancelled and the order is back in Unshipped.`;
  if (!clean) return { ...base, ok: false, unshipped: true, status: p.next.status, reason: `${waiting} It was not booked again: ${note}` };

  let b;
  try { b = await (p.via === 'xpressbees' ? bookXpressbees : bookNimbus)(sb, p, deps); }
  catch (e) { b = { error: String(e.message || e).slice(0, 300) }; }
  if (b.error) return { ...base, ok: false, unshipped: true, status: p.next.status, reason: `${waiting} ${p.courier} did not take it again: ${b.error}` };
  if (!b.saved) {
    // The NimbusPost AWB sync may have written the same number a moment earlier.
    const { data } = await sb.from('orders').select('id,tracking_id').eq('id', order.id);
    b.saved = !!(data && data[0] && String(data[0].tracking_id || '') === b.awb);
  }
  console.log(`[reassign-awb] ${p.order_id}: ${p.awb} -> ${b.awb} (${b.courier})`);
  return {
    ...base, ok: true, awb: b.awb, courier: b.courier, price: b.price, saved: b.saved, notified: b.notified,
    tracking_url: require('./tracking-url').buildTrackingUrl({ courier: b.courier, awb: b.awb, orderNumber: p.order_id }),
  };
}

module.exports = { plan, run, publicPlan, refusal, clearedRow, sameCourier };

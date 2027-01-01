/**
 * Which scheduled jobs run, and who else may start one.
 *
 * Every handler is also an HTTP route (/.netlify/functions/<name>), and that
 * includes the cron jobs. Most of them do no auth of their own -- they were
 * written for Netlify's scheduler, which never came in over HTTP -- and several
 * hold ADMIN_SECRET and use it to enqueue their background worker. So a bare
 * `curl -X POST https://inkandchai.in/.netlify/functions/request-reviews-scheduled`
 * messaged customers, and the same one-liner started refund retries, COD
 * cancellations and WhatsApp broadcasts on demand.
 *
 * The cron path never reaches this check: scheduled() in worker/index.js calls
 * the handler directly. Nor do the in-process self-calls (a scheduler fetching
 * its own -background sibling), which go straight to runHandler. Only a request
 * that arrived from outside the Worker is gated.
 *
 * Kept apart from worker/index.js so it can be tested under plain Node.
 */
import adminAuth from '../netlify/functions/utils/admin-auth.js';

const { requireAdmin } = adminAuth;

// Which scheduled handlers may actually run. A cron expression fans out to
// every handler registered against it, and several money-critical jobs share a
// trigger (auto-cancel-stale-cod and phonepe-reconcile-refunds-scheduled are
// both "15 * * * *"). Listing jobs explicitly means adding a trigger can never
// silently start a job nobody asked for. To enable a job: add its name here AND
// its cron to [triggers] in wrangler.toml.
export const ENABLED_JOBS = new Set([
  // sync / reporting
  'nimbuspost-awb-sync-scheduled',
  'xpressbees-status-sync-scheduled',
  'courier-status-sync-scheduled',
  'xpressbees-queue-cleanup-scheduled',
  'xpressbees-queue-sweep-scheduled',  // every 15 min: cancelled / shipped-elsewhere rows leave XB Pending
  'cancelled-parcels-scheduled',    // stops waiting parcels of cancelled orders, owner told of the rest
  'double-booking-sweep-scheduled',   // every 15 min: extra AWB of a live order cancelled before pickup (own AWB must be live)
  'courier-cancel-reship-scheduled',  // hourly: open order whose AWB the courier cancelled -> back to Unshipped (live check, no second booking)
  'nimbuspost-closed-sweep-scheduled', // hourly: NimbusPost orders of cancelled/refunded orders cancelled for good (scope order)
  'xpressbees-closed-sweep-scheduled', // hourly: XpressBees AWBs of cancelled/refunded orders cancelled before pickup
  'support-ticket-sla-scheduled',
  'auto-recover-carts',
  'daily-unshipped-report',
  'shipment-daily-report-scheduled',
  'xb-late-report-scheduled',       // 11:00 IST Mon-Sat: late / stuck / lost XpressBees parcels -> their account manager (off until XB_LATE_REPORT_TO is set)
  'not-picked-up-report-scheduled',
  'return-tracking-scheduled',
  'rto-restock-scheduled',          // hourly: RTO parcels delivered back -> books onto the /admin/pick/ shelf, once
  'xpressbees-labels-send-scheduled',
  'nimbuspost-labels-send-scheduled',
  'stock-delay-notify-scheduled',
  'address-ask-scheduled',          // */15: thin address -> ask customer, hold, cancel COD at deadline (ADDRESS_ASK=on)
  'restock-alert-scheduled',        // 10:30 IST: books to order (email + WhatsApp to the owner)
  'pickup-complaints-scheduled',    // :10 and :40: marks orders whose customer complains about the pickup (writes KV only)
  'cod-chat-cancel-scheduled',      // hourly 9:50-20:50 IST: cancels unpaid COD orders not picked up whose customer asked on WhatsApp
  'complaint-labels-scheduled',     // 16:00 IST: those customers' labels to the owner (email + WhatsApp); 16:15 retries
  'deploy-drift-check',
  // money safety nets
  'phonepe-payment-sweep-scheduled',
  'replay-lost-orders',
  'auto-cancel-stale-cod',
  'phonepe-reconcile-scheduled',
  'phonepe-retry-refunds-scheduled',
  'phonepe-reconcile-refunds-scheduled',
  'rto-auto-refund-scheduled',
  'auto-push-replacements-scheduled',
  'nimbuspost-push-sweep-scheduled',
  // customer messaging
  'request-reviews-scheduled',
  'bot-order-followup-background',
  'whatsapp-broadcast-scheduled',
  'whatsapp-broadcast-oneoff',
  'rto-reship-offer-scheduled',     // WhatsApp part needs WHATSAPP_RTO_RESHIP_TEMPLATE
  'delivery-failed-ask-scheduled',
  'duplicate-ask-scheduled',       // every 15 min, 09-21 IST: which of the same-book orders to keep (COD cancelled on answer)
  'ndr-manager',                   // hourly: XpressBees NDR list + AI read; sends actions only behind owner switch (default OFF)
  'support-mail-forward-scheduled', // every 5 min: customer emails in support@ -> care team (off until SUPPORT_MAIL_FORWARD_TO is set)
  'support-ticket-ai-scheduled',   // every 15 min: AI suggested replies for waiting tickets; auto-send only behind owner switch (default OFF)
  // catalogue
  'bestseller-agent-scheduled',
  'title-scout-scheduled',          // nightly: requests / authors / new releases -> review queue, score, owner email
  'trend-radar-scheduled',          // 08:15 IST: Wikipedia/news spikes -> books to push + drafts to review, breakout model; owner email
  'rto-address-learn-scheduled',   // nightly: returned parcels' scans -> what the COD check knows; reads only
  'ai-related-scheduled',          // nightly AI vectors for "You may also like"; no messages
  'reading-list-agent-scheduled',  // one AI reading list every few days (draft unless auto-publish); no messages
  'lifetime-sales-scheduled',
  'busy-ship-scheduled',            // every 15 min: >100 copies in 24 h → product page ships a day later
  'unpicked-auto-cancel-scheduled', // hourly: not picked up 10+ days -> cancel + refund (KV switch, default OFF)
  'pay-later-offer-scheduled',      // hourly 10-20 IST: Pay Later offer to checkouts left 48 h ago (KV switch, default OFF)
  'pay-later-scheduled',            // hourly: Pay Later link on delivery, paid check, overdue alert (no-op until orders exist)
  'pay-offer-scheduled',            // every 15 min: does Cashfree still run the Paytm cashback shown on the site; no messages
  'packing-run-scheduled',          // 21:37 IST: starts the packing list on GitHub; 21:52 only if it has not gone out (off until PACKING_RUN_GITHUB_TOKEN is set)
  'xpressbees-auto-ship',           // 21:00 IST: clear panel, price, recharge from COD remittance, book, rest to NimbusPost (KV switch, default OFF)
  // auto-mark-delivered is deliberately absent: delivered now comes from the
  // NimbusPost webhook. Run it by hand if orders stick in out_for_delivery.
]);

/**
 * Every name that is a cron job, whether or not it is enabled. A disabled job
 * is still a job: turning its cron off must not leave it open to the public.
 */
export function scheduledJobNames(schedules, enabled = ENABLED_JOBS) {
  return new Set([...Object.keys(schedules || {}), ...enabled]);
}

/**
 * null when the request may proceed, otherwise the 401/403/503 to send back.
 *
 * Owner access only, by the same rules as every admin endpoint: a signed owner
 * session (X-Admin-Token or the admin cookie) or the legacy X-Admin-Key. A
 * support-staff token is refused, since no job is in the staff permission list.
 * Every method is gated, OPTIONS included -- request-reviews-scheduled and most
 * of the others ignore the method and would run on a preflight.
 */
export function refuseAnonymousJobRun(name, request, jobNames) {
  if (!jobNames.has(name)) return null;

  const headers = {};
  for (const [k, v] of request.headers) headers[k.toLowerCase()] = v;
  // endpointName() in admin-auth reads the function name off the path.
  const event = { path: new URL(request.url).pathname, headers };

  const block = requireAdmin(event, { 'Cache-Control': 'no-store' });
  if (!block) return null;

  console.warn(`[job-guard] refused ${request.method} ${name} (${block.statusCode})`);
  return new Response(block.body, { status: block.statusCode, headers: block.headers });
}

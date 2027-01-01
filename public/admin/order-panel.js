/* Order side panel (owner, 11 Dec 2026): every order number in the admin opens
   the order in a window on the right, with its actions (cancel, refund, replace,
   return, edit, ship…). The actions are the Orders tab's own functions from
   index.html, so their confirmations and rules are the same in both places. */
(function () {
  'use strict';

  var ID = '(?:IC-(?:R-)?(?:CW-|W-)?\\d{8}-[A-Z0-9]{4,8}(?:-(?:S|N)\\d{1,2})?)';
  var FIND = new RegExp('(^|[^A-Za-z0-9_-])(' + ID + ')(?![A-Za-z0-9_])', 'gi');
  var FULL = new RegExp('^' + ID + '$', 'i');
  var SKIP = 'a,button,script,style,textarea,input,select,option,[contenteditable],.oid,.op-noid';
  var ENDED = ['cancelled', 'refunded', 'refund_pending', 'refund_failed'];

  var op = { id: '', row: null, trail: [], seq: 0, sig: '', collapsed: false, fetching: false, error: '', timer: null, more: false };

  function isOrderId(v) { return FULL.test(String(v || '').trim()); }
  function keyOf(o) { return String((o && (o.razorpay_order_id || o.id)) || ''); }
  function same(a, b) { return String(a || '').toUpperCase() === String(b || '').toUpperCase(); }
  function low(v) { return String(v || '').toLowerCase(); }
  function inList() { return allOrders.find(function (o) { return same(keyOf(o), op.id); }) || null; }

  // ── Order numbers become links, wherever the admin prints them ──────────
  function linkify(root) {
    if (!root) return;
    if (root.nodeType === 3) { if (root.parentElement && !root.parentElement.closest(SKIP)) wrap(root); return; }
    if (root.nodeType !== 1 || root.closest(SKIP) || root.textContent.toUpperCase().indexOf('IC-') < 0) return;
    var walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var hits = [], n;
    while ((n = walk.nextNode())) if (/IC-/i.test(n.nodeValue) && !n.parentElement.closest(SKIP)) hits.push(n);
    hits.forEach(wrap);
  }
  function wrap(node) {
    var text = node.nodeValue, last = 0, m, frag = null;
    FIND.lastIndex = 0;
    while ((m = FIND.exec(text))) {
      var at = m.index + m[1].length;
      frag = frag || document.createDocumentFragment();
      frag.appendChild(document.createTextNode(text.slice(last, at)));
      var a = document.createElement('a');
      a.className = 'oid';
      a.href = orderLinkHref(m[2].toUpperCase());
      a.draggable = false;
      a.title = 'Open this order';
      a.textContent = m[2];
      frag.appendChild(a);
      last = at + m[2].length;
      FIND.lastIndex = last;
    }
    if (!frag) return;
    frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
  function watch() {
    linkify(document.body);
    var queue = new Set(), due = false;
    new MutationObserver(function (list) {
      list.forEach(function (m) { m.addedNodes.forEach(function (n) { queue.add(n); }); });
      if (due || !queue.size) return;
      due = true;
      setTimeout(function () {
        due = false;
        var nodes = Array.from(queue); queue.clear();
        nodes.forEach(function (n) { if (n.isConnected) linkify(n); });
      }, 30);
    }).observe(document.body, { childList: true, subtree: true });
    // Capture phase: many order numbers sit inside a card that has its own click.
    // A click opens the order. Only a real drag (the mouse moved while held)
    // is someone selecting the number to copy it. Text that happens to be
    // selected is not: in Not Picked Up the number selected itself on the
    // first click, and that click then did nothing (owner, 12 Dec).
    var down = null;
    document.addEventListener('pointerdown', function (e) {
      var a = e.target.closest && e.target.closest('.oid');
      down = a ? { x: e.clientX, y: e.clientY } : null;
      if (a && e.button === 0) prefetch(a.textContent);
    }, true);
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('.oid');
      if (!a) return;
      e.stopPropagation();
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;   // new tab, as any link
      e.preventDefault();
      var dragged = down && Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 6;
      down = null;
      if (dragged && String(window.getSelection() || '').trim()) return;   // copying the number
      var sel = window.getSelection();
      if (sel && sel.rangeCount && a.contains(sel.anchorNode)) sel.removeAllRanges();
      openOrderPanel(a.textContent, !!a.closest('#orderPanel'));
    }, true);
    // Start reading the order while the mouse rests on its number, so the
    // window is usually filled by the time it opens.
    var hover = null;
    document.addEventListener('mouseover', function (e) {
      var a = e.target.closest && e.target.closest('.oid');
      clearTimeout(hover);
      if (a) hover = setTimeout(function () { prefetch(a.textContent); }, 120);
    });
  }

  // ── Reading one order (shared by the hover start and the window) ────────
  var early = {};
  function fetchOrder(id) {
    return adminFetch('/.netlify/functions/get-orders?order=' + encodeURIComponent(id)).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { res: res, data: data }; });
    });
  }
  function prefetch(id) {
    id = String(id || '').trim().toUpperCase();
    if (!isOrderId(id) || same(id, op.id)) return;
    var c = early[id];
    if (c && Date.now() - c.at < 20000) return;
    Object.keys(early).forEach(function (k) { if (Date.now() - early[k].at > 20000) delete early[k]; });
    c = early[id] = { at: Date.now(), p: fetchOrder(id) };
    c.p.catch(function () { delete early[id]; });
  }
  function takeEarly(id) {
    var c = early[id];
    delete early[id];
    return c && Date.now() - c.at < 20000 ? c.p : null;
  }

  // ── The panel ───────────────────────────────────────────────────────────
  function shell() {
    var el = document.getElementById('orderPanel');
    if (el) return el;
    el = document.createElement('aside');
    el.id = 'orderPanel';
    el.setAttribute('aria-label', 'Order details and actions');
    el.innerHTML = '<button type="button" class="op-tab op-noid" id="opTab" title="Open the order window again"></button><div class="op-head op-noid" id="opHead"></div><div class="op-body" id="opBody" tabindex="-1"></div>';
    document.body.appendChild(el);
    document.getElementById('opTab').addEventListener('click', function () { collapse(false); });
    el.addEventListener('keydown', function (e) { if (e.key === 'Escape') closePanel(); });
    el.addEventListener('toggle', function (e) { if (e.target.id === 'opMore') op.more = e.target.open; }, true);
    // The order functions look the order up in allOrders, which a refresh
    // empties and refills. Put this one back before any of them runs.
    ['click', 'change'].forEach(function (t) { el.addEventListener(t, keepInList, true); });
    return el;
  }
  // Marked, so a list that holds nothing else still counts as not loaded (index.html).
  function markTemp(row) { if (!row._opTemp) Object.defineProperty(row, '_opTemp', { value: true }); }
  function keepInList() {
    if (!op.row || inList()) return;
    markTemp(op.row);
    allOrders.push(op.row);
  }

  function openOrderPanel(orderId, fromPanel) {
    orderId = String(orderId || '').trim().toUpperCase();
    if (!orderId) return;
    if (fromPanel && op.id && !same(op.id, orderId)) op.trail.push(op.id);
    else if (!fromPanel) op.trail = [];
    op.id = orderId;
    op.row = inList();
    op.error = '';
    op.more = false;
    shell().classList.add('open');
    collapse(false);
    paint();
    document.getElementById('opBody').scrollTop = 0;
    refresh(true);
  }
  function closePanel() {
    clearTimeout(op.timer);
    op.seq++; op.id = ''; op.row = null; op.trail = [];
    var el = document.getElementById('orderPanel');
    if (el) el.classList.remove('open');
    document.body.classList.remove('op-open');
  }
  function collapse(on) {
    op.collapsed = !!on;
    shell().classList.toggle('collapsed', op.collapsed);
    document.body.classList.toggle('op-open', !!op.id && !op.collapsed);
    document.getElementById('opTab').textContent = '◂ ' + op.id.replace(/^.*-\d{8}-/, '');
  }

  /** The saved order, straight from the database: the list can be minutes old. */
  async function refresh(useEarly) {
    var seq = ++op.seq, id = op.id;
    clearTimeout(op.timer);
    op.fetching = true; head();
    try {
      var got = await ((useEarly === true && takeEarly(id)) || fetchOrder(id));
      var res = got.res, data = got.data;
      if (seq !== op.seq) return;
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      var row = (data.orders || []).find(function (o) { return same(keyOf(o), id); });
      if (!row) throw new Error('No order with this number was found.');
      var at = allOrders.findIndex(function (o) { return String(o.id) === String(row.id); });
      if (at >= 0) { if (allOrders[at]._opTemp) markTemp(row); allOrders[at] = row; }
      op.row = row; op.error = '';
    } catch (e) {
      if (seq !== op.seq) return;
      op.error = e.message;
    }
    op.fetching = false;
    paint();
    if (op.row && typeof fetchWaStatus === 'function') fetchWaStatus([op.row]);
  }

  /** index.html calls this after every redraw of the orders list. */
  function sync() {
    if (!op.id) return;
    var row = inList();
    if (!row) return;
    var sig = JSON.stringify(row);
    if (sig === op.sig) return;
    op.row = row;
    paint();
    // An action just changed it. The server may go further (a cancel also
    // starts the refund), so read it back shortly.
    clearTimeout(op.timer);
    op.timer = setTimeout(refresh, 2500);
  }

  function head() {
    var h = document.getElementById('opHead');
    if (!h) return;
    h.innerHTML = (op.trail.length ? '<button type="button" class="op-ic" data-op="back" title="Back to ' + esc(op.trail[op.trail.length - 1]) + '">←</button>' : '')
      + '<button type="button" class="op-title" data-op="copy" title="Copy the order number">' + esc(op.id) + '</button>'
      + '<button type="button" class="op-ic" data-op="refresh" title="Check again"' + (op.fetching ? ' disabled' : '') + '>' + (op.fetching ? '…' : '↻') + '</button>'
      + '<button type="button" class="op-ic" data-op="collapse" title="Fold to the edge of the screen">▸</button>'
      + '<button type="button" class="op-ic" data-op="close" title="Close">✕</button>';
    h.querySelectorAll('[data-op]').forEach(function (b) {
      b.onclick = function () {
        var what = b.dataset.op;
        if (what === 'close') closePanel();
        else if (what === 'collapse') collapse(true);
        else if (what === 'refresh') refresh();
        else if (what === 'back') { var t = op.trail.slice(0, -1), to = op.trail[op.trail.length - 1]; openOrderPanel(to); op.trail = t; head(); }
        else if (what === 'copy') navigator.clipboard.writeText(op.id).then(function () { b.textContent = 'Copied ✓'; setTimeout(head, 900); }).catch(function () {});
      };
    });
  }

  // What can be done with this order now, and if not, why not.
  function replacementMeta(o) {
    var hit = (Array.isArray(o.cart_items) ? o.cart_items : []).find(function (i) { return i && i._replacement; });
    return hit ? hit._replacement : (o.source === 'replacement' || /^IC-R-/i.test(keyOf(o)) ? {} : null);
  }
  function cancelBlock(o) {
    var st = low(o.status);
    if (ENDED.indexOf(st) >= 0) return 'Already ' + st.replace(/_/g, ' ');
    if (st === 'delivered') return 'Already delivered: use Refund, Replace book or Create return';
    if (st === 'rto') return 'The parcel is already coming back to you';
    return '';
  }
  function refundBlock(o) {
    if (refundGateway(o)) return '';   // the refund window itself warns about an earlier refund
    var rep = replacementMeta(o), st = low(o.status);
    if (rep) return 'Nothing was paid on a replacement.' + (rep.original_order_id ? ' Refund the original order: ' + rep.original_order_id : '');
    if (st === 'refunded') return 'Already refunded';
    if (!o.razorpay_payment_id) return 'Nothing was paid online on this order';
    return 'Not possible while the order is “' + st.replace(/_/g, ' ') + '”';
  }

  function btn(label, call, opts) {
    opts = opts || {};
    return '<button type="button" class="op-btn' + (opts.cls ? ' ' + opts.cls : '') + '"' + (opts.why ? ' disabled' : ' onclick="' + call + '"') + ' title="' + esc(opts.why || opts.title || '') + '">' + label + '</button>';
  }
  function why(label, text) { return text ? '<div class="op-why"><b>' + label + ':</b> ' + esc(text) + '</div>' : ''; }
  function when(v) { return v ? new Date(v).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'; }

  function paint() {
    head();
    var b = document.getElementById('opBody'), o = op.row;
    if (!b) return;
    var err = op.error ? '<div class="op-err">' + esc(op.error) + (o ? ' Showing what was loaded earlier.' : '') + '</div>' : '';
    op.sig = o ? JSON.stringify(o) : '';
    if (!o) { b.innerHTML = err || '<div class="op-wait">Loading the order…</div>'; return; }

    var owner = adminRole === 'owner';
    var row = esc(o.id), num = esc(keyOf(o)), st = low(o.status);
    var pay = orderPaymentBreakdown(o), kind = orderPayKind(o), rep = replacementMeta(o);
    var items = Array.isArray(o.cart_items) ? o.cart_items : [];
    var phone = String(o.customer_phone || '').replace(/\D/g, '');
    var wa = phone.length === 10 ? '91' + phone : phone;
    var payWord = rep ? (Number(o.amount_paise) ? 'Replacement' : 'Free replacement') : kind === 'free' ? 'Prepaid, nothing to collect' : window.adminPayment?.describe(o).pending ? 'Awaiting payment' : kind === 'partial' ? '10% paid + COD' : kind === 'online_paid' ? 'Paid online' : kind === 'prepaid_pending' ? 'Prepaid, awaiting payment' : 'Cash on delivery';
    var moved = ['delivered', 'shipped', 'out_for_delivery', 'rto', 'undelivered'].indexOf(st) >= 0;
    var may = staffCan;   // the owner's tick boxes for this login
    var noCancel = cancelBlock(o) || (o.razorpay_payment_id && !may('refunds') ? 'Paid online: cancelling sends the money back, and your login cannot issue refunds' : '');
    var noRefund = refundBlock(o);
    var noReplace = st === 'delivered' ? '' : 'Only after the order is delivered';
    var noReturn = moved ? '' : 'Only after the order has shipped';
    var noClone = !items.length ? 'No books are recorded on this order' : ['cancelled', 'refunded'].indexOf(st) >= 0 ? 'Already ' + st : '';
    var copy = (items.find(function (i) { return i && i._clone; }) || {})._clone;
    var unshipped = orderIsUnshipped(o);
    var linked = linkedRecordsHtml(o) + splitBadgeHtml(o), refunded = refundStateHtml(o);

    var ship = '';
    if (unshipped && may('book_couriers')) {
      ship += btn('🚀 Ship via XpressBees', "xbShipOrder('" + num + "', this)", { title: 'Checks the price first, then books once you confirm' })
        + btn('🚀 Ship via NimbusPost', "npShipOrder('" + num + "', this)");
    }
    if (unshipped && owner) {
      ship += btn('📥 To XpressBees panel', "xbPushOrderToPanel('" + num + "', this)", { title: 'No courier number is made' })
        + btn('📥 To NimbusPost panel', "npPushOrderToPanel('" + num + "', this)", { title: 'No courier number is made' });
    }
    if (may('book_couriers') && splitEligible(o)) ship += btn('✂️ Split shipment', "openSplitModal('" + row + "')");
    if (o.tracking_id && ['print_labels', 'book_couriers', 'warehouse'].some(may)) {
      ship += '<button type="button" class="op-btn" onclick="downloadOrderLabel(this)" data-awb="' + esc(o.tracking_id) + '" data-order="' + num + '" data-courier="' + esc(o.courier_name || '') + '">🏷 Download label</button>';
    }
    if (o.tracking_id && may('book_couriers')) {
      ship += btn('🔄 Reassign AWB', "reassignAwb('" + num + "', this)", { why: reassignBlock(o), title: 'Cancels this AWB and books a new one. You pick the courier and see the price first' });
    }
    ship += btn('🧾 Download invoice', "downloadInvoice('" + row + "')", { why: invoiceBlock(o), title: 'Opens the invoice. In the print window choose Save as PDF' });
    var statuses = [['confirmed', 'Confirmed'], ['shipped', 'Shipped (asks for tracking)'], ['out_for_delivery', 'Out for delivery'], ['delivered', 'Delivered']]
      .concat(rep ? [] : [['paid', 'Paid'], ['cod_pending', 'COD pending'], ['partial_cod_pending', 'Partial COD pending']])
      .concat([['cancelled', 'Cancelled'], ['refunded', 'Refunded (label only, sends no money)']])
      .filter(function (s) { return s[0] === 'cancelled' ? may('cancel_orders') : may('edit_orders') && (s[0] !== 'refunded' || may('refunds')); });

    b.innerHTML = err
      + '<div class="op-state"><span class="badge b-' + esc(o.status || 'confirmed') + '">' + esc((o.status || 'pending').replace(/_/g, ' ')) + '</span><span>' + payWord + '</span><strong>₹' + Number(rep ? (Number(o.amount_paise) || 0) / 100 : pay.full || 0).toLocaleString('en-IN') + '</strong></div>'
      + '<div class="op-dim">Ordered ' + esc(when(o.created_at)) + '</div>'
      + (window.adminPayment?.html(o, kind, esc) || '')
      + (o.cancellation_reason && ENDED.indexOf(st) >= 0 ? '<div class="op-dim">Cancelled: ' + esc(o.cancellation_reason) + '</div>' : '')
      + (owner && window.refundLogOrder ? window.refundLogOrder.html(o) : '')
      + (hasOpenCancelRequest(o) ? '<div class="op-err">Customer asked to cancel on ' + esc(when(o.cancellation_requested_at)) + (o.cancellation_request_note ? ': “' + esc(o.cancellation_request_note) + '”' : '') + '</div>' : '')

      + '<section><div class="op-grid">'
      + (!may('cancel_orders') ? '' : btn('✕ Cancel order', "updateStatus('" + row + "','cancelled')", { cls: 'op-red', why: noCancel, title: 'Asks for the reason, then tells the customer' }))
      + (!may('refunds') ? '' : btn('💸 Refund', "openRefundModal('" + num + "'," + (Number(o.amount_paise) || 0) / 100 + ')', { cls: 'op-red', why: noRefund, title: 'Full or part refund: you choose the amount and confirm' }))
      + (may('store_credit') ? btn('🎟️ Store credit', "issueStoreCreditUi('" + num + "')", { title: 'Give this customer a store-credit code: you choose the amount and confirm' }) : '')
      + (may('payment_links') ? btn('💳 Payment link', "paymentLinkForOrder('" + num + "')", { title: 'A link for any amount you type, with this customer filled in' }) : '')
      + (may('replacements') ? btn('📦 Replace book', "openReplacementModal('" + row + "')", { why: noReplace }) : '')
      + (may('returns') ? btn('↩ Create return', "createReturnOrder('" + num + "', this)", { why: noReturn }) : '')
      + (!may('clone_orders') ? '' : btn('⧉ Clone order', "openCloneModal('" + row + "')", { why: noClone, title: 'Send it again as a new order. The book, address and phone can be changed' }))
      + (may('edit_orders') ? btn('✏️ Edit details', "openEditOrderModal('" + row + "')", { title: 'Name, phone, email, address or books' }) : '')
      + btn('✉ Resend confirmation', "resendConfirmation('" + num + "', this)")
      + '</div>' + why('Cancel', may('cancel_orders') ? noCancel : '') + why('Refund', may('refunds') ? noRefund : '') + '</section>'

      + (linked || copy || (rep && rep.original_order_id) ? '<section><h4>Linked orders</h4>'
        + (copy ? '<div>Copy of ' + esc(copy.from || copy.of || '') + (copy.by && copy.by !== 'admin' ? ' · made by ' + esc(copy.by) : '') + (copy.note ? ' · ' + esc(copy.note) : '') + '</div>'
          + (copy.changed || []).map(function (c) { return '<div class="op-dim">' + esc(c.to) + ' instead of ' + esc(c.from) + '</div>'; }).join('') : '')
        + (rep && rep.original_order_id ? '<div>Replacement for ' + esc(rep.original_order_id) + (replacementReasonText(rep) ? ' · ' + esc(replacementReasonText(rep)) : '') + '</div>' : '') + (linked ? '<div class="op-big">' + linked + '</div>' : '') + '</section>' : '')

      + '<section><h4>Customer</h4><div class="cust-name">' + esc(o.customer_name || '—') + '</div>'
      + '<div>' + esc(o.customer_phone || '') + (wa ? ' · <a href="https://wa.me/' + wa + '" target="_blank" rel="noopener">WhatsApp</a>' : '') + '</div>'
      + '<div>' + esc(o.customer_email || '') + '</div>'
      + '<div class="op-addr">' + esc(o.customer_address || '—') + '</div>'
      + '<div data-wa="' + row + '">' + waStatusHtml(o.id) + '</div></section>'

      + '<section><h4>Books</h4><div class="items-cell">' + itemsWithRefunds(o).map(itemLineHtml).join('') + '</div>'
      + orderMoneyBreakdownHtml(o, pay)
      + (refunded ? '<div class="op-big">' + refunded + '</div>' : '') + '</section>'

      + '<section><h4>Delivery</h4>'
      + (o.tracking_id ? '<div>' + esc(o.courier_name || 'Courier') + ' · ' + (/^https?:/i.test(o.tracking_url || '') ? '<a href="' + esc(o.tracking_url) + '" target="_blank" rel="noopener">' + esc(o.tracking_id) + '</a>' : esc(o.tracking_id)) + '</div>' : '<div>Not shipped yet</div>')
      + (o.last_courier_status ? '<div class="op-dim">Last scan: ' + esc(o.last_courier_status) + (o.last_courier_status_at ? ' · ' + esc(when(o.last_courier_status_at)) : '') + '</div>' : '')
      + (ship ? '<div class="op-grid">' + ship + '</div>' : '') + '</section>'

      + '<details id="opMore"' + (op.more ? ' open' : '') + '><summary>More actions</summary>'
      + (!statuses.length ? '' : '<label class="op-dim" for="opStatus">Change status by hand</label><select id="opStatus" class="status-sel" onchange="updateStatus(\'' + row + '\', this.value)"><option value="">Choose…</option>'
      + statuses.map(function (s) { return '<option value="' + s[0] + '">' + s[1] + '</option>'; }).join('') + '</select>')
      + '<div class="op-grid">'
      + (!rep && kind !== 'partial' && may('edit_orders') ? btn(kind === 'cod' ? 'Mark as prepaid' : 'Mark as COD', "togglePaymentType('" + row + "','" + (kind === 'cod' ? 'prepaid' : 'cod') + "', this)") : '')
      + btn('🖨 Print item list', "printPicklist('" + row + "')")
      + (owner ? btn('🛒 Amazon', "amazonForOrderId('" + row + "', this)") : '')
      + (may('refund_notice') && ['refunded', 'partially_refunded'].indexOf(st) >= 0 && !o.refund_notified_at ? btn('💬 Send refund notice', "sendRefundNotice('" + num + "', this)") : '')
      + (may('cod_block') ? btn('🚫 Block COD', "codBlockOrder('" + row + "', this)") : '')
      + btn('Show in Orders tab', "searchOrdersTable('" + num + "')")
      + '</div></details>';
    if (owner && window.refundLogOrder) window.refundLogOrder.fill(o);
  }

  // ── 🔄 Reassign AWB: pick the courier (owner, 26 Dec 2026) ───────────────
  // p is the check from admin-reassign-awb. Answers with the picked option, or
  // null when the admin keeps the AWB.
  function pickCourier(p) {
    var rupees = function (n) { return '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN'); };
    var options = p.options || [];
    var line = function (o) {
      var why = o.short ? 'Wallet has ' + rupees(o.wallet) + '. Recharge it first' : o.key === 'xb:1' ? 'Goes by Air if Surface is full' : '';
      return '<label class="cp-row' + (o.short ? ' off' : '') + '"><input type="radio" name="cpCourier" value="' + esc(o.key) + '"' + (o.short ? ' disabled' : o.same ? ' checked' : '') + '/>'
        + '<span class="cp-name">' + esc(o.courier) + (o.same ? ' <em>same as now</em>' : '') + (why ? '<small>' + esc(why) + '</small>' : '') + '</span>'
        + '<strong>' + (o.price == null ? 'no price' : rupees(o.price)) + '</strong></label>';
    };
    var group = function (title, list) {
      if (!list.length) return '';
      var w = list[0].wallet;
      return '<h4>' + title + (w == null ? '' : ' <span>wallet ' + rupees(w) + '</span>') + '</h4>' + list.map(line).join('');
    };
    var more = options.filter(function (o) { return o.more; });
    var usual = function (via) { return options.filter(function (o) { return o.via === via && !o.more; }); };

    var d = document.createElement('dialog');
    d.className = 'cp-box';
    d.setAttribute('aria-labelledby', 'cpTitle');
    d.innerHTML = '<form method="dialog"><h3 id="cpTitle">New AWB for <span class="op-noid">' + esc(p.order_id) + '</span></h3>'
      + '<p>Now: ' + esc(p.was) + ' ' + esc(p.awb) + ' (' + esc(p.live) + ')<br/>'
      + (p.collect ? 'COD to collect: ' + rupees(p.collect) : 'Prepaid, nothing to collect') + ' · PIN ' + esc(p.pincode) + '</p>'
      + '<div class="cp-list">' + group('XpressBees', usual('xpressbees')) + group('NimbusPost', usual('nimbuspost'))
      + (more.length ? '<details><summary>More NimbusPost couriers (' + more.length + ')</summary>' + more.map(line).join('') + '</details>' : '')
      + (p.notes || []).map(function (n) { return '<p class="cp-note">' + esc(n) + '</p>'; }).join('') + '</div>'
      + '<p>The old AWB is cancelled and its charge goes back to the wallet. The customer gets the new tracking number by WhatsApp and email. The old label can not be used any more.</p>'
      + (p.also_cancels ? '<p class="cp-note">Also cancelled (same order booked twice): ' + esc(p.also_cancels.join(', ')) + '</p>' : '')
      + '<div class="cp-go"><button class="op-btn" value="">Keep this AWB</button><button class="op-btn cp-yes" value="go"></button></div></form>';
    document.body.appendChild(d);

    var yes = d.querySelector('.cp-yes');
    var picked = function () {
      var r = d.querySelector('input[name=cpCourier]:checked');
      return (r && options.find(function (o) { return o.key === r.value; })) || null;
    };
    var sync = function () {
      var o = picked();
      yes.disabled = !o;
      yes.textContent = o ? 'Cancel old, book ' + o.courier + (o.price == null ? '' : ' · ' + rupees(o.price)) : 'Pick a courier';
    };
    d.addEventListener('change', sync);
    sync();
    return new Promise(function (resolve) {
      d.addEventListener('close', function () { var o = d.returnValue === 'go' ? picked() : null; d.remove(); resolve(o); });
      d.showModal();
    });
  }

  window.pickCourier = pickCourier;
  window.openOrderPanel = openOrderPanel;
  window.foldOrderPanel = function () { if (op.id) collapse(true); };
  window.orderPanelSync = sync;
  window.isOrderId = isOrderId;
  watch();
})();

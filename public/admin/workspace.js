/* Compact view of the same filtered page as the detailed orders table. */
(() => {
  const byId = id => document.getElementById(id);
  const orders = byId('tab-orders');
  const paths = {
    book:'M12 6C9 4 6 4 2 5v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1v14',
    box:'m3 7 9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5',
    menu:'M3 5h18M3 12h18M3 19h18', next:'m9 6 6 6-6 6', down:'m6 9 6 6 6-6',
    person:'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21c0-9 16-9 16 0',
    ticket:'M3 5h18v4a3 3 0 0 0 0 6v4H3v-4a3 3 0 0 0 0-6z M15 5v2m0 4v2m0 4v2',
    return:'M9 4 3 10l6 6M3 10h12a6 6 0 0 1 0 12h-3',
    chart:'M4 3v17h17M9 15V9m5 6V4m5 11v-4', store:'M4 12v9h16v-9M2 9l2-6h16l2 6a3.34 3.34 0 0 1-6.67 0 3.33 3.33 0 0 1-6.66 0A3.34 3.34 0 0 1 2 9ZM9 21v-6h6v6',
    external:'M6 18 18 6M7 6h11v11', export:'M12 3v12m-5-5 5 5 5-5M3 15v5h18v-5',
    tools:'M3 7h5m4 0h9M3 17h9m4 0h5M8 4h4v6H8zM12 14h4v6h-4z',
    plus:'M12 4v16M4 12h16', calendar:'M4 5h16a1 1 0 0 1 1 1v14H3V6a1 1 0 0 1 1-1M7 3v4m10-4v4M3 10h18',
    filter:'M3 5h18l-7 8v6l-4 2v-8z', search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
    list:'M8 5h13M8 12h13M8 19h13M3 5h.5M3 12h.5M3 19h.5', table:'M3 4h18v16H3zM3 10h18M3 15h18M10 10v10',
    clock:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
    truck:'M3 17H2V5h12v12H8m6-9h4l4 5v4h-1m-5 0h-2M8 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm13 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
    check:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7 12l3 3 7-7',
    cancel:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8.5 8.5l7 7m0-7-7 7'
  };
  const icon = name => '<svg aria-hidden="true" class="app-icon" viewBox="0 0 24 24"><path d="'+paths[name]+'"/></svg>';
  document.querySelectorAll('[data-icon]').forEach(el => el.innerHTML = icon(el.dataset.icon));
  const statusIcons = {'':'box', __unshipped:'clock', shipped:'truck', delivered:'check', cancelled:'cancel'};
  orders.querySelectorAll(':scope > .stats-row button').forEach(btn => {
    btn.insertAdjacentHTML('afterbegin', '<i>'+icon(statusIcons[btn.dataset.status])+'</i>');
  });
  const menus = document.querySelectorAll('.app-menu');
  document.addEventListener('click', event => {
    for (const menu of menus) if (!menu.contains(event.target) || event.target.closest('.menu-content button')) menu.open = false;
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    for (const menu of menus) if (menu.open) { menu.open = false; menu.querySelector('summary').focus(); }
  });
  for (const button of orders.querySelectorAll('.app-btn[aria-controls]')) {
    const target = byId(button.getAttribute('aria-controls'));
    button.onclick = () => {
      target.hidden = !target.hidden;
      button.setAttribute('aria-expanded', String(!target.hidden));
    };
  }

  let mode = 'list';
  try { if (localStorage.iac_order_view === 'table') mode = 'table'; } catch {}
  function updateView() {
    orders.dataset.view = mode;
    byId('orderList').hidden = mode !== 'list';
    byId('ordersTableSection').hidden = mode !== 'table';
    orders.querySelectorAll('button[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === mode)));
  }
  orders.querySelectorAll('button[data-view]').forEach(btn => btn.onclick = () => {
    mode = btn.dataset.view;
    try { localStorage.iac_order_view = mode; } catch {}
    updateView();
    renderTable();
  });
  updateView();
  const sorters = orders.querySelectorAll('[data-sort]');
  sorters.forEach(b => b.onclick = () => sortBy(b.dataset.sort));
  const rows = byId('listRows');
  rows.addEventListener('click', event => {
    const row = event.target.closest('[data-ref]');
    if (!row || event.target.closest('label, input') || String(window.getSelection()).trim()) return;
    openOrderPanel(row.dataset.ref);
    byId('opBody')?.focus({ preventScroll: true });
  });
  rows.addEventListener('change', event => {
    const box = event.target;
    if (box.matches('input[type=checkbox]')) toggleOrderSelection(box.value, box.checked);
  });

  const dateFormat = new Intl.DateTimeFormat('en-IN', {day:'numeric', month:'short', year:'numeric'});
  function rowHtml(o) {
    const key = orderKey(o);
    const ref = esc(o.razorpay_order_id || key);
    const items = itemsWithRefunds(o);
    const refunded = items.reduce((n, i) => n + (i?._back || 0), 0);
    const count = items.reduce((n,i) => n + itemQty(i), 0);
    const titles = items.map(bookLineTitle).filter(Boolean).join(', ');
    const amount = orderPaymentBreakdown(o).full;
    const replacement = o.source === 'replacement' || /^IC-R-/i.test(ref) || items.some(i => i?._replacement);
    const route = window.adminPayment?.describe(o);
    const payment = replacement ? 'Replacement' : route?.pending ? 'Awaiting payment'
      : ({cod:'COD', online_paid:route?.gateway || 'Online', partial:route?.gateway ? route.gateway + ' + COD' : 'Partial COD', prepaid_pending:'Awaiting payment', free:'Prepaid'})[orderPayKind(o)];
    const status = hasOpenCancelRequest(o) ? 'cancel_requested' : isDeliveryFailed(o) ? 'delivery_failed' :
      isInTransit(o) ? 'in_transit' : splitInfo(o).wait && orderIsUnshipped(o) ? 'waiting_for_books' : o.status || 'pending';
    const text = status.replace(/_/g,' ').replace(/^./, c => c.toUpperCase()).replace(/\bcod\b/i, 'COD');
    const chosen = selectedOrderIds.has(key);
    const when = Date.parse(o.created_at);
    return `<div class="order-line" data-ref="${ref}">
      <label><input type="checkbox" aria-label="Select ${ref}" value="${esc(key)}" ${chosen ? 'checked' : ''}></label>
      <button type="button" title="Open ${ref}">${ref}<small>${Number.isFinite(when) ? dateFormat.format(when) : '—'}</small></button>
      <div><strong>${esc(o.customer_name || 'No name')}</strong><small>${esc(o.customer_phone || '')}</small></div>
      <div class="order-books" title="${esc(titles)}">${itemThumbHtml(items[0])}<div><span class="book-name">${esc(titles || '—')}</span><small>${count} ${count === 1 ? 'book' : 'books'}${refunded ? ' · '+refunded+' refunded' : ''}</small></div></div>
      <div><strong>${amount ? '₹'+amount.toLocaleString('en-IN') : '—'}</strong><small>${payment}</small></div>
      <div><span class="state-tag" data-state="${esc(status)}">${esc(text)}</span></div>
      ${icon('next')}
    </div>`;
  }
  const applied = byId('appliedFilters');
  function removable(label, clear) {
    const b = document.createElement('button');
    b.textContent = label+' ×';
    b.setAttribute('aria-label','Clear '+label);
    b.onclick = clear;
    applied.append(b);
  }
  ['dateFrom','dateTo'].forEach(id => byId(id).addEventListener('input', () => {
    orders.querySelectorAll('.day-btn').forEach(b => b.classList.remove('active'));
  }));
  function syncFilters() {
    const from = byId('dateFrom').value, to = byId('dateTo').value;
    const hasDate = from || to;
    byId('dateLabel').textContent = hasDate ? orders.querySelector('.day-btn.active')?.textContent || 'Custom dates' : 'All time';
    applied.replaceChildren();
    orders.querySelectorAll('button[data-status]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.status === currentFilter)));
    if (currentFilter) {
      const filter = orders.querySelector('.filter-btn[data-status].active');
      removable(filter?.textContent.trim() || currentFilter, () => setFilter(null,''));
    }
    if (currentRegion) removable(currentRegion === 'intl' ? 'International' : 'Domestic', () => setRegion(null,''));
    const ship = byId('shipByFilter');
    if (ship.value) removable(ship.selectedOptions[0].textContent + (ship.value === 'date' ? ' '+byId('shipByOn').value : ''), () => { ship.value = ''; onShipByFilter(); });
    byId('filterCount').textContent = applied.childElementCount || '';
    if (hasDate) removable((from || 'Start')+' → '+(to || 'Today'), () => setDayRange(null,-1));
  }
  function render(page) {
    syncFilters();
    const selected = byId('listSelection');
    selected.hidden = !selectedOrderIds.size;
    selected.querySelector('span').textContent = selectedOrderIds.size+' selected';
    if (mode !== 'list') {
      if (rows.childElementCount) rows.replaceChildren();
      return false;
    }
    const num = page.filter(o => selectedOrderIds.has(orderKey(o))).length;
    const master = byId('orderList').querySelector('input');
    master.checked = !!page.length && page.length === num;
    master.indeterminate = num > 0 && num < page.length;
    sorters.forEach(b => b.dataset.direction = sortField === b.dataset.sort ? (sortAsc ? '↑' : '↓') : '↕');
    const focusedBox = rows.contains(document.activeElement) && document.activeElement.matches('input') ? document.activeElement.value : null;
    rows.innerHTML = page.map(rowHtml).join('');
    if (focusedBox) rows.querySelector('input[value="' + CSS.escape(focusedBox) + '"]')?.focus({preventScroll:true});
    return true;
  }
  window.orderWorkspaceUI = { render };
})();

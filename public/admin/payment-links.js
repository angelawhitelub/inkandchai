/* Payment Links (owner, 2 Jan 2027): a link for any amount to any customer, paid
   through Cashfree, for the owner and the employee. Rules and data:
   /.netlify/functions/admin-payment-links and utils/payment-links. Used by the
   Payment Links tab and by the button in the order side panel. */
(function () {
  'use strict';
  const API = '/.netlify/functions/admin-payment-links';
  const PAGE = 100;
  const st = { links: [], loaded: false, run: 0, look: null, looks: 0, shown: PAGE, made: null };
  const $ = (id) => document.getElementById(id);
  const rs = (paise) => '₹' + (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });
  const when = (t) => new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const day = (t, month) => new Date(t).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: month || 'long', ...(month ? {} : { year: 'numeric' }) });
  const who = (by) => (by === 'owner' ? 'Owner' : by);

  async function ask(body) {
    const res = await adminFetch(API, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'HTTP ' + res.status);
    return d;
  }

  // ── What the customer is sent ─────────────────────────────────────────────
  function message(l) {
    const first = l.name.split(' ')[0];
    return `Hi${first ? ' ' + first : ''}, here is your payment link from Ink and Chai:\n${l.url}\n\nAmount: ${rs(l.amount)}`
      + (l.purpose === 'Payment to Ink and Chai' ? '' : `\nFor: ${l.purpose}`) + `\nPlease pay by ${day(l.until)}.`;
  }
  const waLink = (l) => `https://wa.me/${l.phone[0] === '+' ? l.phone.slice(1) : '91' + l.phone}?text=${encodeURIComponent(message(l))}`;
  const sendButtons = (l, big) => `<a class="${big ? 'btn-gold' : 'btn-outline'}" href="${esc(waLink(l))}" target="_blank" rel="noopener">${big ? 'Send on WhatsApp' : 'WhatsApp'}</a>`
    + (big ? `<button type="button" class="btn-outline" data-lk="message" data-id="${l.id}">Copy message</button>` : '')
    + `<button type="button" class="btn-outline" data-lk="link" data-id="${l.id}">Copy link</button>`;

  // ── Making one ────────────────────────────────────────────────────────────
  const FIELDS = { amount: 'lkAmount', phone: 'lkPhone', name: 'lkName', purpose: 'lkPurpose', order: 'lkOrder' };
  const say = (text, good) => { const e = $('lkSay'); e.textContent = text || ''; e.className = good ? 'ab-dim' : 'rl-bad'; };

  /** Writes the order's customer into the form. What was typed by hand stays. */
  function useOrder(o) {
    $('lkOrder').value = o.razorpay_order_id || o.id;
    if (!$('lkName').value.trim()) $('lkName').value = o.customer_name || '';
    if (!$('lkPhone').value.trim()) $('lkPhone').value = o.customer_phone || '';
    $('lkFound').textContent = [o.customer_name, 'ordered ' + day(Date.parse(o.created_at), 'short'), rs(Number(o.amount_paise) || 0)].filter(Boolean).join(' · ');
  }
  /** An order number, or only its last letters, was typed. false: there is no such order. */
  async function findOrder() {
    const note = $('lkFound'); const q = $('lkOrder').value.trim().toUpperCase(); const run = ++st.looks;
    note.textContent = q && q.length < 5 ? 'Type the order number or its last 5 letters.' : '';
    if (q.length < 5) return;
    note.textContent = 'Looking for the order…';
    try {
      const full = window.isOrderId && isOrderId(q);
      const res = await adminFetch('/.netlify/functions/get-orders?' + (full ? 'order=' : 'limit=20&q=') + encodeURIComponent(q));
      const d = await res.json().catch(() => ({}));
      if (run !== st.looks) return;
      if (!res.ok) throw new Error(d.error || 'HTTP ' + res.status);
      const hits = (d.orders || []).filter((o) => { const id = String(o.razorpay_order_id || '').toUpperCase(); return full ? id === q : id.endsWith('-' + q); });
      if (hits.length === 1) useOrder(hits[0]);
      else {
        note.textContent = hits.length ? 'More than one order ends like this. Type the full number.' : 'There is no order with this number.';
        return false;
      }
    } catch (e) { if (run === st.looks) note.textContent = 'Could not look for the order: ' + e.message; }
  }

  async function create(ev) {
    ev.preventDefault();
    const go = $('lkGo'); if (go.disabled) return false;
    go.disabled = true; go.textContent = 'Creating…'; say('');
    try {
      if (await st.look === false) throw new Error('Correct the order number or leave it empty.');      // waits while it is being looked up
      const body = { action: 'create', days: $('lkDays').value };
      for (const k of Object.keys(FIELDS)) body[k] = $(FIELDS[k]).value;
      const { link } = await ask(body);
      st.made = link; st.links = [link, ...st.links.filter((l) => l.id !== link.id)];
      clear(); drawMade(); changed(true);
      $('lkMade').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) { say(e.message); }
    finally { go.disabled = false; go.textContent = 'Create link'; }
    return false;
  }
  function clear() {
    Object.values(FIELDS).forEach((id) => { $(id).value = ''; });
    $('lkFound').textContent = ''; say(''); st.looks += 1; st.look = null;
  }
  function drawMade() {
    const l = st.made; const out = $('lkMade');
    out.hidden = !l;
    out.innerHTML = l ? `<h3>Link ready: ${rs(l.amount)}${l.name ? ' for ' + esc(l.name) : ''}</h3>
      <div class="lk-msg op-noid">${esc(message(l))}</div><div class="lk-acts">${sendButtons(l, true)}</div>
      <p class="ab-sub">Nothing has been sent yet. “Send on WhatsApp” opens the chat with this message filled in, and you press send.</p>` : '';
  }

  // ── The list ──────────────────────────────────────────────────────────────
  function status(l) {
    const dim = (t) => `<br><span class="ab-dim">${t}</span>`;
    if (l.state === 'paid') {
      return `<span class="rl-ok">Paid</span> ${when(l.ended)}`
        + (l.payment ? dim('Cashfree payment ' + esc(l.payment)) : '') + (l.utr ? dim('Bank ref ' + esc(l.utr)) : '')
        + (l.refunded ? `<br><span class="rl-wait">${rs(l.refunded)} refunded</span>` : '')
        + (l.twice ? '<br><span class="rl-bad">Paid twice. Refund one in the Cashfree dashboard.</span>' : '');
    }
    const pressed = l.pressed ? dim('Opened the payment page ' + when(l.pressed)) : '';
    if (l.state === 'open') return '<span class="rl-wait">Not paid yet</span>' + dim('Works until ' + day(l.until, 'short')) + pressed;
    return (l.state === 'cancelled' ? '<span class="ab-dim">Cancelled</span>' + dim(when(l.ended) + ' by ' + esc(who(l.cancelled_by))) : '<span class="ab-dim">Expired, not paid</span>') + pressed;
  }
  const row = (l) => `<tr><td>${when(l.at)}<br><span class="ab-dim">${esc(who(l.by))}</span></td>
    <td class="ab-l rl-wrap">${esc(l.name || 'No name')}<br><span class="ab-dim">${esc(l.phone)}</span></td><td><strong>${rs(l.amount)}</strong></td>
    <td class="ab-l rl-wrap">${esc(l.purpose)}</td><td class="ab-l rl-paid">${status(l)}</td>
    <td class="ab-l"><div class="lk-acts">${l.state === 'open' ? sendButtons(l) + `<button type="button" class="btn-outline" data-lk="cancel" data-id="${l.id}">Cancel</button>`
      : l.state === 'paid' ? '' : `<button type="button" class="btn-outline" data-lk="remove" data-id="${l.id}">Remove</button>`}</div></td></tr>`;

  function draw(reset) {
    const out = $('lkOut'); if (!out || !st.loaded) return;
    if (reset) st.shown = PAGE;
    const kind = $('lkKind').value; const q = $('lkSearch').value.trim().toLowerCase(); const digits = q.replace(/[^\d.]/g, '');
    const list = st.links.filter((l) => (!kind || (kind === 'closed' ? l.state === 'cancelled' || l.state === 'expired' : l.state === kind))
      && (!q || [l.name, l.phone, l.order, l.purpose, l.by, l.payment, l.utr, l.id].join(' ').toLowerCase().includes(q) || (digits && digits === String(l.amount / 100)) || (digits.length > 4 && l.phone.includes(digits.slice(-10)))));
    const sum = (state) => list.reduce((s, l) => s + (l.state === state ? l.amount - l.refunded : 0), 0);
    const html = st.links.length ? `<div class="ab-box"><h3>${list.length}${list.length === 1 ? ' link' : ' links'} · ${rs(sum('paid'))} received · ${rs(sum('open'))} not paid yet</h3>
      <div class="ab-scroll"><table><thead><tr><th>Made</th><th class="ab-l">Customer</th><th>Amount</th><th class="ab-l">For</th><th class="ab-l">Status</th><th class="ab-l"></th></tr></thead>
      <tbody>${list.slice(0, st.shown).map(row).join('') || '<tr><td colspan="6" class="ab-l ab-dim">No link matches.</td></tr>'}</tbody></table></div>
      ${list.length > st.shown ? '<button type="button" class="btn-outline" data-lk="more">Show more</button>' : ''}</div>`
      : '<div class="ab-box ab-dim">No payment links yet. The ones you create are listed here.</div>';
    if (html !== st.html) { st.html = html; out.innerHTML = html; }
  }

  async function load(quiet) {
    const out = $('lkOut'); const run = ++st.run;
    if (!st.loaded) out.innerHTML = '<div class="ab-dim">Loading…</div>'; else if (!quiet) out.style.opacity = 0.5;
    try {
      const d = await ask();
      if (run !== st.run) return;
      st.links = d.links || []; st.loaded = true;
      if (st.made && !st.links.some((l) => l.id === st.made.id && l.state === 'open')) { st.made = null; drawMade(); }      // paid meanwhile
      draw();
    } catch (e) {
      if (run !== st.run || (quiet && st.loaded)) return;
      st.html = ''; out.innerHTML = `<div class="ab-box rl-bad">Could not load the links: ${esc(e.message)}</div>`;
    } finally { out.style.opacity = ''; }
  }
  /** Something was changed here: a list asked for before that is out of date. */
  function changed(reset) { st.run += 1; if (st.loaded) draw(reset); else load(true); }

  async function act(b) {
    const what = b.dataset.lk; const l = st.links.find((x) => x.id === b.dataset.id);
    if (what === 'more') { st.shown += PAGE; draw(); return; }
    if (!l) return;
    if (what === 'link' || what === 'message') {
      const text = what === 'link' ? l.url : message(l); const label = b.textContent;
      try { await navigator.clipboard.writeText(text); b.textContent = 'Copied ✓'; setTimeout(() => { b.textContent = label; }, 1500); }
      catch { prompt('Copy this:', text); }
      return;
    }
    const name = rs(l.amount) + (l.name ? ' link for ' + l.name : ' link');
    if (!confirm(what === 'cancel' ? `Cancel the ${name}? The customer can then no longer pay with it.` : `Remove the ${name} from this list? It was not paid.`)) return;
    b.disabled = true;
    try {
      const d = await ask({ action: what, id: l.id });
      // By number: the list may have been loaded again while we waited.
      st.links = what === 'remove' ? st.links.filter((x) => x.id !== l.id) : st.links.map((x) => (x.id === l.id ? d.link : x));
      if (st.made && st.made.id === l.id) { st.made = null; drawMade(); }
      changed();
      if (d.link && d.link.state === 'paid') alert('This link has just been paid, so it was not cancelled.');
    } catch (e) { b.disabled = false; alert(e.message); load(true); }
  }

  /** From the order side panel: the form, with this order's customer filled in. */
  function forOrder(id) {
    const o = allOrders.find((x) => String(x.razorpay_order_id || '').toUpperCase() === String(id).toUpperCase());
    switchTab('paylinks');
    clear();
    $('lkOrder').value = id;
    if (o) useOrder(o); else st.look = findOrder();
    foldOrderPanel();                                  // it would cover the form
    $('lkAmount').focus();
  }

  const tab = $('tab-paylinks');
  $('lkForm').addEventListener('submit', create);
  $('lkOrder').addEventListener('change', () => { st.look = findOrder(); });
  tab.addEventListener('click', (e) => { const b = e.target.closest('button[data-lk]'); if (b) act(b); });
  // A link may be paid while this page is open.
  setInterval(() => { if (!document.hidden && tab.classList.contains('active') && st.links.some((l) => l.state === 'open')) load(true); }, 60000);

  window.loadPaymentLinks = load;
  window.drawPaymentLinks = draw;
  window.paymentLinkForOrder = forOrder;
})();

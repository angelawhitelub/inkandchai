/* Refund and cancel history (owner, 28 Dec 2026): when each refund was sent,
   how, who sent it, and for a customer's own cancel, by which route and why.
   Data: /.netlify/functions/admin-refund-log (owner only). Used by the
   Refund History tab and by the order side panel. */
(function () {
  'use strict';
  var URL_ = '/.netlify/functions/admin-refund-log';
  var STATE = { done: ['Refunded', 'ok'], sent: ['Sent, with the bank', 'wait'], waiting: ['Not sent yet', 'wait'], failed: ['Failed', 'bad'], marked: ['Marked as refunded', 'ok'] };
  var st = { rows: [], people: [], reasons: [], since: 0, days: 7, run: 0 };
  function rs(n) { return n ? '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }) : ''; }
  function when(t) { return t ? new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—'; }
  function whoLine(r) { return '<strong>' + esc(r.who) + '</strong>' + (r.via ? '<br><span class="ab-dim">' + esc(r.via) + '</span>' : ''); }
  function whyLine(r) {
    return (r.how ? esc(r.how) : r.old ? '<span class="ab-dim">Not recorded</span>' : '') + (r.reason ? '<br><span class="ab-dim">Reason: ' + esc(r.reason) + '</span>' : '');
  }
  function paidLine(r, amount) {
    if (r.kind === 'cancel') return '<span class="ab-dim">Order cancelled</span>';
    var s = STATE[r.state] || STATE.sent;
    return (r.withCancel ? '<span class="ab-dim">Order cancelled</span><br>' : '') + '<span class="rl-' + s[1] + '">' + s[0] + '</span>' + (amount && r.amount ? ' <strong>' + rs(r.amount) + '</strong>' : '') + (r.gateway ? ' · ' + esc(r.gateway) : '')
      + (r.utr ? '<br><span class="ab-dim">Bank ref ' + esc(r.utr) + '</span>' : r.refund_id ? '<br><span class="ab-dim">' + esc(r.refund_id) + '</span>' : '')
      + (r.error ? '<br><span class="rl-bad">' + esc(r.error) + '</span>' : '');
  }

  // A cancel and its refund a moment later are one line, not two.
  function pair(rows) {
    var gone = [];
    var out = rows.map(function (r) {
      if (r.kind !== 'refund' || r.old) return r;
      var c = rows.find(function (x) { return x.kind === 'cancel' && x.order === r.order && x.by === r.by && Math.abs(x.at - r.at) < 15 * 60000 && gone.indexOf(x) < 0; });
      if (!c) return r;
      gone.push(c);
      return Object.assign({}, r, { withCancel: true, how: r.how || c.how, reason: r.reason || c.reason });
    });
    return out.filter(function (r) { return gone.indexOf(r) < 0; });
  }

  // ── The tab ────────────────────────────────────────────────────────────────
  async function load() {
    var out = document.getElementById('rlOut'), run = ++st.run;
    if (!out) return;
    st.days = document.getElementById('rlDays').value;
    out.style.opacity = '.55';
    if (!out.innerHTML) out.innerHTML = '<div class="ab-dim">Loading…</div>';
    try {
      var res = await adminFetch(URL_ + '?days=' + st.days), d = await res.json().catch(function () { return {}; });
      if (run !== st.run) return;
      if (!res.ok) throw new Error(d.error || 'HTTP ' + res.status);
      st.rows = d.rows || []; st.people = d.people || []; st.reasons = d.reasons || []; st.since = d.since; st.total = d.total;
      var who = document.getElementById('rlWho'), was = who.value;
      who.innerHTML = '<option value="">Everyone</option>' + st.people.map(function (p) { return '<option value="' + esc(p.by) + '">' + esc(p.who) + '</option>'; }).join('');
      who.value = st.people.some(function (p) { return p.by === was; }) ? was : '';
      draw();
    } catch (e) { if (run === st.run) out.innerHTML = '<div class="ab-box">Could not load: ' + esc(e.message) + '</div>'; }
    finally { if (run === st.run) out.style.opacity = ''; }
  }
  function draw() {
    var out = document.getElementById('rlOut'); if (!out) return;
    var kind = document.getElementById('rlKind').value, who = document.getElementById('rlWho').value;
    var q = document.getElementById('rlSearch').value.trim().toLowerCase();
    var list = (kind ? st.rows : pair(st.rows)).filter(function (r) {
      return (!kind || r.kind === kind) && (!who || r.by === who)
        && (!q || [r.order, r.name, r.who, r.how, r.reason, r.utr, r.refund_id].join(' ').toLowerCase().indexOf(q) >= 0);
    });
    var html = '<div class="ab-grid" style="margin:0 0 .8rem">'
      + '<div class="ab-box"><h3>Who sent refunds and cancelled orders</h3><div class="ab-scroll"><table><thead><tr><th>Who</th><th>Refunds</th><th>Amount</th><th>Failed</th><th>Cancelled orders</th></tr></thead><tbody>'
      + (st.people.map(function (p) { return '<tr><td style="white-space:normal">' + esc(p.who) + '</td><td>' + p.refunds + '</td><td>' + (rs(Math.round(p.amount)) || '₹0') + '</td><td>' + (p.failed || '–') + '</td><td>' + (p.cancels || '–') + '</td></tr>'; }).join('') || '<tr><td colspan="5" class="ab-dim">Nothing in this period.</td></tr>')
      + '</tbody></table></div></div>'
      + '<div class="ab-box"><h3>Why customers cancelled</h3>'
      + (st.reasons.map(function (r) { return '<div class="ab-row"><span>' + esc(r.label) + '</span><b>' + r.count + '</b><i class="ab-bar" style="width:' + Math.round(r.count / st.reasons[0].count * 100) + '%"></i></div>'; }).join('')
        || '<p class="ab-sub" style="margin:0">Customers now pick a reason from a fixed list. The counts appear here from the first cancel after 28 Dec 2026.</p>') + '</div></div>';
    html += '<div class="ab-box"><h3>' + list.length + (list.length === 1 ? ' entry' : ' entries') + (st.total > st.rows.length ? ' · newest ' + st.rows.length + ' of ' + st.total : '') + '</h3><div class="ab-scroll"><table class="rl-table"><thead><tr><th>When</th><th class="ab-l">Order</th><th>Amount</th><th class="ab-l">What happened</th><th class="ab-l">Who</th><th class="ab-l">How and why</th></tr></thead><tbody>'
      + list.slice(0, 500).map(function (r) {
        return '<tr><td>' + when(r.at) + '</td><td class="ab-l">' + esc(r.order || '—') + (r.name ? '<br><span class="ab-dim">' + esc(r.name) + '</span>' : '') + '</td><td>' + (r.kind === 'refund' ? rs(r.amount) || '<span class="ab-dim">not kept</span>' : '') + '</td><td class="ab-l rl-paid">' + paidLine(r) + '</td><td class="ab-l rl-wrap">' + whoLine(r) + '</td><td class="ab-l rl-why">' + whyLine(r) + '</td></tr>';
      }).join('') + '</tbody></table></div>' + (list.length > 500 ? '<p class="ab-sub">Showing the newest 500. Search or choose a shorter period to see others.</p>' : '') + '</div>';
    out.innerHTML = html;
  }

  // ── One order, in the side panel ───────────────────────────────────────────
  var seen = {};   // order number → { sig, html }
  function orderHtml(o) {
    var had = seen[o.id];
    return '<section data-rl="' + esc(o.id) + '"' + (had && had.html ? '' : ' hidden') + '><h4>Refund and cancel history</h4><div>' + ((had && had.html) || '') + '</div></section>';
  }
  async function orderFill(o) {
    var sig = [o.status, o.refund_state, o.refund_id, o.refund_utr, o.cancelled_at].join('|'), had = seen[o.id];
    if (had && had.sig === sig) return;
    if (!/cancel|refund/.test(String(o.status || '')) && !o.refund_id && !o.refund_state && !o.cancelled_at && !(had && had.html)) return;
    seen[o.id] = { sig: sig, html: (had && had.html) || '' };
    try {
      var res = await adminFetch(URL_ + '?order=' + encodeURIComponent(o.id)), d = await res.json();
      if (!res.ok) throw new Error(d.error || 'HTTP ' + res.status);
      seen[o.id].html = pair(d.rows || []).map(function (r) {
        return '<div class="rl-one"><div class="op-dim">' + when(r.at) + '</div><div>' + paidLine(r, true) + '</div><div>' + whoLine(r) + '</div><div>' + whyLine(r) + '</div></div>';
      }).join('');
    } catch (e) { delete seen[o.id]; console.warn('Refund history:', e.message); return; }
    document.querySelectorAll('[data-rl="' + o.id + '"]').forEach(function (s) { s.hidden = !seen[o.id].html; s.lastElementChild.innerHTML = seen[o.id].html; });
  }

  window.loadRefundLog = load;
  window.drawRefundLog = draw;
  window.refundLogOrder = { html: orderHtml, fill: orderFill };
})();

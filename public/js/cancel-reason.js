/*
 * The "why are you cancelling?" window: every customer cancel button opens it
 * (My Orders in auth.js, and /order-help/). The customer must pick a reason
 * from the fixed list; "not listed" also needs a comment.
 *
 * The list is a copy of netlify/functions/utils/customer-cancel-reasons.js,
 * which checks it again on the server. customer-cancel-reasons.test.js fails
 * when the two differ.
 *
 * iacAskCancelReason({ title, terms, action }) resolves to
 * { cancel_reason, cancel_comment }, or null when the customer keeps the order.
 */
(function () {
  'use strict';
  if (window.iacAskCancelReason) return;
  var REASONS = [
    ['mistake', 'I ordered by mistake'],
    ['too_slow', 'I was hoping for a shorter delivery time'],
    ['price', 'Price of the book has now decreased, or it is cheaper elsewhere'],
    ['change_address', 'I want to change the delivery address'],
    ['change_date', 'I want to change the delivery date'],
    ['change_contact', 'I want to change the contact details'],
    ['change_payment', 'I want to change the payment option'],
    ['change_books', 'I want to change the books or the quantity'],
    ['not_needed', 'I do not need it any more'],
    ['reviews', "I'm worried about the ratings or reviews"],
    ['other', 'My reason is not listed here']
  ];
  var CSS = '#iacCancelWhy{position:fixed;inset:0;z-index:10050;display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;background:rgba(18,16,13,.6);font-family:var(--t-sans,"Jost",system-ui,sans-serif)}'
    + '#iacCancelWhy .cw{width:min(460px,100%);margin:auto;padding:24px;border-radius:14px;background:var(--t-surface,#fffdf8);color:var(--t-ink,#1a1512);border:1px solid var(--t-line-2,#d8ccb8);box-sizing:border-box;text-align:left}'
    + '#iacCancelWhy h3{margin:0 0 8px;font-size:22px;line-height:1.25;font-weight:600;color:inherit}'
    + '#iacCancelWhy p{margin:0 0 18px;font-size:15px;line-height:1.55;color:var(--t-muted,#6f6255);white-space:pre-line}'
    + '#iacCancelWhy label{display:block;margin:0 0 6px;font-size:14px;font-weight:600;color:inherit;letter-spacing:0;text-transform:none}'
    + '#iacCancelWhy label i{font-style:normal;color:var(--t-err,#a83232)}'
    + '#iacCancelWhy label span{font-weight:400;color:var(--t-muted,#6f6255)}'
    + '#iacCancelWhy select,#iacCancelWhy textarea{display:block;width:100%;box-sizing:border-box;margin:0 0 16px;padding:12px;font:400 16px/1.4 inherit;font-family:inherit;color:var(--t-ink,#1a1512);background:var(--t-surface,#fffdf8);border:1px solid var(--t-line-2,#cbbda6);border-radius:8px;text-transform:none;letter-spacing:0}'
    + '#iacCancelWhy textarea{min-height:84px;resize:vertical}'
    + '#iacCancelWhy select:focus,#iacCancelWhy textarea:focus,#iacCancelWhy button:focus-visible{outline:2px solid var(--t-brand,#8a6a3b);outline-offset:2px}'
    + '#iacCancelWhy .cw-err{display:none;margin:-6px 0 14px;font-size:14px;color:var(--t-err,#a83232)}'
    + '#iacCancelWhy .cw-row{display:flex;gap:10px;flex-wrap:wrap}'
    + '#iacCancelWhy button{flex:1 1 150px;min-height:46px;margin:0;padding:10px 16px;font:600 15px/1.2 inherit;font-family:inherit;border-radius:999px;cursor:pointer;letter-spacing:0;text-transform:none;width:auto}'
    + '#iacCancelWhy .cw-keep{background:transparent;color:var(--t-ink,#1a1512);border:1px solid var(--t-line-2,#cbbda6)}'
    + '#iacCancelWhy .cw-go{background:#a83232;color:#fff;border:1px solid #a83232}';

  window.iacAskCancelReason = function (opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var old = document.getElementById('iacCancelWhy'); if (old) old.remove();
      var before = document.activeElement;
      var box = document.createElement('div');
      box.id = 'iacCancelWhy';
      box.innerHTML = '<style>' + CSS + '</style>'
        + '<div class="cw" role="dialog" aria-modal="true" aria-labelledby="cwTitle">'
        + '<h3 id="cwTitle"></h3><p class="cw-terms"></p>'
        + '<label for="cwReason">Reason for cancellation <i aria-hidden="true">*</i></label>'
        + '<select id="cwReason" required><option value="">Select a reason</option>'
        + REASONS.map(function (r) { return '<option value="' + r[0] + '">' + r[1] + '</option>'; }).join('') + '</select>'
        + '<label for="cwComment">Comments <span id="cwOpt">(optional)</span></label>'
        + '<textarea id="cwComment" maxlength="250"></textarea>'
        + '<div class="cw-err" role="alert"></div>'
        + '<div class="cw-row"><button type="button" class="cw-keep">Keep my order</button><button type="button" class="cw-go"></button></div></div>';
      box.querySelector('h3').textContent = opts.title || 'Cancel this order?';
      box.querySelector('.cw-terms').textContent = opts.terms || 'This cannot be undone.';
      box.querySelector('.cw-go').textContent = opts.action || 'Cancel order';
      document.body.appendChild(box);
      var sel = box.querySelector('select'), txt = box.querySelector('textarea'), err = box.querySelector('.cw-err');
      function done(v) { document.removeEventListener('keydown', key, true); box.remove(); if (before && before.focus) before.focus(); resolve(v); }
      function key(e) { if (e.key === 'Escape') { e.stopPropagation(); done(null); } }
      function fail(text, el) { err.textContent = text; err.style.display = 'block'; el.focus(); }
      document.addEventListener('keydown', key, true);
      box.addEventListener('click', function (e) { if (e.target === box) done(null); });
      sel.addEventListener('change', function () {
        err.style.display = 'none';
        box.querySelector('#cwOpt').innerHTML = sel.value === 'other' ? '<i aria-hidden="true">*</i>' : '(optional)';
        txt.required = sel.value === 'other';
      });
      box.querySelector('.cw-keep').onclick = function () { done(null); };
      box.querySelector('.cw-go').onclick = function () {
        if (!sel.value) return fail('Please select a reason.', sel);
        var note = txt.value.replace(/\s+/g, ' ').trim();
        if (sel.value === 'other' && note.length < 3) return fail('Please write your reason in the comments box.', txt);
        done({ cancel_reason: sel.value, cancel_comment: note });
      };
      sel.focus();
    });
  };
})();

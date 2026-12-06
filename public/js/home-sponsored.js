/**
 * Sponsored strip on the homepage, after the first shelf (owner, 4 Dec 2026: Peer-e-Kamil
 * and Aab-e-Hayat in Roman English).
 *
 * The books, copy and prices come from /.netlify/functions/home-sponsored
 * (set in netlify/functions/utils/home-sponsored.js), priced by the till. When
 * it answers with no books, or fails, nothing is drawn.
 *
 * Cards use the site's one card renderer (window.iacBookCard), so quick-add,
 * the no-COD flag and the sold-out state behave as in every other grid.
 */
(function () {
  'use strict';
  var path = location.pathname;
  if (path !== '/' && path !== '/index.html') return;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  var CSS = [
    '.home-spons{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:1.6rem;align-items:center;padding:1.4rem 4vw;background:var(--bg2,#141210);border-bottom:1px solid var(--border,rgba(201,168,76,.18));}',
    '.home-spons-eyebrow{display:inline-block;font-size:.66rem;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:var(--gold,#c9a84c);border:1px solid var(--border,rgba(201,168,76,.3));border-radius:999px;padding:.2rem .6rem;}',
    '.home-spons-title{font-family:var(--font-display,Georgia,serif);font-size:clamp(1.35rem,2.4vw,2rem);line-height:1.15;margin:.55rem 0 .4rem;color:var(--cream,#f0e8d8);font-weight:600;}',
    '.home-spons-sub{margin:0;max-width:34rem;font-size:.92rem;line-height:1.5;color:var(--cream-dim,#b5a595);}',
    '.home-spons-books{display:grid;grid-template-columns:repeat(3,150px);gap:1.1rem;}',
    '.home-spons-books .book-card{min-width:0;}',
    '.home-spons-books .book-name{font-size:.82rem;line-height:1.3;display:block !important;-webkit-line-clamp:unset !important;line-clamp:unset !important;overflow:visible !important;white-space:normal !important;max-height:none !important;}',
    '@media(max-width:760px){',
    '  .home-spons{grid-template-columns:1fr;gap:.9rem;padding:1rem 16px 1.1rem;}',
    '  .home-spons-sub{font-size:.85rem;}',
    '  .home-spons-books{grid-template-columns:repeat(3,minmax(0,1fr));gap:.65rem;}',
    '  .home-spons-books .book-name{font-size:.74rem;}',
    '  #homeSponsored .book-price{font-size:.92rem !important;white-space:nowrap;}',
    '  #homeSponsored .book-price .iac-orig{font-size:.7rem !important;}',
    '}',
  ].join('\n');

  function fallbackCard(b) {
    return '<a class="book-card" href="' + esc(b.url) + '" style="text-decoration:none;color:inherit;display:block;">'
      + '<div class="book-cover"><img src="' + esc(b.img) + '" alt="' + esc(b.t) + '" loading="lazy"/></div>'
      + '<div class="book-name">' + esc(b.t) + '</div>'
      + '<div class="iac-meta"><span class="book-price">' + esc(b.p)
      + (b.op ? '<span class="iac-orig">' + esc(b.op) + '</span>' : '') + '</span></div></a>';
  }

  function draw(data) {
    var books = data && Array.isArray(data.books) ? data.books : [];
    if (!books.length || document.getElementById('homeSponsored')) return;
    // Owner, 6 Dec 2026: books first. The strip sits after the "Just Added"
    // shelf (before "Reader Bestsellers"); without the shelves, above the banners.
    var best = document.getElementById('home-bestsellers');
    var anchor = (best && best.closest('.home-merch-block')) || document.getElementById('promoCarousel');
    if (!anchor) return;

    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    var card = typeof window.iacBookCard === 'function'
      ? function (b) { return window.iacBookCard(b); }
      : fallbackCard;

    var box = document.createElement('section');
    box.id = 'homeSponsored';
    box.className = 'home-spons';
    box.setAttribute('aria-label', 'Sponsored books');
    box.innerHTML = '<div class="home-spons-copy">'
      + '<span class="home-spons-eyebrow">' + esc(data.eyebrow || 'Sponsored') + '</span>'
      + '<h2 class="home-spons-title">' + esc(data.title) + '</h2>'
      + (data.sub ? '<p class="home-spons-sub">' + esc(data.sub) + '</p>' : '')
      + '</div>'
      + '<div class="home-spons-books">' + books.slice(0, 3).map(card).join('') + '</div>';
    anchor.parentNode.insertBefore(box, anchor);
    // Covers start at opacity 0 and fade in once marked loaded; the page marks
    // the grids it drew at start-up, before this strip existed, so mark ours.
    Array.prototype.forEach.call(box.querySelectorAll('.book-cover img'), function (img) {
      img.setAttribute('data-iac-img', '1');
      if (img.complete && img.naturalWidth > 0) img.classList.add('loaded');
      else img.addEventListener('load', function () { img.classList.add('loaded'); }, { once: true });
    });
    if (window.iacSyncQuickAdds) window.iacSyncQuickAdds(box);
  }

  function start() {
    fetch('/.netlify/functions/home-sponsored')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(draw)
      .catch(function () {});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();

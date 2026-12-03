'use strict';
/**
 * Per-book product page themes (owner, 4 Dec 2026: "for peer e kamil detail
 * page can you design an interactive theme?" -> Spiritual night, all three
 * Umera Ahmed Roman English pages).
 *
 * The Worker (withBookTheme) adds, for a listed slug only:
 *   <html data-book-theme="night" data-book-accent="...">
 *   the theme stylesheet + script (public/css|js/book-theme-night.*)
 * and switches that one page to the dark palette without touching the
 * visitor's saved light/dark choice. Bump VERSION on any CSS/JS change: sw.js
 * caches both.
 */

const VERSION = '20261204';

const THEMES = {
  'peer-e-kamil-in-roman-english-by-umera-ahmad': { theme: 'night', accent: 'peer' },
  'aab-e-hayat-novel-in-roman-urdu-roman-english-by-umera-ahmad': { theme: 'night', accent: 'aab' },
  'peer-e-kamil-aab-e-hayat-by-umera-ahmed-roman-urdu-roman-english-edition-combo-o': { theme: 'night', accent: 'combo' },
};

function themeFor(slug) {
  return THEMES[String(slug || '').trim().toLowerCase()] || null;
}

/** What goes at the end of <head>: undo the light default for this page, then the theme. */
function headHtml(t) {
  if (!t) return '';
  return '<script>(function(d){d.removeAttribute("data-theme");d.classList.remove("iac-light")})(document.documentElement)</script>'
    + `<link rel="stylesheet" href="/css/book-theme-${t.theme}.css?v=${VERSION}">`
    + `<script src="/js/book-theme-${t.theme}.js?v=${VERSION}" defer></script>`;
}

module.exports = { THEMES, VERSION, themeFor, headHtml };

'use strict';

/**
 * Old product addresses that public/_redirects forwards to another page. A new
 * listing must not get one: its page would send every buyer somewhere else.
 * Functions cannot read _redirects on the Worker, so the list is kept here and
 * clone-listing.test.js fails when the two differ.
 */
module.exports = new Set([
  'david-goggins-combo-hindi-can-t-hurt-me-never-finished--bo-hi',
  'cant-hurt-me-never-finished-combo-hindi-goggins',
  'stop-letting-everything-affect-you-hindi-edition',
  '5-hindi-bestsellers-combo-set-of-5-books',
  'cant-hurt-me-hindi-goggins',
  'hard-thing-about-hard-things-hindi-horowitz',
  'never-finished-hindi-goggins',
  'thinking-fast-slow-hindi-kahneman',
  'king-of-gluttony-ana-huang-of-ah',
  'can-t-hurt-me-hindi-me-hi',
  'never-finished-hindi-ed-hi',
  'the-hard-thing-about-hard-things-hindi-ng-hi',
  'thinking-fast-and-slow-hindi-ow-hi',
]);

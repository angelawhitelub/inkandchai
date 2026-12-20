/**
 * The website shows the warehouse address everywhere (owner, 20 Dec 2026;
 * it was 6, Ansari Road). Invoices keep the GST address: invoice-address.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '../../..');
const PAGES = ['generate_site.py', 'netlify/functions/product-page.js', 'netlify/functions/ink-ai.js',
  'public/about/index.html', 'public/contact/index.html', 'public/checkout/index.html'];

for (const f of PAGES) {
  test(`${f} shows the warehouse address`, () => {
    const t = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(t, /2969, First Floor, Kucha Mai Dass, Sitaram Bazar, Delhi (&ndash;|–) 110006/);
    assert.doesNotMatch(t, /Ansari Road/);
  });
}

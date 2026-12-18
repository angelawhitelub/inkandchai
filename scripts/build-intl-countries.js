/**
 * Writes public/js/intl-countries.js: the countries checkout and the admin show.
 * Names, dialling codes and the word for a postal code only -- never a rate or
 * a surcharge (owner, 7 Dec 2026). Source: netlify/functions/utils/intl-rates.js.
 * Run after changing that file; international.test.js fails until you do.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { COUNTRIES } = require('../netlify/functions/utils/international');

function build() {
  const rows = COUNTRIES.map((c) => `  ${c.code}: ${JSON.stringify({ name: c.name, dial: c.dial, ...(c.postal ? { postal: c.postal } : {}) })}`);
  return `// Built by scripts/build-intl-countries.js from netlify/functions/utils/intl-rates.js. Do not edit.\nwindow.IAC_COUNTRIES = {\n${rows.join(',\n')}\n};\n`;
}
module.exports = { build };
if (require.main === module) {
  fs.writeFileSync(path.join(__dirname, '../public/js/intl-countries.js'), build());
  console.log(`intl-countries.js: ${COUNTRIES.length} countries`);
}

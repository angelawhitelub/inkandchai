const test = require('node:test');
const assert = require('node:assert');
const { sourceAllowed, isShopify } = require('../admin-rehost-covers');

test('only Amazon and Open Library covers (or the placeholder) may be copied into R2', () => {
  assert.ok(sourceAllowed('https://m.media-amazon.com/images/I/41JXUQY-eRL._SL500_.jpg'));
  assert.ok(sourceAllowed('https://covers.openlibrary.org/b/isbn/9780143442295-L.jpg?default=false'));
  assert.ok(sourceAllowed('https://ia800505.us.archive.org/view_archive.php?archive=x'));
  assert.ok(sourceAllowed('placeholder'));
  assert.ok(!sourceAllowed('http://m.media-amazon.com/images/I/x.jpg'));
  assert.ok(!sourceAllowed('https://evil.example/m.media-amazon.com.jpg'));
  assert.ok(!sourceAllowed('https://m.media-amazon.com.evil.example/x.jpg'));
  assert.ok(!sourceAllowed('file:///etc/passwd'));
});

test('only Shopify-hosted covers are scanned', () => {
  assert.ok(isShopify('https://cdn.shopify.com/s/files/1/0777/8100/8701/files/x.jpg?v=1'));
  assert.ok(!isShopify('https://pub-e82e9bd0c7bd4d1eb2de92eb40d0dc33.r2.dev/x.webp'));
  assert.ok(!isShopify(null));
});

test('a Goodreads cover is used only for the same book', () => {
  const { titleOverlap } = require('../admin-rehost-covers');
  assert.ok(titleOverlap('The Silent Patient', 'The Silent Patient by Alex Michaelides | Goodreads') >= 0.6);
  assert.ok(titleOverlap('Ikigai: The Japanese Secret to a Long and Happy Life', 'Ikigai: The Japanese Secret to a Long and Happy Life') === 1);
  assert.ok(titleOverlap('The Silent Patient', 'Atomic Habits by James Clear') < 0.6);
  assert.ok(titleOverlap('1-2-3 Peas by Keith Baker', '1-2-3 Peas') >= 0.6);
  assert.ok(titleOverlap('10 Indian Scientists Whose Extraordinary Work You May Not Know', '10 Indian Scientists Whose Extraordinary Work You May N…') >= 0.6);
  assert.ok(titleOverlap('15-Minute Indian by Anjula Devi', '15-Minute Indian: One-Pan Recipes Using Minimal Steps a…') >= 0.6);
  assert.ok(titleOverlap('A Script for Danger by Carolyn Keene', 'A Script for Danger (Nancy Drew Diaries #10)') >= 0.6);
  assert.ok(titleOverlap('31 सर्वश्रेष्ठ कहानियां by Munshi Premchand', '31 सर्वश्रेष्ठ कहानियां') >= 0.6);
  assert.ok(titleOverlap('Atomic Habits by James Clear', 'The Silent Patient (Paperback)') < 0.6);
  assert.ok(sourceAllowed('goodreads:18668444'));
  assert.ok(!sourceAllowed('goodreads:abc'));
});

test('Crossword pictures may be copied; the rest of Shopify may not', () => {
  assert.ok(sourceAllowed('https://cdn.shopify.com/s/files/1/0648/3066/9017/products/x.jpg?v=1'));
  assert.ok(!sourceAllowed('https://cdn.shopify.com/s/files/1/0777/8100/8701/files/x.jpg'));
  assert.ok(!sourceAllowed('http://cdn.shopify.com/s/files/1/0648/3066/9017/products/x.jpg'));
});

test("another shop's \"image coming soon\" card is never imported as a cover", () => {
  const { isSourcePlaceholder } = require('../import-99bookstores-background');
  assert.ok(isSourcePlaceholder('https://cdn.shopify.com/s/files/1/0777/8100/8701/files/ChatGPT_Image_May_25_2026_03_28_31_PM.png?v=1'));
  assert.ok(isSourcePlaceholder('https://cdn.shopify.com/x/image-coming-soon.png'));
  assert.ok(!isSourcePlaceholder('https://cdn.shopify.com/s/files/1/0777/8100/8701/files/71yBZOvXBVL._SL1500.jpg'));
});

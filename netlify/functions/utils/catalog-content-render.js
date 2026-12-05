/**
 * What an admin-written description does to a baked catalogue page.
 *
 * Catalogue books are static files generated from data/ALL_BOOKS.json, so
 * nothing saved in the admin reaches them until the site is regenerated. The
 * Worker closes that gap: for a slug in the catalog_content table (mirrored to
 * KV by utils/catalog-content.js) it rewrites the page as it is served --
 * <title>, the meta and og descriptions, "About this book", an "About the
 * author" block, the Details table (publisher, ISBN, format, pages…), and the
 * matching fields in the Book JSON-LD.
 *
 * This file is the pure part (text in, strings out), so it is unit-tested and
 * the Worker only does the HTMLRewriter plumbing. Formatting uses the same
 * utils/rich-text.js the custom product pages use, which escapes everything
 * before adding its own tags -- admin copy can never inject markup.
 */

'use strict';

const { richText, plainText, escapeHtml } = require('./rich-text');
const { bookDetailRows, schemaBookDetails, SCHEMA_BOOK_FORMATS, SCHEMA_LANGUAGES } = require('./book-details');

// Same rules custom product pages get (product-page.js); the baked template
// has no .rich styles of its own.
const RICH_CSS = '<style id="iac-catalog-content">'
  + '.desc.rich{font-family:Lora,Georgia,serif}.rich p{margin:0 0 .85rem}.rich p:last-child{margin-bottom:0}'
  + '.rich strong{font-weight:700}.rich em{font-style:italic}'
  + '.rich h3{margin:1.15rem 0 .5rem;font-size:.95rem;font-weight:600;letter-spacing:.01em}.rich h3:first-of-type{margin-top:0}'
  + '.rich h2{margin:1.4rem 0 .55rem;font-family:"Cormorant Garamond",Georgia,serif;font-size:1.35rem;font-weight:600;line-height:1.25}.rich h2:first-child,.rich h3:first-child{margin-top:0}'
  + '.rich ul,.rich ol{margin:0 0 .85rem;padding-left:1.25rem}.rich li{margin:.3rem 0}.authorbio p:first-of-type{margin-top:0}'
  + '.rich blockquote{margin:0 0 .9rem;padding:.55rem .9rem;border-left:3px solid #c9a84c;background:rgba(201,168,76,.07);font-style:italic}'
  + '.rich hr{border:0;border-top:1px solid rgba(201,168,76,.25);margin:1.1rem 0}'
  + '</style>';

function clip(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:–—-]+$/, '') + '…';
}

// Attribute values: HTMLRewriter's setAttribute takes the value as-is, so a
// double quote would end the attribute. Swap it rather than escape it -- an
// entity would be escaped a second time if the runtime ever starts escaping.
const attr = (s) => String(s || '').replace(/"/g, '”');

const text = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
const dl = (rows) => rows.map((r) => `<dt>${escapeHtml(r.label)}</dt><dd>${escapeHtml(r.value)}</dd>`).join('');

/**
 * The Details table changes. The baked table is Category, [Author], Publisher,
 * ISBN, Sold by; a custom listing's is Format, [Pages], Language, [Edition,
 * Published], Category, Publisher, ISBN, [Dimensions, Weight, Reading age],
 * Sold by. Same order here: `lead` goes at the top of the <dl>, `tail` after
 * the ISBN row. Format and Language are only shown when set -- the baked page
 * does not claim either, and neither should an override that left them blank.
 */
function detailsRewrite(entry) {
  const format = text(entry.format);
  const language = text(entry.language);
  const extra = bookDetailRows(entry);
  const lead = [
    ...(format ? [{ label: 'Format', value: format }] : []),
    ...extra.filter((r) => r.after === 'format'),
    ...(language ? [{ label: 'Language', value: language }] : []),
    ...extra.filter((r) => r.after === 'language'),
  ];
  const tail = extra.filter((r) => r.after === 'isbn');
  const out = {
    publisher: text(entry.publisher) || null,
    isbn: text(entry.isbn) || null,
    lead: lead.length ? dl(lead) : null,
    tail: tail.length ? dl(tail) : null,
  };
  return Object.values(out).some(Boolean) ? out : null;
}

/** Book JSON-LD fields the details map to (only the ones that are set). */
function ldDetails(entry) {
  const out = { ...schemaBookDetails(entry) };
  if (text(entry.publisher)) out.publisher = text(entry.publisher);
  if (text(entry.isbn)) out.isbn = text(entry.isbn);
  const fmt = SCHEMA_BOOK_FORMATS[text(entry.format).toLowerCase()];
  if (fmt) out.bookFormat = fmt;
  const lang = SCHEMA_LANGUAGES[text(entry.language).toLowerCase()];
  if (lang) out.inLanguage = lang;
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return Object.keys(out).length ? out : null;
}

/**
 * @param {object} entry  { description, author_bio, seo_title, meta_description, tags,
 *                          publisher, isbn, format, language, pages, dimensions,
 *                          weight_grams, edition, published_on, reading_age }
 * @returns {null | { title, meta, descHtml, bioHtml, ldDescription, keywords, details, ld }}
 *          null fields are left as the baked page has them.
 */
function contentRewrite(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const description = String(entry.description || '').trim();
  const bio = String(entry.author_bio || '').trim();
  const seoTitle = String(entry.seo_title || '').trim();
  const metaIn = String(entry.meta_description || '').trim();
  const tags = String(entry.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  const details = detailsRewrite(entry);
  const ld = ldDetails(entry);
  if (!description && !bio && !seoTitle && !metaIn && !tags.length && !details && !ld) return null;
  const meta = metaIn ? clip(metaIn, 320) : description ? clip(plainText(description), 155) : '';
  return {
    title: seoTitle ? clip(seoTitle, 150) : null,
    meta: meta ? attr(meta) : null,
    descHtml: description ? richText(description) : null,
    bioHtml: bio ? richText(bio) : null,
    ldDescription: description ? clip(plainText(description), 5000) : null,
    keywords: tags.length ? tags.join(', ') : null,
    details,
    ld,
  };
}

/**
 * Patch one JSON-LD block. Only the Book/Product one is touched; anything that
 * does not parse, or is another type, comes back null (leave it alone).
 */
function patchJsonLd(text, rw) {
  if (!rw || (!rw.ldDescription && !rw.keywords && !rw.ld)) return null;
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  const types = [].concat(doc && doc['@type'] || []).map(String);
  if (!types.some((t) => t === 'Book' || t === 'Product')) return null;
  if (rw.ldDescription) doc.description = rw.ldDescription;
  if (rw.keywords) doc.keywords = rw.keywords;
  if (rw.ld) Object.assign(doc, rw.ld);
  // "</script>" inside a string would end the script element.
  return JSON.stringify(doc).replace(/</g, '\\u003c');
}

/** "About this book" inner HTML, keeping the baked label. */
function descInner(rw) {
  return `<div class="label">About this book</div>${rw.descHtml}`;
}

function bioBlock(rw) {
  return `<div class="desc rich authorbio"><div class="label">About the author</div>${rw.bioHtml}</div>`;
}

module.exports = { contentRewrite, patchJsonLd, descInner, bioBlock, RICH_CSS, clip };

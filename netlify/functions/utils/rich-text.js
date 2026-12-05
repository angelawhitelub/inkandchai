/**
 * Markdown-lite → HTML for admin-written copy (book description, author bio).
 *
 * WHY NOT RAW HTML: the admin panel is the only writer, but "trusted author"
 * is not a security model — a pasted <script>, a stray onerror= in an <img>, or
 * copy taken from a supplier page would execute on every customer's product
 * page. So this ESCAPES EVERYTHING FIRST and only then re-introduces the
 * handful of tags it generates itself. There is no path from input text to a
 * tag or attribute this file did not write, which makes the output XSS-safe by
 * construction rather than by filtering.
 *
 * Supported, chosen to be typeable by hand without a toolbar:
 *   ## Heading        → <h2>    (the page's own <h1> is the book title)
 *   ### Sub-heading   → <h3>
 *   **bold**          → <strong>
 *   *italic*  _it_    → <em>
 *   - bullet          → <ul><li>
 *   1. step           → <ol><li>
 *   > quote           → <blockquote>
 *   ---               → <hr>
 *   blank line        → new paragraph
 *   single newline    → <br>
 * Emoji are plain text and pass straight through.
 *
 * HTML input (the AI drafter writes HTML, owner 5 Dec 2026) is folded into the
 * same marks first, so <h1>/<h2> → "## ", <h3>-<h6> → "### ", <ol>, <blockquote>
 * and <hr> keep their meaning. An <h1> becomes <h2>: one H1 per page.
 *
 * Anything else stays literal text, so an existing plain-text description
 * renders exactly as it did before.
 */

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Some descriptions arrive as HTML ("<p><strong>Book Scavenger</strong> is…"),
// written by an importer rather than typed. Escaped, that showed customers the
// literal tags (5 Oct 2026). Fold the common tags into the marks above, drop
// any other tag, and decode the entities -- all BEFORE escaping, so the output
// still contains only tags this file writes.
const HTML_TAG = /<\/?(p|br|hr|strong|b|em|i|u|ul|ol|li|h[1-6]|div|span|blockquote)\b[^>]*>/i;
const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', ndash: '–', mdash: '—', hellip: '…' };

function htmlToMarks(raw) {
  const s = String(raw == null ? '' : raw);
  if (!HTML_TAG.test(s)) return s;
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
    // Numbered lists: number the items before the generic <li> rule sees them.
    .replace(/<ol\b[^>]*>([\s\S]*?)<\/ol\s*>/gi, (m, inner) => {
      let n = 0;
      return '\n\n' + inner.replace(/<li\b[^>]*>/gi, () => `\n${++n}. `).replace(/<\/li\s*>/gi, '') + '\n\n';
    })
    // Quotes: every line of the quote gets "> ".
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote\s*>/gi, (m, inner) => '\n\n' + inner
      .replace(/<br\s*\/?>/gi, '\n').replace(/<\/?p\b[^>]*>/gi, '\n').trim()
      .split(/\n+/).map((l) => '> ' + l.trim()).filter((l) => l !== '> ').join('\n') + '\n\n')
    .replace(/<hr\b[^>]*>/gi, '\n\n---\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|ul|ol|h[1-6])\s*>/gi, '\n\n')
    .replace(/<h[12]\b[^>]*>/gi, '\n\n## ')
    .replace(/<h[3-6]\b[^>]*>/gi, '\n\n### ')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/?(strong|b)\b[^>]*>/gi, '**')
    .replace(/<\/?(em|i)\b[^>]*>/gi, '*')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#39|[a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Inline marks. Runs on ALREADY-ESCAPED text, so it can only ever wrap plain
// characters. ** is handled before * or "**x**" would parse as an empty italic.
function inlineMarks(escaped) {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>')
    // _italic_ only between word boundaries, so snake_case_words survive intact.
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
}

/**
 * Render admin copy to safe HTML. Returns '' for empty input so callers can
 * use it directly in a `x ? block : ''` conditional.
 */
function richText(raw) {
  const text = htmlToMarks(raw).replace(/\r\n?/g, '\n').trim();
  if (!text) return '';

  const out = [];
  let listItems = [];
  const flushList = () => {
    if (!listItems.length) return;
    out.push(`<ul>${listItems.map(li => `<li>${li}</li>`).join('')}</ul>`);
    listItems = [];
  };
  const inline = (l) => inlineMarks(escapeHtml(l));

  // Blank lines separate blocks; within a block a newline is a hard break.
  const blocks = text.split(/\n{2,}/);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const lines = block.split('\n');
    // "## Heading" directly above its text or bullets (one newline, no blank
    // line) is how people -- and the AI drafter -- usually type it. No prose
    // line starts with "## ", so split it off and format the rest normally.
    if (lines.length > 1 && /^\s*#{2,3}\s+\S/.test(lines[0])) {
      blocks.splice(i + 1, 0, lines[0], lines.slice(1).join('\n'));
      continue;
    }
    // A block is a list only if every line is a bullet — otherwise a sentence
    // starting with a hyphen would silently become a list item.
    if (lines.every(l => /^\s*[-*•]\s+/.test(l))) {
      lines.forEach(l => listItems.push(inline(l.replace(/^\s*[-*•]\s+/, ''))));
      flushList();
      continue;
    }
    flushList();

    // Same every-line rule for numbered lists and quotes.
    if (lines.every(l => /^\s*\d{1,2}[.)]\s+/.test(l))) {
      out.push(`<ol>${lines.map(l => `<li>${inline(l.replace(/^\s*\d{1,2}[.)]\s+/, ''))}</li>`).join('')}</ol>`);
      continue;
    }
    if (lines.every(l => /^\s*>\s?/.test(l))) {
      out.push(`<blockquote>${lines.map(l => inline(l.replace(/^\s*>\s?/, ''))).join('<br/>')}</blockquote>`);
      continue;
    }
    if (lines.length === 1 && /^\s*(-{3,}|\*{3,})\s*$/.test(block)) {
      out.push('<hr/>');
      continue;
    }

    const heading = block.match(/^\s*(#{2,3})\s+(.+)$/);
    if (heading && lines.length === 1) {
      const tag = heading[1].length === 2 ? 'h2' : 'h3';
      out.push(`<${tag}>${inline(heading[2].trim())}</${tag}>`);
      continue;
    }
    out.push(`<p>${lines.map(l => inlineMarks(escapeHtml(l))).join('<br/>')}</p>`);
  }
  flushList();
  return out.join('');
}

/**
 * Strip the formatting marks for places that need plain prose — meta
 * description, og:description, the schema.org feed Google ingests. Leaving
 * "**" in a Merchant Center description would show the asterisks verbatim.
 */
function plainText(raw) {
  return htmlToMarks(raw)
    .replace(/^\s*#{2,3}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*\d{1,2}[.)]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(-{3,}|\*{3,})\s*$/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(^|[\s(])_([^_\n]+)_/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { richText, plainText, escapeHtml, htmlToMarks };

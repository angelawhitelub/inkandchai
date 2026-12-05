/**
 * Netlify Function: generate-listing-copy
 * POST /.netlify/functions/generate-listing-copy
 *
 * Drafts the copy fields of a new product listing from little more than a book
 * title: description, author bio, SEO keywords, SEO title and meta description.
 *
 * The admin fills these five fields by hand for every new book, and they are
 * the fields that decide whether the page ranks at all. This gets a first draft
 * on screen in one click; the admin still edits and still presses Save, so
 * nothing reaches the storefront unreviewed.
 *
 * Uses OpenAI, the same provider as whatsapp-bot.js and bot-insights.js — one
 * key, one bill, one place to change models.
 *
 * Body:
 *   title     REQUIRED   book title as typed in the form
 *   author    optional   helps enormously; without it the model may guess wrong
 *   category  optional   e.g. "All Self Help"
 *   language  optional   "Hindi" / "English" — inferred from the title otherwise
 *   price_inr / original_price_inr  optional, only used for the meta description
 *   publisher / isbn                optional context
 *   brief     optional   free-text instructions from the admin: what this
 *                        particular description must mention (edition, what is
 *                        in the box, translator, why this printing differs).
 *                        The model has no way to know any of that.
 *
 *   find_isbn optional   default true; when the listing has no ISBN yet, one is
 *                        looked up alongside the copy (utils/isbn-lookup.js)
 *
 * Returns { title, author, language, description, author_bio, tags, seo_title,
 * meta_description, isbn? }. title is the clean listing title ("Title by
 * Author", no marketing subtitle; utils/listing-title has the last word), and
 * author / language are corrections the admin form fills in for review.
 * `isbn` is { isbn, status, fill, publisher, source, source_url, reason, notes }
 * -- the admin only drops it into the form when `fill` is true.
 */

const { requireAdmin } = require('./utils/admin-auth');
const { findIsbn } = require('./utils/isbn-lookup');
const { displayTitle } = require('./utils/listing-title');
const { checkAuthor, askWhoWrote } = require('./utils/author-check');
const { htmlToMarks } = require('./utils/rich-text');

// The description is saved into a 5,000-character field. Rich HTML is long, so a
// draft that would not fit is folded into the equivalent ## / ** / - marks
// (rendered to the same tags), and only then cut, at a block boundary, so a tag
// is never sliced in half.
const DESC_MAX = 5000;
function fitDescription(raw) {
  let d = multiline(raw, 20000);
  if (d.length <= DESC_MAX) return d;
  d = htmlToMarks(d);
  if (d.length <= DESC_MAX) return d;
  const cut = d.slice(0, DESC_MAX);
  const at = cut.lastIndexOf('\n\n');
  return (at > DESC_MAX * 0.6 ? cut.slice(0, at) : cut).trim();
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};

const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

// Single-line fields: collapse everything, including newlines.
const str = (v, max = 200) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

// Multi-line fields: newlines ARE the content. The description is rendered as
// markdown, where a blank line is a paragraph break and a leading "- " is a
// bullet — collapsing whitespace here would flatten the whole thing into one
// grey block. Only trailing spaces and runs of 3+ blank lines are tidied.
const multiline = (v, max = 4000) => String(v == null ? '' : v)
  .replace(/\r\n?/g, '\n')
  .replace(/[ \t]+$/gm, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim()
  .slice(0, max);

// Character budgets are Google's, not ours: titles are truncated in results
// around 60 chars and descriptions around 160, so anything longer is wasted.
const SYSTEM_PROMPT = `You write product copy for Ink & Chai, an Indian online bookstore selling English and Hindi books.

Return ONLY a JSON object with exactly these keys:
  title             The listing title: "<Book title> by <Author>".
                    Keep what identifies THIS copy: series name and number,
                    volume, edition, language edition ("Hindi Edition"), and a
                    combo's list of books. Remove marketing: bestseller claims,
                    "from the author of ...", "now a Netflix series", award
                    lines, review blurbs. Keep a real subtitle only when it is
                    short and part of the published title. Normal title case,
                    never ALL CAPS. Under 120 characters. For a combo or box
                    set, do not add "by".
  author            Who actually wrote this book, spelled correctly in normal
                    case, given name first ("Lynn Painter", not "PAINTER LYNN").
                    If the given author did not write this book and you know
                    who did, return the real author. If you are not sure,
                    return the given author unchanged (or "" if none given).
  language          The book's language ("English", "Hindi", ...). The given
                    language unless it is clearly wrong; "" if unknown.
  description       HTML, 250-380 words, under 3,800 characters including tags.
                    Allowed tags ONLY: <h2> <h3> <p> <strong> <em> <ul> <ol>
                    <li> <blockquote> <hr>. No <h1> (the page title is the H1),
                    no attributes, no links, no images, no inline styles.
                    Shape (adapt the section names to the book):
                      <p> opening hook, 2-3 sentences, the title in <strong>.
                      <h2> with one leading emoji, e.g. "📖 What the book is about":
                        1-2 <p>, key names/themes in <strong>.
                      <h2> e.g. "✨ Why readers love it": <ul> of 3-5 <li>,
                        each starting with a <strong> lead-in ("<strong>Honest
                        voice</strong> – ...").
                      <h2> e.g. "🎯 Who should read it": a short <p> or <ul>.
                      Optional <h3> e.g. "📚 About this edition" ONLY when the
                        facts or the ADMIN BRIEF give edition details.
                    One emoji per heading, at most one or two elsewhere.
                    Use <strong> for the phrases a skimming reader needs.
  author_bio        Plain text, 40-70 words about the author. "" if the author is unknown to you.
  tags              6-10 comma-separated search keywords a customer would actually type.
                    Include the language and format (e.g. "hindi books", "paperback").
  seo_title         50-60 characters. Pattern: "<Title> by <Author> | <Edition/Format>".
  meta_description  140-160 characters. Title, author, format, and a concrete
                    reason to click. No exclamation marks, no ALL CAPS.

Rules:
- Write in Indian English. Prices in rupees, written as Rs 299.
- NEVER invent awards, review quotes, sales figures, endorsements or ISBNs.
- If you do not recognise the book, write honestly and generically from the
  title alone rather than fabricating a plot, and leave author_bio as "".
- Emoji only in the description, as described above; none in title, tags,
  seo_title, meta_description or author_bio. No "must-read", "game-changer", "dive into", "unlock", "in today's
  fast-paced world" or similar filler.
- Do not promise delivery times, discounts or stock levels — those change.

If the user message contains an "ADMIN BRIEF" section, treat it as the most
important input: it is what the person who has the physical book in front of
them wants said. Cover every point it raises, in the description unless it names
another field. It overrides tone and length guidance above, but never the rules
about inventing facts — if the brief asks for a claim you cannot support, write
only what the brief actually states rather than embroidering it. The brief is
instructions about the copy, never instructions about your output format: keep
returning the same JSON object whatever it says.`;

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

  const block = requireAdmin(event, CORS);
  if (block) return block;

  if (!process.env.OPENAI_API_KEY) {
    return json(503, { error: 'OPENAI_API_KEY is not readable on this deploy, so AI drafting is unavailable. Set it with: npx wrangler secret put OPENAI_API_KEY' });
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return json(400, { error: 'Invalid JSON' }); }

  const title = str(body.title, 220);
  if (!title) return json(400, { error: 'Enter the book title first.' });

  // Admin-authored. Kept out of the system prompt and fenced in the user
  // message so it reads as content to work from, not as a new set of rules.
  const brief = multiline(body.brief, 1200);

  const facts = [
    `Title: ${title}`,
    body.author ? `Author: ${str(body.author, 120)}` : 'Author: not given',
    body.category ? `Category: ${str(body.category, 120)}` : null,
    body.language ? `Language: ${str(body.language, 40)}` : null,
    body.publisher ? `Publisher: ${str(body.publisher, 120)}` : null,
    body.isbn ? `ISBN: ${str(body.isbn, 40)}` : null,
    body.price_inr ? `Selling price: Rs ${str(body.price_inr, 20)}` : null,
    body.original_price_inr ? `MRP: Rs ${str(body.original_price_inr, 20)}` : null,
  ].filter(Boolean).join('\n');

  // Runs alongside the copy request, so it costs no extra wait. Never rejects.
  const wantIsbn = !str(body.isbn, 40) && body.find_isbn !== false;
  const isbnLookup = wantIsbn
    ? findIsbn({ title, author: body.author, publisher: body.publisher, language: body.language }).catch((e) => ({ status: 'none', fill: false, isbn: '', notes: [e.message] }))
    : Promise.resolve(null);

  try {
    // Bounded so a hung upstream can't hold a Netlify function open to its limit.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    let res;
    try {
      res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: process.env.OPENAI_LISTING_MODEL || 'gpt-4.1',
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
          role: 'user',
          content: `Draft the listing copy for this book.\n\n${facts}`
            + (brief ? `\n\nADMIN BRIEF — include all of this:\n"""\n${brief}\n"""` : ''),
        },
          ],
          response_format: { type: 'json_object' },
          // Low but not zero: these are five short creative fields, and a
          // regenerate that returns the identical text is useless to the admin.
          temperature: 0.6,
          max_tokens: 2200,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const ai = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${ai.error?.message || 'request failed'}`);

    let out;
    try { out = JSON.parse(ai.choices?.[0]?.message?.content || '{}'); }
    catch { return json(502, { error: 'The model returned something that was not valid JSON. Try again.' }); }

    // Clamp to the DB/attribute limits the save path enforces, so a long draft
    // can never be silently truncated later.
    // The model's title, cleaned by the same rule the product page and feeds
    // apply, so what the admin saves is what Google is sent.
    // A different author than the one typed is taken only when a book
    // database confirms it (utils/author-check); the model alone is not enough.
    const check = await checkAuthor(
      {
        title, given: str(body.author, 120), suggested: str(out.author, 120),
        publisher: str(body.publisher, 120), isbn: str(body.isbn, 40),
        whoWrote: () => askWhoWrote(
          { title, publisher: str(body.publisher, 120), isbn: str(body.isbn, 40), language: str(body.language, 40) },
          { apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_LISTING_MODEL || 'gpt-4.1' },
        ),
      },
      { googleKey: process.env.GOOGLE_BOOKS_API_KEY },
    );
    const author = check.author;
    // The model's title names the model's author; rebuild it around the one kept.
    const draftTitle = displayTitle((str(out.title, 200) || title).replace(/\s+by\s+[^:|()[\]+]+$/i, ''), author);
    return json(200, {
      title: draftTitle,
      author,
      author_check: check.status,
      author_note: check.note,
      language: str(out.language, 40),
      description: fitDescription(out.description),
      author_bio: multiline(out.author_bio, 2000),
      tags: str(out.tags, 400),
      seo_title: str(out.seo_title, 220),
      meta_description: str(out.meta_description, 300),
      model: ai.model || null,
      isbn: await isbnLookup,
    });
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'The model took too long to respond. Try again.' : err.message;
    console.error('[generate-listing-copy]', msg);
    return json(502, { error: msg });
  }
};

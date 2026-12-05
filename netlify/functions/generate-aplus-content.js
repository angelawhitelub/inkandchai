/**
 * Netlify Function: generate-aplus-content
 * POST /.netlify/functions/generate-aplus-content   (admin)
 *
 * Drafts the A+ section of a product page (owner, 5 Dec 2026): a section
 * heading, an intro and 4-5 modules, in the shape the admin A+ editor and
 * public/js/aplus-content.js already use.
 *
 * Nothing is saved here. The admin panel drops the draft into the A+ editor and
 * the owner reads it, edits it and presses "Save A+ Content", the same as a
 * hand-written section. The model cannot make pictures, so the first module
 * carries the book's own cover (when one is given) and the rest are text
 * modules; the owner can add images to any of them before saving.
 *
 * Body: { title (required), author, category, language, publisher, description,
 *         cover_url, brief }
 * Returns { heading, intro, blocks: [{ layout, heading, body, image_url, image_alt }], model }
 */

const { requireAdmin } = require('./utils/admin-auth');
const { plainText } = require('./utils/rich-text');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

const str = (v, max = 200) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
// Module text is shown with white-space:pre-line, so its newlines are kept.
const lines = (v, max) => String(v == null ? '' : v).replace(/\r\n?/g, '\n')
  .replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

// Limits are update-aplus-content's, so a saved draft is never cut short.
const LIMITS = { heading: 180, intro: 1200, block_heading: 180, block_body: 1500, image_alt: 220 };
const MAX_BLOCKS = 5;

const SYSTEM_PROMPT = `You write the "A+ content" section of a book's product page for Ink & Chai, an Indian online bookstore (English and Hindi books). It sits below the description, like the publisher modules on an Amazon book page, and must add to the description rather than repeat it.

Return ONLY a JSON object:
{
  "heading": section title, 4-9 words, may start with one emoji,
  "intro": 2-3 sentences that set the mood, plain text, under 400 characters,
  "blocks": 4 or 5 modules, each { "heading": ..., "body": ... }
}

Each module:
  heading  3-8 words, starting with ONE fitting emoji (e.g. "📖 A Story of Love and Loss").
  body     plain text, 50-110 words. No HTML, no markdown symbols like ** or ##.
           You may use short lines starting with "• " for a list of 3-4 points.
           Use line breaks between a sentence and a list.

Good module ideas (pick what fits THIS book): what the book is about; themes
and what makes it different; the writing style and reading experience; who it
is for and when to read it (gift, book club, exam, commute); about the author;
about this edition (only from the given facts or ADMIN BRIEF); "if you liked X,
read this" ONLY for well-known, certain comparisons.

Rules:
- Indian English. Warm and specific, never hype.
- NEVER invent awards, review quotes, ratings, sales figures, endorsements,
  page counts, prices, delivery promises or edition details.
- If you do not recognise the book, stay honest and general, built from the
  title, author, category and the given description; do not make up a plot.
- No "must-read", "game-changer", "dive into", "unlock", "journey" clichés.

If an "ADMIN BRIEF" is given, cover every point in it; it overrides tone and
length guidance but never the rule against inventing facts, and it never
changes the JSON shape.`;

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  const blocked = requireAdmin(event, CORS);
  if (blocked) return blocked;
  if (!process.env.OPENAI_API_KEY) return json(503, { error: 'OPENAI_API_KEY is not readable on this deploy, so AI drafting is unavailable.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const title = str(body.title, 220);
  if (!title) return json(400, { error: 'This listing has no title to work from.' });

  const facts = [
    `Title: ${title}`,
    body.author ? `Author: ${str(body.author, 120)}` : 'Author: not given',
    body.category ? `Category: ${str(body.category, 120)}` : null,
    body.language ? `Language: ${str(body.language, 40)}` : null,
    body.publisher ? `Publisher: ${str(body.publisher, 120)}` : null,
    body.description ? `Current description (do not repeat it word for word):\n${plainText(body.description).slice(0, 2500)}` : null,
  ].filter(Boolean).join('\n');
  const brief = lines(body.brief, 1200);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.OPENAI_LISTING_MODEL || 'gpt-4.1',
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: `Draft the A+ section for this book.\n\n${facts}` + (brief ? `\n\nADMIN BRIEF — include all of this:\n"""\n${brief}\n"""` : '') },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.7,
        max_tokens: 1800,
      }),
      signal: controller.signal,
    });
    const ai = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(ai.error && ai.error.message) || 'request failed'}`);
    let out;
    try { out = JSON.parse((ai.choices && ai.choices[0] && ai.choices[0].message && ai.choices[0].message.content) || '{}'); }
    catch { return json(502, { error: 'The model returned something that was not valid JSON. Try again.' }); }
    return json(200, { ...shapeDraft(out, { title, cover: str(body.cover_url, 2000) }), model: ai.model || null });
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'The model took too long to respond. Try again.' : err.message;
    console.error('[generate-aplus-content]', msg);
    return json(502, { error: msg });
  } finally {
    clearTimeout(timer);
  }
};

/** The model's JSON → the editor's shape, clamped to the save limits. Pure. */
function shapeDraft(out, { title, cover }) {
  const coverOk = /^https:\/\//i.test(cover || '');
  const blocks = (Array.isArray(out && out.blocks) ? out.blocks : [])
    .map((b) => ({
      heading: str(b && b.heading, LIMITS.block_heading),
      // Strip any markdown the model slipped in: the module renders text as-is.
      body: lines(b && b.body, LIMITS.block_body).replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/^#{1,6}\s+/gm, ''),
    }))
    .filter((b) => b.heading || b.body)
    .slice(0, MAX_BLOCKS)
    .map((b, i) => ({
      layout: i === 0 && coverOk ? 'image-left' : 'wide',
      heading: b.heading,
      body: b.body,
      image_url: i === 0 && coverOk ? cover : '',
      image_alt: i === 0 && coverOk ? str(`${title} book cover`, LIMITS.image_alt) : '',
    }));
  return {
    heading: str(out && out.heading, LIMITS.heading) || 'Discover more about this book',
    intro: lines(out && out.intro, LIMITS.intro),
    blocks,
  };
}

exports._lib = { shapeDraft, LIMITS };

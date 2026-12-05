/**
 * Netlify Function: generate-aplus-image
 * POST /.netlify/functions/generate-aplus-image   (admin)
 *
 * One illustration for one A+ module (owner, 5 Dec 2026: "can A+ content have
 * images"). Pressed per module, or once per module by "✨ Draft A+ with AI"
 * when its "with pictures" box is ticked.
 *
 * Returns the picture as a data URL. Nothing is stored here: the admin panel
 * converts it to WebP and puts it in the module, and update-aplus-content
 * uploads it to storage when the owner presses Save A+ Content.
 *
 * The pictures are mood illustrations, never the book itself: no text (models
 * misspell it), no book covers (a made-up cover next to the real one misleads
 * a buyer), and no likeness of real people (memoirs and biographies are about
 * real people, and a painted face that is "nearly" them is worse than none).
 *
 * Model: OPENAI_IMAGE_MODEL if set; otherwise the newest gpt-image-* model the
 * account lists (/v1/models), since the names move on (gpt-image-1 was gone by
 * Dec 2026); dall-e-3 is the last resort. Roughly Rs 4-6 a picture.
 *
 * Body: { title (required), author, category, heading, body, layout }
 * Returns { image: 'data:image/...;base64,...', alt, model }
 */

const { requireAdmin } = require('./utils/admin-auth');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Admin-Token',
  'Content-Type': 'application/json',
};
const json = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });
const str = (v, max = 200) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
// Emoji lead the module headings; they mean nothing to an image model.
const noEmoji = (s) => String(s || '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '').replace(/\s+/g, ' ').trim();

/** The image prompt for one module. Pure. */
function imagePrompt({ title, author, category, heading, body }) {
  const scene = [noEmoji(heading), str(noEmoji(body), 600)].filter(Boolean).join('. ');
  return [
    `A warm, painterly editorial illustration for an online bookstore page about the book "${str(title, 160)}"${author ? ` by ${str(author, 80)}` : ''}${category ? ` (${str(category, 60)})` : ''}.`,
    `It illustrates this part of the page: ${scene}`,
    'Show the mood and themes through symbolic objects, places, light and atmosphere.',
    'Soft natural light, rich but gentle colours with cream and antique-gold tones, plenty of calm space, wide landscape composition.',
    'Strictly no text, letters, numbers, captions, logos or watermarks.',
    'No book covers and no printed pages with readable writing.',
    'Do not depict any real, identifiable person; if people appear, show them small, from behind or in silhouette.',
  ].join(' ');
}

/** Best image model from a /v1/models id list: highest gpt-image version, full before mini. Pure. */
function pickImageModel(ids) {
  const rank = (id) => {
    const m = /^gpt-image-(\d+(?:\.\d+)?)/i.exec(id);
    return m ? parseFloat(m[1]) * 10 + (/mini/i.test(id) ? 0 : 5) - (/\d{4}-\d{2}-\d{2}/.test(id) ? 1 : 0) : -1;
  };
  const best = (ids || []).filter((id) => rank(id) >= 0).sort((a, b) => rank(b) - rank(a))[0];
  return best || (ids || []).find((id) => /^dall-e-3/i.test(id)) || null;
}

let cachedModel = null;
async function imageModel(signal) {
  if (process.env.OPENAI_IMAGE_MODEL) return process.env.OPENAI_IMAGE_MODEL;
  if (cachedModel) return cachedModel;
  const res = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, signal });
  const data = await res.json().catch(() => ({}));
  cachedModel = pickImageModel(((data && data.data) || []).map((m) => m.id)) || 'dall-e-3';
  return cachedModel;
}

function toBase64(buf) {
  if (typeof Buffer !== 'undefined') return Buffer.from(buf).toString('base64');
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function callImages(model, prompt, signal) {
  const gpt = /^gpt-image/i.test(model);
  const res = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(gpt
      ? { model, prompt, n: 1, size: '1536x1024', quality: 'medium', output_format: 'webp', output_compression: 82 }
      : { model, prompt, n: 1, size: '1792x1024' }),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  const item = (data && data.data && data.data[0]) || {};
  if (res.ok && item.b64_json) return { image: `data:image/${gpt ? 'webp' : 'png'};base64,${item.b64_json}`, model };
  if (res.ok && item.url) {
    // Some models answer with a short-lived link instead of the bytes.
    const pic = await fetch(item.url, { signal });
    if (pic.ok) {
      const type = (pic.headers.get('content-type') || 'image/png').split(';')[0];
      return { image: `data:${type};base64,${toBase64(await pic.arrayBuffer())}`, model };
    }
  }
  const err = new Error((data.error && data.error.message) || `OpenAI images ${res.status}`);
  err.status = res.status;
  throw err;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  const blocked = requireAdmin(event, CORS);
  if (blocked) return blocked;
  if (!process.env.OPENAI_API_KEY) return json(503, { error: 'OPENAI_API_KEY is not readable on this deploy, so AI pictures are unavailable.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const title = str(body.title, 220);
  if (!title) return json(400, { error: 'This listing has no title to work from.' });
  if (!str(body.heading) && !str(body.body)) return json(400, { error: 'Write the module heading or text first; the picture is drawn from it.' });

  const prompt = imagePrompt({ title, author: body.author, category: body.category, heading: body.heading, body: body.body });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 150000);
  try {
    const first = await imageModel(controller.signal);
    let out;
    try {
      out = await callImages(first, prompt, controller.signal);
    } catch (e) {
      // A model the account cannot use (unverified organisation, retired name): fall back.
      cachedModel = null;
      if (first === 'dall-e-3' || e.name === 'AbortError' || ![400, 403, 404].includes(e.status)) throw e;
      console.warn('[generate-aplus-image] falling back to dall-e-3:', e.message);
      out = await callImages('dall-e-3', prompt, controller.signal);
    }
    const alt = str(`${noEmoji(body.heading) || 'Illustration'} – illustration for ${title}`, 220);
    return json(200, { ...out, alt });
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'The picture took too long. Try again.' : err.message;
    console.error('[generate-aplus-image]', msg);
    return json(502, { error: msg });
  } finally {
    clearTimeout(timer);
  }
};

exports._lib = { imagePrompt, noEmoji, pickImageModel };

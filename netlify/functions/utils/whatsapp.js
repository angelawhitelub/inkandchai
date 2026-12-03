/**
 * WhatsApp Cloud API helper
 * Used by verify-payment, cod-order, update-order-status, send-abandoned-email
 *
 * Required env vars:
 *   WHATSAPP_TOKEN    — permanent system user token
 *   WHATSAPP_PHONE_ID — phone number ID (1188708014316574)
 */

const PHONE_ID = process.env.WHATSAPP_PHONE_ID || '1188708014316574';
const API_VERSION = 'v20.0';
const MESSAGE_BASE_URL = `https://graph.facebook.com/${API_VERSION}/${PHONE_ID}/messages`;
const MARKETING_BASE_URL = `https://graph.facebook.com/${API_VERSION}/${PHONE_ID}/marketing_messages`;

/** Strip non-digits and ensure 91 country code for Indian numbers */
function normalizePhone(phone) {
  if (!phone) return null;
  const p = String(phone).replace(/\D/g, '');
  // "+<country code><number>" is already international (utils/international
  // stores foreign numbers that way): a Singapore number is 65 + 8 digits,
  // exactly 10, and must not become +91.
  if (String(phone).trim().startsWith('+') && p.length >= 8 && !p.startsWith('91')) return p;
  if (p.length === 10) return '91' + p;
  if (p.length === 11 && p.startsWith('0')) return '91' + p.slice(1);
  if (p.length === 12 && p.startsWith('91')) return p;
  if (p.length > 10) return p; // international — use as-is
  return null;
}

/**
 * Send a WhatsApp template message.
 * Non-fatal — logs errors but never throws.
 *
 * @param {object} opts
 * @param {string} opts.to           - customer phone (any format)
 * @param {string} opts.template     - template name e.g. "order_confirmed"
 * @param {string[]} opts.params     - body variable values [{{1}}, {{2}}, ...]
 * @param {string} [opts.lang]       - language code, default "en"
 * @param {string} [opts.urlButtonParam] - dynamic-URL button suffix. Set this
 *        when the template has a URL button defined as "<base>/{{1}}"; the value
 *        is substituted for {{1}} (index 0 button). e.g. order id for a
 *        "https://inkandchai.in/track/?id={{1}}" tracking button.
 * @param {string} [opts.headerImageUrl] - public HTTPS image used by a template
 *        with an image header. Meta downloads the image when the message sends.
 * @param {boolean} [opts.marketing] - route an approved Marketing template to
 *        Meta's optimized Marketing Messages API. Transactional templates must
 *        leave this false so they continue using the standard Cloud API.
 */
async function sendWhatsApp({
  to,
  template,
  params = [],
  lang = 'en',
  urlButtonParam = null,
  headerImageUrl = null,
  headerDocument = null,
  marketing = false,
}) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) { console.warn('WHATSAPP_TOKEN not set — WA skipped'); return { ok: false, skipped: true }; }

  const phone = normalizePhone(to);
  if (!phone) { console.warn('sendWhatsApp: invalid phone', to); return { ok: false, skipped: true }; }

  // Meta rejects the entire send if a body parameter contains a newline, a tab,
  // or four-plus consecutive spaces — so one book title with a stray line break
  // would silently cost the customer their whole notification. Collapse runs of
  // whitespace to a single space for every template, not just the ones that
  // happen to interpolate free text today.
  const bodyParams = params.map(p => ({ type: 'text', text: String(p).replace(/\s+/g, ' ').trim() }));

  const components = [];
  if (headerImageUrl) {
    components.push({
      type: 'header',
      parameters: [{ type: 'image', image: { link: String(headerImageUrl) } }],
    });
  }
  if (headerDocument && (headerDocument.id || headerDocument.link)) {
    // A template whose header is a DOCUMENT: an uploaded media id (uploadMedia)
    // or a public link, plus the filename the recipient sees.
    components.push({
      type: 'header',
      parameters: [{ type: 'document', document: {
        ...(headerDocument.id ? { id: String(headerDocument.id) } : { link: String(headerDocument.link) }),
        ...(headerDocument.filename ? { filename: String(headerDocument.filename) } : {}),
      } }],
    });
  }
  if (bodyParams.length > 0) components.push({ type: 'body', parameters: bodyParams });
  if (urlButtonParam != null && String(urlButtonParam) !== '') {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: String(urlButtonParam) }],
    });
  }

  const payload = {
    messaging_product: 'whatsapp',
    to: phone,
    type: 'template',
    template: {
      name: template,
      language: { code: lang },
      ...(components.length > 0 && { components }),
    },
  };

  try {
    const endpoint = marketing ? MARKETING_BASE_URL : MESSAGE_BASE_URL;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error(`WhatsApp API error ${res.status} [${template}] → ${phone}:`, JSON.stringify(data?.error || data));
      return { ok: false, status: res.status, data };
    }
    console.log(`WhatsApp sent [${template}] → ${phone}`, data?.messages?.[0]?.id || '');
    return { ok: true, status: res.status, data };
  } catch (err) {
    console.error('sendWhatsApp exception:', err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Send a free-form WhatsApp TEXT message (not a template). Only deliverable
 * inside the 24-hour customer-service window — fine for the store owner (who
 * chats with the bot) and for customers who just messaged. Never throws.
 */
async function sendText(to, text) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) { console.warn('WHATSAPP_TOKEN not set — WA text skipped'); return { ok: false, skipped: true }; }
  const phone = normalizePhone(to);
  if (!phone) { console.warn('sendText: invalid phone', to); return { ok: false, skipped: true }; }
  try {
    const res = await fetch(MESSAGE_BASE_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'text',
        text: { body: String(text).slice(0, 4096), preview_url: false },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error(`WhatsApp text error ${res.status} → ${phone}:`, JSON.stringify(data?.error || data));
      return { ok: false, status: res.status, data };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    console.error('sendText exception:', err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Upload a file to WhatsApp's media store; returns { ok, id } for a template's
 * document header or sendDocument. Media ids last 30 days. Never throws.
 */
async function uploadMedia(bytes, { mime = 'application/pdf', filename = 'file.pdf' } = {}) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) return { ok: false, skipped: true };
  try {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mime);
    form.append('file', new Blob([bytes], { type: mime }), filename);
    const res = await fetch(`https://graph.facebook.com/${API_VERSION}/${PHONE_ID}/media`, {
      method: 'POST', headers: { 'Authorization': `Bearer ${token}` }, body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id) {
      console.error(`WhatsApp media upload error ${res.status}:`, JSON.stringify(data?.error || data));
      return { ok: false, status: res.status, data };
    }
    return { ok: true, id: data.id };
  } catch (err) {
    console.error('uploadMedia exception:', err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Send a free-form document message. Like sendText, only delivered inside the
 * 24-hour window (the recipient messaged us in the last day). Never throws.
 */
async function sendDocument(to, { id, filename, caption = '' }) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) return { ok: false, skipped: true };
  const phone = normalizePhone(to);
  if (!phone) return { ok: false, skipped: true };
  try {
    const res = await fetch(MESSAGE_BASE_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', to: phone, type: 'document',
        document: { id: String(id), ...(filename ? { filename } : {}), ...(caption ? { caption: String(caption).slice(0, 1024) } : {}) },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error(`WhatsApp document error ${res.status} → ${phone}:`, JSON.stringify(data?.error || data));
      return { ok: false, status: res.status, data };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    console.error('sendDocument exception:', err.message);
    return { ok: false, error: err.message };
  }
}

module.exports = { sendWhatsApp, sendText, sendDocument, uploadMedia, normalizePhone };

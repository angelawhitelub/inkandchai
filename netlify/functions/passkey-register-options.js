/**
 * POST /.netlify/functions/passkey-register-options
 * The owner's session (token or remembered-browser cookie) or X-Admin-Key.
 *
 * Returns WebAuthn registration options so the browser can call
 * navigator.credentials.create().
 */

const { generateRegistrationOptions } = require('@simplewebauthn/server');
const { RP_ID, RP_NAME, USERNAME, json, preflight, adminAuthOk, readPasskeys, newChallenge } = require('./utils/passkey');

exports.handler = async (event) => {
  const pre = preflight(event); if (pre) return pre;
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  if (!adminAuthOk(event)) return json(401, { error: 'Unauthorized' });

  try {
    // Don't let the same authenticator register twice — pass existing credential
    // ids so navigator.credentials.create() rejects duplicates client-side.
    const existing = await readPasskeys();

    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: RP_ID,
      userName: USERNAME,
      challenge: newChallenge('register'),
      // A stable user handle so multiple passkeys link to the same admin identity.
      userID: new TextEncoder().encode(USERNAME),
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
      excludeCredentials: existing.map(c => ({
        id: c.credential_id,
        transports: c.transports ? c.transports.split(',') : undefined,
      })),
    });

    return json(200, options);
  } catch (e) {
    console.error('[passkey-register-options]', e);
    return json(500, { error: e.message });
  }
};

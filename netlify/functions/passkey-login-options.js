/**
 * POST /.netlify/functions/passkey-login-options
 * (No auth — this is the entry point to passkey login.)
 *
 * Returns WebAuthn authentication options. If no passkeys are registered,
 * returns { hasPasskeys: false } so the UI can hide the button.
 */

const { generateAuthenticationOptions } = require('@simplewebauthn/server');
const { RP_ID, json, preflight, readPasskeys, newChallenge } = require('./utils/passkey');

exports.handler = async (event) => {
  const pre = preflight(event); if (pre) return pre;
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

  try {
    const creds = await readPasskeys();
    if (!creds.length) {
      return json(200, { hasPasskeys: false });
    }

    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      challenge: newChallenge('login'),
      userVerification: 'preferred',
      allowCredentials: creds.map(c => ({
        id: c.credential_id,
        transports: c.transports ? c.transports.split(',') : undefined,
      })),
    });

    return json(200, { hasPasskeys: true, options });
  } catch (e) {
    console.error('[passkey-login-options]', e);
    return json(500, { error: e.message });
  }
};

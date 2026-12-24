/**
 * POST /.netlify/functions/passkey-login-verify
 * Body: { authResp }  -- from startAuthentication()
 *
 * Verifies the signature against the stored public key. On success, returns
 * the ADMIN_SECRET so the browser can stash it as adminKey (same value the
 * password flow uses) — every existing admin function keeps working unchanged.
 */

const { verifyAuthenticationResponse } = require('@simplewebauthn/server');
const { RP_ID, RP_ORIGIN, json, preflight, adminSessionResponse, readPasskeys, readCounter, saveCounter, consumeChallenge } = require('./utils/passkey');

exports.handler = async (event) => {
  const pre = preflight(event); if (pre) return pre;
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

  let body; try { body = JSON.parse(event.body || '{}'); }
  catch { return json(400, { error: 'Invalid JSON' }); }
  const { authResp } = body;
  if (!authResp?.id || !authResp?.response?.clientDataJSON) {
    return json(400, { error: 'Missing authResp' });
  }

  try {
    const cred = (await readPasskeys()).find((c) => c.credential_id === authResp.id);
    if (!cred) return json(400, { error: 'Unknown passkey' });

    const clientData = JSON.parse(Buffer.from(authResp.response.clientDataJSON, 'base64').toString('utf8'));
    const challengeOk = await consumeChallenge(clientData.challenge, 'login');
    if (!challengeOk) return json(400, { error: 'Challenge expired — try again' });

    const verification = await verifyAuthenticationResponse({
      response: authResp,
      expectedChallenge: clientData.challenge,
      expectedOrigin: RP_ORIGIN,
      expectedRPID: RP_ID,
      credential: {
        id: cred.credential_id,
        publicKey: new Uint8Array(Buffer.from(cred.public_key, 'base64url')),
        counter: await readCounter(cred),
        transports: cred.transports ? cred.transports.split(',') : undefined,
      },
      requireUserVerification: false,
    });
    if (!verification.verified) return json(401, { error: 'Verification failed' });

    await saveCounter(cred.credential_id, verification.authenticationInfo.newCounter);

    // Issue a short-lived signed token (preferred) AND the legacy raw key
    // (so admin SPAs already deployed in caches keep working until refresh).
    // After one release, drop adminKey from this response.
    let session;
    try { session = adminSessionResponse(); }
    catch (e) { return json(500, { error: 'Admin auth not configured: ' + e.message }); }
    if (!session.adminKey && !session.adminToken) {
      return json(500, { error: 'ADMIN_SECRET / ADMIN_TOKEN_SECRET not configured on server' });
    }
    return json(200, { ok: true, ...session });
  } catch (e) {
    console.error('[passkey-login-verify]', e);
    return json(500, { error: e.message });
  }
};

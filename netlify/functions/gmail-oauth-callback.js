const { verifyAdminToken } = require('./utils/admin-auth');
const { requireConfig, exchangeCode, encrypt, decrypt, accessToken, gmailFetch, getIntegration, saveIntegration } = require('./utils/gmail');
async function justConnected() {
  const i = await getIntegration();
  if (!i || !i.enabled || Date.now() - Date.parse(i.updated_at) > 10 * 60e3) return false;
  return !!(await accessToken(decrypt(i.refresh_token_encrypted)));
}
exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  const state = verifyAdminToken(q.state || '');
  if (!state || state.sub !== 'gmail-oauth' || state.role !== 'owner') return {statusCode:400,headers:{'Content-Type':'text/html'},body:'Invalid or expired Gmail authorization state.'};
  if (q.error) return {statusCode:400,headers:{'Content-Type':'text/html'},body:`Gmail authorization was cancelled: ${q.error}`};
  const site = String(process.env.URL || process.env.SITE_URL || 'https://inkandchai.in').replace(/\/$/,'');
  const done = {statusCode:302,headers:{Location:`${site}/admin/#adminaccess?gmail=connected`},body:''};
  try {
    requireConfig();
    const token = await exchangeCode(q.code || '');
    const profile = await gmailFetch('/profile', token.access_token);
    await saveIntegration({ email: profile.emailAddress, refresh_token_encrypted: encrypt(token.refresh_token), history_id: profile.historyId || null, enabled: true });
    return done;
  } catch (e) {
    // Google's code works once. A page the browser loads twice connects the first
    // time and is refused the second (23 Dec): if it just connected, say so.
    for (const wait of [0, 2500]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));   // the first load may still be saving
      if (await justConnected().catch(() => false)) return done;
    }
    console.error('[gmail-oauth-callback]',e.message); return {statusCode:500,headers:{'Content-Type':'text/html'},body:`Gmail setup failed: ${e.message}`}; }
};

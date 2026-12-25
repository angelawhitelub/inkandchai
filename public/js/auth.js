window.IACClaimEvidence = {
  async read(input, transform) {
    const files = Array.from(input?.files || []);
    if (!files.length || files.length > 3) throw new Error('Attach 1–3 photos of the parcel, shipping label and received books.');
    return Promise.all(files.map(async file => {
      if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size > (transform ? 20000000 : 2000000) || file.size < 200)
        throw new Error('Use JPEG, PNG or WebP photos, up to 2 MB each.');
      if (transform) {
        const value = await transform(file);
        if (value.length > 2666700) throw new Error('The photo is still too large. Please choose a smaller image.');
        return value;
      }
      return new Promise((resolve,reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('Could not read a photo. Please select it again.'));
        reader.readAsDataURL(file);
      });
    }));
  }
};

/**
 * auth.js — Ink & Chai user accounts
 * Requires: window.SUPABASE_URL, window.SUPABASE_ANON_KEY
 *           @supabase/supabase-js loaded from CDN before this file
 */

(function () {
  'use strict';

  // ── Supabase client ────────────────────────────────────────────────────────
  let _sb = null;
  function getSB() {
    if (_sb) return _sb;
    if (!window.SUPABASE_URL || !window.SUPABASE_ANON_KEY || !window.supabase) return null;
    _sb = window.supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY);
    return _sb;
  }

  // ── State ──────────────────────────────────────────────────────────────────
  let currentUser    = null;
  let currentProfile = null;

  // ── Init ───────────────────────────────────────────────────────────────────
  async function init() {
    const sb = getSB();
    if (!sb) { updateNav(); return; }

    const { data: { session } } = await sb.auth.getSession();
    currentUser = session?.user || null;
    if (currentUser) await fetchProfile();
    updateNav();
    openOrdersFromEmailLink({ signedOut: !currentUser && !/access_token=|[?&]code=/.test(location.href) });

    sb.auth.onAuthStateChange(async (_event, session) => {
      currentUser = session?.user || null;
      if (currentUser) await fetchProfile();
      else currentProfile = null;
      updateNav();
      openOrdersFromEmailLink();
    });
  }

  const PROFILE_CACHE_KEY = 'iac_profile_cache';

  async function fetchProfile() {
    const sb = getSB();
    if (!sb || !currentUser) return;

    // Show cached profile instantly — fills checkout fields immediately
    try {
      const cached = JSON.parse(sessionStorage.getItem(PROFILE_CACHE_KEY) || 'null');
      if (cached && cached.id === currentUser.id) {
        currentProfile = cached;
        window.IAC?.prefillCheckout?.();  // fill checkout immediately from cache
      }
    } catch(e) {}

    // Fetch fresh from Supabase in background
    const { data } = await sb.from('profiles').select('*').eq('id', currentUser.id).maybeSingle();
    if (data) {
      currentProfile = data;
      // Always include email (stored in auth.users, not profiles table)
      try { sessionStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify({ ...data, email: currentUser.email })); } catch(e) {}
      window.IAC?.prefillCheckout?.();  // fill checkout with fresh data
      return;
    }

    const meta = currentUser.user_metadata || {};
    const fallbackProfile = {
      id: currentUser.id,
      name: meta.name || meta.full_name || '',
      phone: meta.phone || '',
      updated_at: new Date().toISOString(),
    };
    if (fallbackProfile.name || fallbackProfile.phone) {
      const { data: created } = await sb
        .from('profiles')
        .upsert(fallbackProfile)
        .select('*')
        .maybeSingle();
      currentProfile = created || fallbackProfile;
      try { sessionStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(currentProfile)); } catch(e) {}
    } else {
      currentProfile = null;
    }
  }

  // ── Nav button ─────────────────────────────────────────────────────────────
  function updateNav() {
    document.querySelectorAll('.auth-nav-btn').forEach(btn => {
      if (currentUser) {
        const first = currentProfile?.name?.split(' ')[0] || currentUser.email?.split('@')[0] || 'Account';
        btn.textContent = first;
        btn.onclick = openAccountModal;
      } else {
        btn.textContent = 'Sign In';
        btn.onclick = openAuthModal;
      }
    });
  }

  function openOrdersFromEmailLink({ signedOut = false } = {}) {
    const params = new URLSearchParams(window.location.search);
    if (params.get('orders') !== '1') return;
    if (!currentUser) {
      // From a WhatsApp/email "My Orders" link while signed out: the email sign-in (magic link).
      if (signedOut) setTimeout(() => openGuestOrdersModal(), 400);
      return;
    }
    params.delete('orders');
    const next = `${window.location.pathname}${params.toString() ? '?' + params.toString() : ''}${window.location.hash}`;
    window.history.replaceState({}, '', next);
    setTimeout(() => {
      openAccountModal();
      window.iacSwitchTab?.('acct-orders-tab');
    }, 250);
  }

  // ── Public API ─────────────────────────────────────────────────────────────
  window.IAC = {
    getUser:    () => currentUser,
    getProfile: () => currentProfile,
    getUserId:  () => currentUser?.id,

    // Pre-fill checkout forms with saved profile details
    // Handles both old field IDs (co-*, cod-*) and new unified form (ch-*)
    prefillCheckout() {
      if (!currentUser && !currentProfile) return;
      const p = currentProfile || {};
      const vals = {
        // Unified checkout form — ALL fields including pincode/city/state
        'ch-name':  p.name,
        'ch-email': currentUser?.email,
        'ch-phone': p.phone,
        'ch-addr':  p.address,
        'ch-pin':   p.pincode,
        'ch-city':  p.city,
        'ch-state': p.state,
        // Legacy field IDs (kept for safety)
        'co-name':    p.name,  'co-email':   currentUser?.email,
        'co-phone':   p.phone, 'co-address': p.address,
        'cod-name':   p.name,  'cod-email':  currentUser?.email,
        'cod-phone':  p.phone, 'cod-address':p.address,
      };
      Object.entries(vals).forEach(([id, val]) => {
        const el = document.getElementById(id);
        if (el && val && !el.value) el.value = val;
      });
      // Update pincode display label if city/state filled
      if (p.pincode && p.city && p.state) {
        const pinMsg = document.getElementById('pinMsg');
        if (pinMsg && !pinMsg.textContent) {
          pinMsg.textContent = '✓ ' + p.city + ', ' + p.state;
          pinMsg.style.color = '#8fa87a';
        }
      }
      // Show saved address banner in checkout if user has full address
      if (p.name && p.phone && p.address && p.pincode) {
        showSavedAddressBanner(currentUser?.email, p);
      }
    },

    openAuthModal,
    openAccountModal,
    openMyOrders,

    /**
     * The current session's access token, for functions that authenticate the
     * customer server-side (get-my-orders does this inline; ebooks.js is a
     * separate file and cannot reach `sb`).
     *
     * Always read fresh rather than cached: supabase-js rotates the token on
     * refresh, and a stale one fails as a 401 that looks like being signed out.
     */
    async getToken() {
      const sb = getSB();
      if (!sb) return '';
      try {
        const { data: { session } } = await sb.auth.getSession();
        return session?.access_token || '';
      } catch { return ''; }
    },
  };

  // ── Auto-login after order (called from checkout.js) ──────────────────────
  // Disabled intentionally: a customer must verify via Supabase email/password
  // or an emailed magic link before we create a browser session.
  window.autoLoginAfterOrder = async function (email, name, phone) {
    return;
  };

  // ── My Orders entry point ─────────────────────────────────────────────────
  // Logged-in: opens account modal on Orders tab
  // Guest: shows email-entry modal → sends magic link
  function openMyOrders() {
    if (currentUser) {
      openAccountModal();
      setTimeout(() => window.iacSwitchTab?.('acct-orders-tab'), 300);
    } else {
      openGuestOrdersModal();
    }
  }

  function openGuestOrdersModal() {
    removeModal('iacGuestOrdersModal');
    const modal = document.createElement('div');
    modal.id = 'iacGuestOrdersModal';
    modal.style.cssText = `
      position:fixed;inset:0;background:rgba(13,11,8,0.94);backdrop-filter:blur(10px);
      display:flex;align-items:center;justify-content:center;z-index:10010;padding:1.5rem;
    `;
    modal.innerHTML = `
      <div style="background:#1c1916;border:1px solid rgba(201,168,76,0.22);
                  width:min(420px,100%);padding:2.6rem;position:relative;">
        <button onclick="document.getElementById('iacGuestOrdersModal').remove()"
          style="position:absolute;top:1rem;right:1.2rem;background:none;border:none;
                 color:#a09080;font-size:1.3rem;cursor:pointer;line-height:1;">✕</button>

        <div style="font-size:0.55rem;letter-spacing:0.35em;text-transform:uppercase;
                    color:#c9a84c;margin-bottom:0.6rem;">My Orders</div>
        <h3 style="font-family:'Cormorant Garamond',serif;font-size:1.8rem;font-weight:300;
                   color:#faf7f2;margin-bottom:0.6rem;">Track your orders</h3>
        <p style="font-size:0.72rem;color:#a09080;margin-bottom:1.8rem;line-height:1.7;">
          Enter the email you used when placing your order. We'll send you a one-click login link.
        </p>

        <div style="margin-bottom:1rem;">
          <label for="guestOrderEmail" style="display:block;font-size:0.58rem;letter-spacing:0.18em;
                 text-transform:uppercase;color:#a09080;margin-bottom:0.45rem;">Email Address</label>
          <input id="guestOrderEmail" type="email" placeholder="you@example.com"
            style="width:100%;background:#141210;border:1px solid rgba(201,168,76,0.18);
                   color:#f0e8d8;padding:0.75rem 1rem;font-family:'Montserrat',sans-serif;
                   font-size:0.78rem;outline:none;"
            onfocus="this.style.borderColor='rgba(201,168,76,0.5)'"
            onblur="this.style.borderColor='rgba(201,168,76,0.18)'"
            onkeydown="if(event.key==='Enter') sendOrdersLink()" />
        </div>

        <button onclick="sendOrdersLink()"
          style="width:100%;font-family:'Montserrat',sans-serif;font-size:0.65rem;
                 letter-spacing:0.25em;text-transform:uppercase;padding:1rem;
                 background:#c9a84c;color:#0d0b08;border:none;cursor:pointer;font-weight:500;">
          Send Login Link →
        </button>
        <p id="guestOrderMsg" style="font-size:0.7rem;margin-top:0.9rem;min-height:1.2em;
           text-align:center;color:#6dbf6d;"></p>

        <p style="text-align:center;margin-top:1.4rem;font-size:0.7rem;color:#a09080;">
          Have a password?
          <button onclick="removeModal('iacGuestOrdersModal');openAuthModal()"
            style="background:none;border:none;color:#c9a84c;cursor:pointer;
                   font-family:'Montserrat',sans-serif;font-size:0.7rem;text-decoration:underline;margin-left:0.3rem;">
            Sign in instead
          </button>
        </p>
      </div>
    `;
    document.body.appendChild(modal);
    setTimeout(() => document.getElementById('guestOrderEmail')?.focus(), 80);
    modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
  }

  window.sendOrdersLink = async function () {
    const email = document.getElementById('guestOrderEmail')?.value.trim();
    const msg   = document.getElementById('guestOrderMsg');
    if (!email) { if (msg) { msg.style.color = '#e06060'; msg.textContent = 'Please enter your email.'; } return; }

    const sb = getSB();
    if (!sb) { if (msg) { msg.style.color = '#e06060'; msg.textContent = 'Auth not configured.'; } return; }

    if (msg) { msg.style.color = '#a09080'; msg.textContent = 'Sending 6-digit code…'; }
    try {
      const { error } = await sb.auth.signInWithOtp({
        email,
        options: {
          emailRedirectTo: `${window.location.origin}/?orders=1`,
          shouldCreateUser: true,
        },
      });
      if (error) throw error;

      _otpEmail = email;
      // Replace the email input with OTP boxes inline
      const container = document.getElementById('guestOrderEmail')?.closest('div') || null;
      if (container) {
        container.innerHTML = `
          <p style="font-size:.7rem;color:#a09080;margin-bottom:.8rem;">Enter the 6-digit code sent to <strong style="color:#c9a84c">${email}</strong></p>
          <div style="display:flex;gap:.5rem;margin-bottom:.8rem;">
            ${[0,1,2,3,4,5].map(i => `
              <input id="guestOtp${i}" type="text" inputmode="numeric" maxlength="1" autocomplete="one-time-code"
                style="width:44px;height:52px;text-align:center;font-size:1.4rem;font-weight:600;
                       background:var(--bg3,#1c1916);border:1px solid rgba(201,168,76,0.25);
                       color:var(--cream,#f0e8d8);font-family:'Montserrat',sans-serif;outline:none;"
                onfocus="this.style.borderColor='rgba(201,168,76,0.7)'"
                onblur="this.style.borderColor='rgba(201,168,76,0.25)'"
                oninput="(function(el,i){el.value=el.value.replace(/\\D/g,'').slice(-1);if(el.value&&i<5)document.getElementById('guestOtp'+(i+1))?.focus();const c=[0,1,2,3,4,5].map(j=>document.getElementById('guestOtp'+j)?.value||'').join('');if(c.length===6)verifyGuestOtp();})(this,${i})"
                onkeydown="if(event.key==='Backspace'&&!this.value&&${i}>0)document.getElementById('guestOtp'+(${i}-1))?.focus()"/>
            `).join('')}
          </div>
          <button onclick="verifyGuestOtp()"
            style="width:100%;padding:.8rem;background:#c9a84c;color:#0d0b08;
                   font-family:'Montserrat',sans-serif;font-size:.62rem;letter-spacing:.2em;
                   text-transform:uppercase;border:none;cursor:pointer;font-weight:600;">
            Verify Code →
          </button>
          <p id="guestOtpMsg" style="font-size:.68rem;color:#e06060;margin-top:.5rem;min-height:1em;"></p>`;
        document.getElementById('guestOtp0')?.focus();

        window.verifyGuestOtp = async function() {
          const code = [0,1,2,3,4,5].map(i => document.getElementById('guestOtp'+i)?.value||'').join('');
          const gmsg = document.getElementById('guestOtpMsg');
          if (code.length < 6) { if(gmsg){gmsg.textContent='Enter all 6 digits.';} return; }
          const { data, error: vErr } = await sb.auth.verifyOtp({ email: _otpEmail, token: code, type: 'email' });
          if (vErr) { if(gmsg){gmsg.textContent=vErr.message||'Invalid code. Try again.';} return; }
          currentUser = data.user;
          await fetchProfile();
          updateNav();
          removeModal('iacGuestOrderModal');
          openAccountModal();
          setTimeout(() => window.iacSwitchTab?.('acct-orders-tab'), 300);
        };
      } else if (msg) {
        msg.style.color = '#6dbf6d';
        msg.textContent = 'Code sent! Check your email.';
      }

    } catch (e) {
      if (msg) { msg.style.color = '#e06060'; msg.textContent = e.message || 'Could not send login link. Please try again.'; }
    }
  };

  // ─────────────────────────────────────────────────────────────────────────
  // AUTH MODAL — OTP-based (passwordless)
  // Step 1: enter email → send 6-digit code
  // Step 2: enter code → verified & signed in
  // ─────────────────────────────────────────────────────────────────────────

  // Shared state across steps
  let _otpEmail = '';

  function openAuthModal() {
    removeModal('iacAuthModal');
    const modal = document.createElement('div');
    modal.id = 'iacAuthModal';
    modal.style.cssText = `
      position:fixed;inset:0;background:rgba(13,11,8,0.94);backdrop-filter:blur(10px);
      display:flex;align-items:center;justify-content:center;z-index:10010;padding:1rem;
    `;
    modal.innerHTML = `
      <div id="iacAuthBox" style="
        background:#1c1916;border:1px solid rgba(201,168,76,0.22);
        width:min(420px,100%);padding:2.4rem;position:relative;
      ">
        <button onclick="document.getElementById('iacAuthModal').remove()"
          style="position:absolute;top:1rem;right:1.2rem;background:none;border:none;
                 color:#a09080;font-size:1.3rem;cursor:pointer;line-height:1;">✕</button>
        <div id="iacAuthInner"></div>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
    renderPasswordStep();
  }

  function renderOtpStep1() {
    const inner = document.getElementById('iacAuthInner');
    if (!inner) return;
    inner.innerHTML = `
      <div style="font-size:.55rem;letter-spacing:.35em;text-transform:uppercase;color:#c9a84c;margin-bottom:.5rem;">Ink &amp; Chai</div>
      <h3 style="font-family:'Cormorant Garamond',serif;font-size:1.9rem;font-weight:300;color:#faf7f2;margin-bottom:.4rem;">Sign in</h3>
      <p style="font-size:.68rem;color:#a09080;margin-bottom:1.8rem;line-height:1.6;">We'll send a 6-digit code to your email. No password needed.</p>

      <label for="iacOtpEmail" style="display:block;font-size:.55rem;letter-spacing:.18em;text-transform:uppercase;color:#a09080;margin-bottom:.4rem;">Email address</label>
      <input id="iacOtpEmail" type="email" placeholder="you@example.com" autocomplete="email"
        onkeydown="if(event.key==='Enter')iacSendOtp()"
        style="width:100%;background:#141210;border:1px solid rgba(201,168,76,0.18);color:#f0e8d8;
               padding:.75rem 1rem;font-family:'Montserrat',sans-serif;font-size:16px;outline:none;
               margin-bottom:1rem;"
        onfocus="this.style.borderColor='rgba(201,168,76,0.5)'"
        onblur="this.style.borderColor='rgba(201,168,76,0.18)'"/>

      <button onclick="iacSendOtp()" id="iacOtpSendBtn"
        style="width:100%;padding:.95rem;background:#c9a84c;color:#0d0b08;font-family:'Montserrat',sans-serif;
               font-size:.65rem;letter-spacing:.25em;text-transform:uppercase;border:none;cursor:pointer;font-weight:600;">
        Send Code →
      </button>
      <p id="iacOtpMsg" style="font-size:.7rem;color:#e06060;margin-top:.75rem;min-height:1.1em;text-align:center;line-height:1.5;"></p>

      <div style="display:flex;align-items:center;gap:.8rem;margin:.4rem 0;">
        <div style="flex:1;height:1px;background:rgba(201,168,76,0.15);"></div>
        <span style="font-size:.58rem;color:#a09080;letter-spacing:.1em;">OR</span>
        <div style="flex:1;height:1px;background:rgba(201,168,76,0.15);"></div>
      </div>
      <button onclick="iacSignInWithGoogle()"
        style="width:100%;padding:.85rem;background:#fff;color:#3c3c3c;font-family:'Montserrat',sans-serif;
               font-size:.65rem;letter-spacing:.12em;text-transform:uppercase;border:none;cursor:pointer;
               font-weight:600;display:flex;align-items:center;justify-content:center;gap:.7rem;">
        <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
        Continue with Google
      </button>

      <p style="text-align:center;margin-top:.8rem;font-size:.66rem;color:#a09080;">
        Have a password?
        <button onclick="renderPasswordStep()" style="background:none;border:none;color:#c9a84c;cursor:pointer;
          font-family:'Montserrat',sans-serif;font-size:.66rem;text-decoration:underline;margin-left:.3rem;">
          Sign in with password →
        </button>
      </p>
    `;
    setTimeout(() => document.getElementById('iacOtpEmail')?.focus(), 50);
  }

  function renderPasswordStep() {
    const inner = document.getElementById('iacAuthInner');
    if (!inner) return;
    inner.innerHTML = `
      <div style="font-size:.55rem;letter-spacing:.35em;text-transform:uppercase;color:#c9a84c;margin-bottom:.5rem;">Ink &amp; Chai</div>
      <h3 style="font-family:'Cormorant Garamond',serif;font-size:1.9rem;font-weight:300;color:#faf7f2;margin-bottom:.4rem;">Sign in</h3>
      <p style="font-size:.68rem;color:#a09080;margin-bottom:1.6rem;line-height:1.6;">Welcome back. Enter your email and password to continue.</p>

      <label for="iacPwEmail" style="display:block;font-size:.55rem;letter-spacing:.18em;text-transform:uppercase;color:#a09080;margin-bottom:.4rem;">Email address</label>
      <input id="iacPwEmail" type="email" placeholder="you@example.com" autocomplete="email"
        onkeydown="if(event.key==='Enter')document.getElementById('iacPwPassword')?.focus()"
        style="width:100%;background:#141210;border:1px solid rgba(201,168,76,0.18);color:#f0e8d8;
               padding:.75rem 1rem;font-family:'Montserrat',sans-serif;font-size:16px;outline:none;
               margin-bottom:.85rem;"
        onfocus="this.style.borderColor='rgba(201,168,76,0.5)'"
        onblur="this.style.borderColor='rgba(201,168,76,0.18)'"/>

      <label for="iacPwPassword" style="display:block;font-size:.55rem;letter-spacing:.18em;text-transform:uppercase;color:#a09080;margin-bottom:.4rem;">Password</label>
      <input id="iacPwPassword" type="password" placeholder="Your password" autocomplete="current-password"
        onkeydown="if(event.key==='Enter')iacSignInWithPassword()"
        style="width:100%;background:#141210;border:1px solid rgba(201,168,76,0.18);color:#f0e8d8;
               padding:.75rem 1rem;font-family:'Montserrat',sans-serif;font-size:16px;outline:none;
               margin-bottom:1rem;"
        onfocus="this.style.borderColor='rgba(201,168,76,0.5)'"
        onblur="this.style.borderColor='rgba(201,168,76,0.18)'"/>

      <button onclick="iacSignInWithPassword()" id="iacPwSignInBtn"
        style="width:100%;padding:.95rem;background:#c9a84c;color:#0d0b08;font-family:'Montserrat',sans-serif;
               font-size:.65rem;letter-spacing:.25em;text-transform:uppercase;border:none;cursor:pointer;font-weight:600;">
        Sign In →
      </button>
      <p id="iacPwMsg" style="font-size:.7rem;color:#e06060;margin-top:.75rem;min-height:1.1em;text-align:center;line-height:1.5;"></p>

      <div style="display:flex;align-items:center;gap:.8rem;margin:.6rem 0;">
        <div style="flex:1;height:1px;background:rgba(201,168,76,0.15);"></div>
        <span style="font-size:.58rem;color:#a09080;letter-spacing:.1em;">OR</span>
        <div style="flex:1;height:1px;background:rgba(201,168,76,0.15);"></div>
      </div>

      <button onclick="iacSignInWithGoogle()"
        style="width:100%;padding:.85rem;background:#fff;color:#3c3c3c;font-family:'Montserrat',sans-serif;
               font-size:.65rem;letter-spacing:.12em;text-transform:uppercase;border:none;cursor:pointer;
               font-weight:600;display:flex;align-items:center;justify-content:center;gap:.7rem;">
        <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
        Continue with Google
      </button>

      <p style="text-align:center;margin-top:.8rem;font-size:.66rem;color:#a09080;">
        <button onclick="iacForgotPassword()" style="background:none;border:none;color:#c9a84c;cursor:pointer;
          font-family:'Montserrat',sans-serif;font-size:.66rem;text-decoration:underline;">
          Forgot password?
        </button>
        &nbsp;·&nbsp;
        <button onclick="renderOtpStep1()" style="background:none;border:none;color:#c9a84c;cursor:pointer;
          font-family:'Montserrat',sans-serif;font-size:.66rem;text-decoration:underline;">
          Use OTP instead
        </button>
      </p>
    `;
    setTimeout(() => document.getElementById('iacPwEmail')?.focus(), 50);
  }

  // Expose render helpers to global scope (called from inline onclick)
  window.renderPasswordStep = function () { renderPasswordStep(); };
  window.renderOtpStep1     = function () { renderOtpStep1(); };

  window.iacSignInWithPassword = async function () {
    const email    = document.getElementById('iacPwEmail')?.value.trim() || '';
    const password = document.getElementById('iacPwPassword')?.value || '';
    const msg      = document.getElementById('iacPwMsg');
    const btn      = document.getElementById('iacPwSignInBtn');

    if (!email || !/\S+@\S+\.\S+/.test(email)) {
      if (msg) { msg.style.color = '#e06060'; msg.textContent = 'Please enter a valid email address.'; }
      return;
    }
    if (!password) {
      if (msg) { msg.style.color = '#e06060'; msg.textContent = 'Please enter your password.'; }
      return;
    }

    const sb = getSB();
    if (!sb) { if (msg) { msg.style.color = '#e06060'; msg.textContent = 'Auth not available.'; } return; }

    if (btn) { btn.disabled = true; btn.textContent = 'Signing in…'; }
    if (msg) { msg.textContent = ''; }

    try {
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;

      currentUser = data.user;
      await fetchProfile();
      updateNav();

      const box = document.getElementById('iacAuthBox');
      if (box) {
        box.innerHTML = `
          <div style="text-align:center;padding:2rem 1rem;">
            <div style="font-size:2.5rem;margin-bottom:1rem;">✓</div>
            <h3 style="font-family:'Cormorant Garamond',serif;font-size:1.8rem;font-weight:300;color:#faf7f2;margin-bottom:.5rem;">
              ${currentProfile?.name ? 'Welcome, ' + currentProfile.name.split(' ')[0] + '!' : 'Signed in!'}
            </h3>
            <p style="font-size:.7rem;color:#a09080;">Redirecting…</p>
          </div>`;
      }
      setTimeout(() => removeModal('iacAuthModal'), 1200);

    } catch (e) {
      if (msg) {
        msg.style.color = '#e06060';
        msg.textContent = /invalid|credentials|wrong/i.test(e.message)
          ? 'Incorrect email or password. Try again.'
          : (e.message || 'Sign in failed. Please try again.');
      }
      if (btn) { btn.disabled = false; btn.textContent = 'Sign In →'; }
    }
  };

  window.iacForgotPassword = async function() {
    const email = document.getElementById('iacPwEmail')?.value.trim() || '';
    const msg   = document.getElementById('iacPwMsg');
    if (!email || !/\S+@\S+\.\S+/.test(email)) {
      if (msg) { msg.style.color='#e06060'; msg.textContent='Enter your email above first, then click Forgot password.'; }
      return;
    }
    const sb = getSB();
    if (!sb) return;
    if (msg) { msg.style.color='#a09080'; msg.textContent='Sending reset link…'; }
    try {
      const { error } = await sb.auth.resetPasswordForEmail(email, {
        redirectTo: 'https://inkandchai.in/account/',
      });
      if (error) throw error;
      if (msg) { msg.style.color='#6dbf6d'; msg.textContent='✓ Password reset link sent! Check your inbox (and spam folder).'; }
    } catch(e) {
      if (msg) { msg.style.color='#e06060'; msg.textContent = e.message || 'Could not send reset email. Try OTP login instead.'; }
    }
  };

  // ── Google OAuth ──────────────────────────────────────────────────────────
  window.iacSignInWithGoogle = async function () {
    const sb = getSB();
    if (!sb) return;
    try {
      const { error } = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.href,   // return to same page after Google login
          queryParams: { prompt: 'select_account' },
        },
      });
      if (error) throw error;
      // Browser will redirect to Google — no further action needed here
    } catch (e) {
      alert('Google sign-in failed: ' + (e.message || 'Please try again.'));
    }
  };

  function renderOtpStep2(email) {
    const inner = document.getElementById('iacAuthInner');
    if (!inner) return;
    inner.innerHTML = `
      <div style="font-size:.55rem;letter-spacing:.35em;text-transform:uppercase;color:#c9a84c;margin-bottom:.5rem;">Ink &amp; Chai</div>
      <h3 style="font-family:'Cormorant Garamond',serif;font-size:1.9rem;font-weight:300;color:#faf7f2;margin-bottom:.4rem;">Enter code</h3>
      <p style="font-size:.68rem;color:#a09080;margin-bottom:.3rem;line-height:1.6;">We sent a 6-digit code to</p>
      <p style="font-size:.75rem;color:#c9a84c;margin-bottom:1.8rem;font-weight:500;">${email}</p>

      <div id="iacOtpBoxes" style="display:flex;gap:.6rem;justify-content:center;margin-bottom:1.4rem;">
        ${[0,1,2,3,4,5].map(i => `
          <input id="iacOtp${i}" type="text" inputmode="numeric" maxlength="1" autocomplete="one-time-code"
            style="width:52px;height:60px;text-align:center;font-size:1.5rem;font-weight:600;
                   background:#141210;border:1px solid rgba(201,168,76,0.25);color:#f0e8d8;
                   font-family:'Montserrat',sans-serif;outline:none;border-radius:0;"
            onfocus="this.style.borderColor='rgba(201,168,76,0.7)'"
            onblur="this.style.borderColor='rgba(201,168,76,0.25)'"
            oninput="iacOtpInput(this,${i})"
            onkeydown="iacOtpKey(event,${i})"/>`
        ).join('')}
      </div>

      <button onclick="iacVerifyOtp()" id="iacOtpVerifyBtn"
        style="width:100%;padding:.95rem;background:#c9a84c;color:#0d0b08;font-family:'Montserrat',sans-serif;
               font-size:.65rem;letter-spacing:.25em;text-transform:uppercase;border:none;cursor:pointer;font-weight:600;">
        Verify →
      </button>
      <p id="iacOtpMsg" style="font-size:.7rem;color:#e06060;margin-top:.75rem;min-height:1.1em;text-align:center;"></p>
      <p style="text-align:center;margin-top:1rem;font-size:.66rem;color:#a09080;">
        Wrong email?
        <button onclick="renderOtpStep1()" style="background:none;border:none;color:#c9a84c;cursor:pointer;
          font-family:'Montserrat',sans-serif;font-size:.66rem;text-decoration:underline;margin-left:.3rem;">
          Go back
        </button>
        &nbsp;·&nbsp;
        <button id="iacOtpResendBtn" onclick="iacSendOtp(true)" style="background:none;border:none;color:#c9a84c;cursor:pointer;
          font-family:'Montserrat',sans-serif;font-size:.66rem;text-decoration:underline;">
          Resend
        </button>
      </p>
    `;
    setTimeout(() => {
      document.getElementById('iacOtp0')?.focus();
      // Start cooldown immediately — code was just sent to get here
      startOtpCooldown('iacOtpResendBtn', 'iacOtpMsg');
    }, 50);
  }

  // OTP box keyboard handling — auto-advance, backspace, paste (6-digit code).
  window.iacOtpInput = function(el, idx) {
    el.value = el.value.replace(/\D/g, '').slice(-1);
    if (el.value && idx < 5) document.getElementById('iacOtp' + (idx + 1))?.focus();
    const code = [0,1,2,3,4,5].map(i => document.getElementById('iacOtp'+i)?.value||'').join('');
    if (code.length === 6) iacVerifyOtp();
  };

  window.iacOtpKey = function(e, idx) {
    if (e.key === 'Backspace' && !e.target.value && idx > 0) {
      document.getElementById('iacOtp' + (idx - 1))?.focus();
    }
    if (e.key === 'v' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      navigator.clipboard?.readText().then(text => {
        const digits = text.replace(/\D/g,'').slice(0,6);
        digits.split('').forEach((d,i) => {
          const box = document.getElementById('iacOtp'+i);
          if (box) box.value = d;
        });
        document.getElementById('iacOtp5')?.focus();
        if (digits.length === 6) iacVerifyOtp();
      });
    }
  };

  // Track last OTP send time to enforce client-side cooldown
  let _otpLastSentAt = 0;
  const OTP_COOLDOWN_SEC = 60;

  function startOtpCooldown(btnId, msgId) {
    const end = Date.now() + OTP_COOLDOWN_SEC * 1000;
    const tick = () => {
      const btn = document.getElementById(btnId);
      const msg = document.getElementById(msgId);
      const secsLeft = Math.ceil((end - Date.now()) / 1000);
      if (secsLeft <= 0) {
        if (btn) { btn.disabled = false; btn.textContent = btnId === 'iacOtpSendBtn' ? 'Send Code →' : 'Resend'; }
        if (msg && msg.dataset.cooldown) { msg.textContent = ''; delete msg.dataset.cooldown; }
        return;
      }
      if (btn) { btn.disabled = true; btn.textContent = `Wait ${secsLeft}s`; }
      if (msg) { msg.dataset.cooldown = '1'; msg.style.color = '#a09080'; msg.textContent = `Code sent — check your inbox. You can resend in ${secsLeft}s.`; }
      setTimeout(tick, 1000);
    };
    tick();
  }

  window.iacSendOtp = async function(resend = false) {
    const emailEl = resend ? null : document.getElementById('iacOtpEmail');
    const email   = resend ? _otpEmail : (emailEl?.value.trim() || '');
    const msg     = document.getElementById('iacOtpMsg');
    const btn     = document.getElementById(resend ? 'iacOtpResendBtn' : 'iacOtpSendBtn');

    if (!email || !/\S+@\S+\.\S+/.test(email)) {
      if (msg) { msg.style.color='#e06060'; msg.textContent='Please enter a valid email address.'; }
      return;
    }

    // Client-side cooldown — prevent spam clicking
    const secsSinceLast = (Date.now() - _otpLastSentAt) / 1000;
    if (secsSinceLast < OTP_COOLDOWN_SEC) {
      const wait = Math.ceil(OTP_COOLDOWN_SEC - secsSinceLast);
      if (msg) { msg.style.color='#e06060'; msg.textContent=`Please wait ${wait}s before requesting another code.`; }
      return;
    }

    const sb = getSB();
    if (!sb) { if (msg) { msg.style.color='#e06060'; msg.textContent='Auth not available.'; } return; }

    if (btn) { btn.disabled=true; btn.textContent='Sending…'; }
    if (msg) { msg.style.color='#a09080'; msg.textContent=''; }

    try {
      const { error } = await sb.auth.signInWithOtp({
        email,
        options: { shouldCreateUser: true },
      });
      if (error) throw error;

      _otpEmail = email;
      _otpLastSentAt = Date.now();

      if (!resend) {
        renderOtpStep2(email); // step 2 render starts its own cooldown on Resend
      } else {
        // Clear boxes and start cooldown on resend button
        [0,1,2,3,4,5].forEach(i => { const b = document.getElementById('iacOtp'+i); if(b) b.value=''; });
        document.getElementById('iacOtp0')?.focus();
        startOtpCooldown('iacOtpResendBtn', 'iacOtpMsg');
      }
    } catch(e) {
      const isRateLimit = /rate.limit|too.many|wait/i.test(e.message || '');
      if (msg) {
        msg.style.color='#e06060';
        msg.textContent = isRateLimit
          ? 'Too many attempts. Please wait a minute before trying again.'
          : (e.message || 'Could not send code. Try again.');
      }
      if (btn) { btn.disabled=false; btn.textContent = resend ? 'Resend' : 'Send Code →'; }
    }
  };

  window.iacVerifyOtp = async function() {
    const code = [0,1,2,3,4,5].map(i => document.getElementById('iacOtp'+i)?.value||'').join('');
    const msg  = document.getElementById('iacOtpMsg');
    const btn  = document.getElementById('iacOtpVerifyBtn');

    if (code.length < 6) {
      if (msg) { msg.style.color='#e06060'; msg.textContent='Please enter all 6 digits.'; }
      return;
    }

    const sb = getSB();
    if (!sb || !_otpEmail) return;

    if (btn) { btn.disabled=true; btn.textContent='Verifying…'; }
    if (msg) { msg.textContent=''; }

    try {
      const { data, error } = await sb.auth.verifyOtp({
        email: _otpEmail,
        token: code,
        type: 'email',
      });
      if (error) throw error;

      currentUser = data.user;
      await fetchProfile();
      updateNav();

      // Success animation
      const box = document.getElementById('iacAuthBox');
      if (box) {
        box.innerHTML = `
          <div style="text-align:center;padding:2rem 1rem;">
            <div style="font-size:2.5rem;margin-bottom:1rem;">✓</div>
            <h3 style="font-family:'Cormorant Garamond',serif;font-size:1.8rem;font-weight:300;color:#faf7f2;margin-bottom:.5rem;">
              ${currentProfile?.name ? 'Welcome, ' + currentProfile.name.split(' ')[0] + '!' : 'Signed in!'}
            </h3>
            <p style="font-size:.7rem;color:#a09080;">Redirecting…</p>
          </div>`;
      }
      setTimeout(() => removeModal('iacAuthModal'), 1200);

    } catch(e) {
      const isExpired = /expired|invalid/i.test(e.message || '');
      if (msg) {
        msg.style.color='#e06060';
        msg.textContent = isExpired ? 'Code expired or invalid. Request a new one.' : (e.message || 'Verification failed.');
      }
      if (btn) { btn.disabled=false; btn.textContent='Verify →'; }
      // Shake the boxes
      [0,1,2,3,4,5].forEach(i => {
        const b = document.getElementById('iacOtp'+i);
        if(b) { b.style.borderColor='rgba(220,80,80,0.7)'; b.value=''; }
      });
      document.getElementById('iacOtp0')?.focus();
    }
  };

  // Keep iacToggleMode as no-op for any lingering references
  window.iacToggleMode = function() {};
  window.iacSubmit     = function() {};
  window.iacResendSignupEmail = function() {};

  window.iacResendSignupEmail = async function () {
    const sb = getSB();
    const msg = document.getElementById('iacAuthMsg');
    const email = document.getElementById('iacEmail')?.value.trim();
    const password = document.getElementById('iacPassword')?.value || '';
    const name = document.getElementById('iacFullName')?.value.trim() || '';
    const phone = document.getElementById('iacPhone')?.value.trim() || '';
    if (!sb || !email) {
      if (msg) {
        msg.style.color = '#e06060';
        msg.textContent = 'Please enter your email first.';
      }
      return;
    }
    if (!password || password.length < 6) {
      if (msg) {
        msg.style.color = '#e06060';
        msg.textContent = 'Please enter your password first so we can send the secure account link.';
      }
      return;
    }
    if (msg) {
      msg.style.color = '#a09080';
      msg.textContent = 'Sending confirmation email again...';
    }
    let error = null;
    let message = 'Confirmation email sent again. Please check inbox and spam.';
    try {
      const res = await fetch('/.netlify/functions/signup-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          password,
          name,
          phone,
          redirectTo: `${window.location.origin}/`,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Could not resend confirmation email.');
      message = json.message || message;
    } catch (e) {
      error = e;
    }
    if (msg) {
      if (error) {
        msg.style.color = '#e06060';
        msg.textContent = error.message || 'Could not resend confirmation email.';
      } else {
        msg.style.color = '#6dbf6d';
        msg.textContent = message;
      }
    }
  };

  // ─────────────────────────────────────────────────────────────────────────
  // ACCOUNT MODAL (Profile + Order History)
  // ─────────────────────────────────────────────────────────────────────────
  function openAccountModal() {
    removeModal('iacAccountModal');
    const modal = document.createElement('div');
    modal.id = 'iacAccountModal';
    modal.style.cssText = `
      position:fixed;inset:0;background:rgba(13,11,8,0.94);backdrop-filter:blur(10px);
      display:flex;align-items:flex-start;justify-content:center;z-index:10010;overflow-y:auto;
      padding:4rem 1rem;
    `;
    const email   = currentUser?.email || '';
    const name    = currentProfile?.name    || '';
    const phone   = currentProfile?.phone   || '';
    const addr    = currentProfile?.address || '';
    const pincode = currentProfile?.pincode || '';
    const city    = currentProfile?.city    || '';
    const state   = currentProfile?.state   || '';

    modal.innerHTML = `
      <div style="
        background:#1c1916;border:1px solid rgba(201,168,76,0.22);
        width:min(600px,96vw);padding:2.6rem;position:relative;
      ">
        <button onclick="document.getElementById('iacAccountModal').remove()"
          style="position:absolute;top:1rem;right:1.2rem;background:none;border:none;
                 color:#a09080;font-size:1.3rem;cursor:pointer;">✕</button>

        <div style="font-size:0.58rem;letter-spacing:0.35em;text-transform:uppercase;color:#c9a84c;margin-bottom:0.5rem;">
          My Account
        </div>
        <h3 style="font-family:'Cormorant Garamond',serif;font-size:1.9rem;font-weight:300;
               color:#faf7f2;margin-bottom:2rem;">
          ${name || email}
        </h3>

        <!-- Tabs -->
        <div style="display:flex;gap:0;border-bottom:1px solid rgba(201,168,76,0.18);margin-bottom:2rem;flex-wrap:wrap;">
          ${acctTab('acct-profile-tab',  'Profile',      true)}
          ${acctTab('acct-orders-tab',   'My Orders',    false)}
          ${acctTab('acct-addrs-tab',    'My Addresses', false)}
        </div>

        <!-- Profile panel -->
        <div id="acct-profile-panel">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:1rem;">
            <div style="grid-column:span 2">
              ${acctField('acct-name',    'text',  'Full Name',         name)}
            </div>
            ${acctField('acct-phone',   'tel',   'Phone Number',      phone)}
            ${acctField('acct-email',   'email', 'Email',             email, true)}
            <div style="grid-column:span 2">
              ${acctField('acct-address','text',  'House / Street / Locality', addr)}
            </div>
            <div>
              ${acctField('acct-pin',  'text', 'Pincode', pincode)}
            </div>
            <div>
              ${acctField('acct-city', 'text', 'City',    city)}
            </div>
            <div style="grid-column:span 2">
              ${acctField('acct-state','text', 'State',   state)}
            </div>
          </div>
          <button onclick="iacSaveProfile()"
            style="margin-top:1.2rem;font-family:'Montserrat',sans-serif;font-size:0.62rem;
                   letter-spacing:0.22em;text-transform:uppercase;padding:0.85rem 2rem;
                   background:#c9a84c;color:#0d0b08;border:none;cursor:pointer;font-weight:500;">
            Save Details →
          </button>
          <p id="acct-profile-msg" style="font-size:0.7rem;margin-top:0.8rem;min-height:1.2em;"></p>
          <div style="margin-top:2rem;padding-top:1.5rem;border-top:1px solid rgba(201,168,76,0.12);">
            <button onclick="iacSignOut()"
              style="font-family:'Montserrat',sans-serif;font-size:0.58rem;letter-spacing:0.2em;
                     text-transform:uppercase;padding:0.65rem 1.4rem;border:1px solid rgba(160,144,128,0.3);
                     color:#a09080;background:transparent;cursor:pointer;">
              Sign Out
            </button>
          </div>
        </div>

        <!-- Orders panel -->
        <div id="acct-orders-panel" style="display:none;">
          <div id="acct-orders-content">
            <p style="color:#a09080;font-size:0.78rem;">Loading your orders…</p>
          </div>
        </div>

        <!-- Addresses panel -->
        <div id="acct-addrs-panel" style="display:none;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1.2rem;flex-wrap:wrap;gap:0.6rem;">
            <p style="font-size:0.72rem;color:#a09080;line-height:1.6;margin:0;max-width:380px;">
              Saved delivery addresses. They auto-populate at checkout so you never re-type.
            </p>
            <button onclick="iacOpenAddrForm()" style="font-family:'Montserrat',sans-serif;font-size:0.6rem;letter-spacing:0.16em;text-transform:uppercase;padding:0.55rem 1.1rem;background:#c9a84c;color:#0d0b08;border:none;cursor:pointer;font-weight:500;">+ Add address</button>
          </div>
          <div id="acct-addrs-list">
            <p style="color:#a09080;font-size:0.78rem;">Loading your addresses…</p>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
  }

  function acctTab(id, label, active) {
    return `
      <button id="${id}" onclick="iacSwitchTab('${id}')"
        style="font-family:'Montserrat',sans-serif;font-size:0.62rem;letter-spacing:0.18em;
               text-transform:uppercase;padding:0.5rem 1.4rem 0.8rem;cursor:pointer;
               border:none;border-bottom:2px solid ${active ? '#c9a84c' : 'transparent'};
               color:${active ? '#c9a84c' : '#a09080'};background:none;margin-bottom:-1px;
               transition:all 0.2s;">${label}</button>`;
  }

  function acctField(id, type, label, value, disabled = false) {
    return `
      <div>
        <label for="${id}" style="display:block;font-size:0.58rem;letter-spacing:0.18em;
               text-transform:uppercase;color:#a09080;margin-bottom:0.4rem;">${label}</label>
        <input id="${id}" type="${type}" value="${escHtmlAttr(value)}" ${disabled ? 'disabled' : ''}
          style="width:100%;background:${disabled ? '#111' : '#141210'};border:1px solid rgba(201,168,76,0.18);
                 color:${disabled ? '#7a6330' : '#f0e8d8'};padding:0.7rem 1rem;
                 font-family:'Montserrat',sans-serif;font-size:0.78rem;outline:none;"
          onfocus="this.style.borderColor='rgba(201,168,76,0.5)'"
          onblur="this.style.borderColor='rgba(201,168,76,0.18)'"/>
      </div>`;
  }

  window.iacSwitchTab = function (tabId) {
    document.querySelectorAll('#iacAccountModal button[id^="acct-"]').forEach(b => {
      b.style.borderBottomColor = 'transparent';
      b.style.color = '#a09080';
    });
    const tab = document.getElementById(tabId);
    if (tab) { tab.style.borderBottomColor = '#c9a84c'; tab.style.color = '#c9a84c'; }

    document.getElementById('acct-profile-panel').style.display = tabId === 'acct-profile-tab' ? '' : 'none';
    document.getElementById('acct-orders-panel').style.display  = tabId === 'acct-orders-tab'  ? '' : 'none';
    const addrsPanel = document.getElementById('acct-addrs-panel');
    if (addrsPanel) addrsPanel.style.display = tabId === 'acct-addrs-tab' ? '' : 'none';

    if (tabId === 'acct-orders-tab') loadMyOrders();
    if (tabId === 'acct-addrs-tab')  loadMyAddresses();
  };

  // ── Address book (multi-address per user) ─────────────────────────────────
  async function loadMyAddresses() {
    const sb = getSB();
    const list = document.getElementById('acct-addrs-list');
    if (!sb || !currentUser || !list) return;
    try {
      const { data, error } = await sb
        .from('customer_addresses')
        .select('*')
        .order('last_used_at', { ascending: false });
      if (error) {
        list.innerHTML = `<p style="color:#c97a7a;font-size:0.74rem;line-height:1.6;">Couldn't load addresses: ${escAcct(error.message)}<br/><br/><small style="color:#a09080;">Run the customer_addresses.sql migration in Supabase if you haven't yet.</small></p>`;
        return;
      }
      renderMyAddresses(data || []);
    } catch(e) {
      list.innerHTML = `<p style="color:#c97a7a;font-size:0.74rem;">Error: ${escAcct(e.message)}</p>`;
    }
  }

  function escAcct(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

  function renderMyAddresses(addrs) {
    const list = document.getElementById('acct-addrs-list');
    if (!list) return;
    if (!addrs.length) {
      list.innerHTML = `
        <div style="text-align:center;padding:2rem 1rem;border:1px dashed rgba(201,168,76,0.22);">
          <p style="color:#a09080;font-size:0.85rem;margin-bottom:0.6rem;">No saved addresses yet.</p>
          <p style="color:#7a6330;font-size:0.7rem;line-height:1.6;">Place an order and your delivery address will be saved automatically — or click <strong style="color:#c9a84c;">+ Add address</strong> above to add one now.</p>
        </div>`;
      return;
    }
    list.innerHTML = addrs.map((a, i) => {
      const label = a.label || (a.is_default ? 'Default' : `Address ${i + 1}`);
      const cityLine = [a.city, a.state].filter(Boolean).join(', ');
      return `
        <div style="border:1px solid rgba(201,168,76,0.22);background:#241b13;padding:1rem 1.2rem;margin-bottom:0.8rem;position:relative;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:0.5rem;margin-bottom:0.4rem;">
            <strong style="font-size:0.74rem;color:#c9a84c;font-weight:500;letter-spacing:0.06em;">${escAcct(label)}${a.is_default ? ' · default' : ''}</strong>
            <div style="display:flex;gap:0.4rem;">
              ${!a.is_default ? `<button onclick="iacSetDefaultAddress('${escAcct(a.id)}')" title="Set as default" style="background:transparent;border:1px solid rgba(201,168,76,0.3);color:#c9a84c;cursor:pointer;font-size:0.55rem;letter-spacing:0.14em;text-transform:uppercase;padding:0.3rem 0.6rem;">Set default</button>` : ''}
              <button onclick="iacDeleteAddress('${escAcct(a.id)}')" title="Delete" style="background:transparent;border:1px solid rgba(224,80,80,0.3);color:#e06060;cursor:pointer;font-size:0.55rem;letter-spacing:0.14em;text-transform:uppercase;padding:0.3rem 0.6rem;">Delete</button>
            </div>
          </div>
          <div style="font-size:0.82rem;color:#faf7f2;font-weight:500;">${escAcct(a.name)}</div>
          <div style="font-size:0.72rem;color:#a09080;line-height:1.7;margin-top:0.2rem;">
            ${escAcct(a.address)}<br/>
            ${escAcct(cityLine)} ${escAcct(a.pincode||'')}<br/>
            ${a.phone ? `📞 ${escAcct(a.phone)}` : ''}
          </div>
        </div>`;
    }).join('');
  }

  window.iacDeleteAddress = async function(id) {
    if (!confirm('Delete this saved address?')) return;
    const sb = getSB();
    if (!sb) return;
    const { error } = await sb.from('customer_addresses').delete().eq('id', id);
    if (error) { alert('Delete failed: ' + error.message); return; }
    loadMyAddresses();
  };

  window.iacSetDefaultAddress = async function(id) {
    const sb = getSB();
    if (!sb || !currentUser) return;
    // Clear any existing default for this user, then set the new one
    await sb.from('customer_addresses').update({ is_default: false }).eq('user_id', currentUser.id);
    await sb.from('customer_addresses').update({ is_default: true }).eq('id', id);
    loadMyAddresses();
  };

  window.iacOpenAddrForm = function() {
    const list = document.getElementById('acct-addrs-list');
    if (!list) return;
    // Insert a simple inline form at the top
    if (document.getElementById('iacAddrAddForm')) {
      document.getElementById('iacAddrAddForm').scrollIntoView({ behavior:'smooth' });
      return;
    }
    const form = document.createElement('div');
    form.id = 'iacAddrAddForm';
    form.style.cssText = 'border:1px solid #c9a84c;background:#1c1916;padding:1.2rem;margin-bottom:1rem;';
    form.innerHTML = `
      <strong style="display:block;font-size:0.7rem;color:#c9a84c;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:0.9rem;">Add a new address</strong>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.7rem;">
        <input id="newaddr-label" placeholder="Label (Home / Office / Mom's)" style="grid-column:span 2;background:#241b13;border:1px solid rgba(201,168,76,0.2);color:#faf7f2;padding:0.65rem 0.85rem;font-size:0.78rem;"/>
        <input id="newaddr-name" placeholder="Full name *" required style="background:#241b13;border:1px solid rgba(201,168,76,0.2);color:#faf7f2;padding:0.65rem 0.85rem;font-size:0.78rem;"/>
        <input id="newaddr-phone" placeholder="Phone (10 digits)" style="background:#241b13;border:1px solid rgba(201,168,76,0.2);color:#faf7f2;padding:0.65rem 0.85rem;font-size:0.78rem;"/>
        <input id="newaddr-address" placeholder="House / Street / Locality *" required style="grid-column:span 2;background:#241b13;border:1px solid rgba(201,168,76,0.2);color:#faf7f2;padding:0.65rem 0.85rem;font-size:0.78rem;"/>
        <input id="newaddr-pin" placeholder="Pincode" style="background:#241b13;border:1px solid rgba(201,168,76,0.2);color:#faf7f2;padding:0.65rem 0.85rem;font-size:0.78rem;"/>
        <input id="newaddr-city" placeholder="City" style="background:#241b13;border:1px solid rgba(201,168,76,0.2);color:#faf7f2;padding:0.65rem 0.85rem;font-size:0.78rem;"/>
        <input id="newaddr-state" placeholder="State" style="grid-column:span 2;background:#241b13;border:1px solid rgba(201,168,76,0.2);color:#faf7f2;padding:0.65rem 0.85rem;font-size:0.78rem;"/>
      </div>
      <div style="display:flex;gap:0.6rem;margin-top:1rem;">
        <button onclick="iacSubmitNewAddr()" style="background:#c9a84c;color:#0d0b08;border:none;padding:0.65rem 1.4rem;font-size:0.6rem;letter-spacing:0.18em;text-transform:uppercase;cursor:pointer;font-weight:500;">Save address</button>
        <button onclick="document.getElementById('iacAddrAddForm').remove()" style="background:transparent;border:1px solid rgba(160,144,128,0.3);color:#a09080;padding:0.65rem 1.4rem;font-size:0.6rem;letter-spacing:0.18em;text-transform:uppercase;cursor:pointer;">Cancel</button>
      </div>
      <p id="iacAddrAddMsg" style="font-size:0.7rem;margin-top:0.6rem;min-height:1.2em;"></p>
    `;
    list.insertBefore(form, list.firstChild);
    document.getElementById('newaddr-name').focus();
  };

  window.iacSubmitNewAddr = async function() {
    const sb = getSB();
    if (!sb || !currentUser) return;
    const get = id => document.getElementById(id)?.value.trim() || '';
    const name    = get('newaddr-name');
    const address = get('newaddr-address');
    const msg     = document.getElementById('iacAddrAddMsg');
    if (!name || !address) {
      if (msg) { msg.textContent = 'Name and address are required.'; msg.style.color = '#c97a7a'; }
      return;
    }
    const payload = {
      user_id: currentUser.id,
      label:   get('newaddr-label') || null,
      name,
      phone:   get('newaddr-phone') || null,
      address,
      pincode: get('newaddr-pin')   || null,
      city:    get('newaddr-city')  || null,
      state:   get('newaddr-state') || null,
    };
    const { error } = await sb.from('customer_addresses').insert(payload);
    if (error) {
      if (msg) { msg.textContent = 'Save failed: ' + error.message; msg.style.color = '#c97a7a'; }
      return;
    }
    if (msg) { msg.textContent = 'Saved ✓'; msg.style.color = '#5d9b55'; }
    setTimeout(() => {
      document.getElementById('iacAddrAddForm')?.remove();
      loadMyAddresses();
    }, 700);
  };

  window.iacSaveProfile = async function () {
    const sb = getSB();
    if (!sb || !currentUser) return;

    const name    = document.getElementById('acct-name')?.value.trim()    || '';
    const phone   = document.getElementById('acct-phone')?.value.trim()   || '';
    const address = document.getElementById('acct-address')?.value.trim() || '';
    const pincode = document.getElementById('acct-pin')?.value.trim()     || '';
    const city    = document.getElementById('acct-city')?.value.trim()    || '';
    const state   = document.getElementById('acct-state')?.value.trim()   || '';
    const msg     = document.getElementById('acct-profile-msg');

    const { error } = await sb.from('profiles').upsert({
      id: currentUser.id, name, phone, address, pincode, city, state,
      updated_at: new Date().toISOString(),
    });

    if (error) {
      msg.style.color = '#e06060';
      msg.textContent = 'Could not save: ' + error.message;
    } else {
      currentProfile = { ...currentProfile, name, phone, address, pincode, city, state };
      // Update session + localStorage so checkout page can read it
      try {
        sessionStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(currentProfile));
        // Write to localStorage as checkout's fallback (works across tabs)
        localStorage.setItem('iac_saved_address', JSON.stringify({
          name, phone, addr: address, address, pincode, city, state,
          email: currentUser?.email || '',
        }));
      } catch(e) {}
      // Update checkout autofill immediately after save
      window.IAC?.prefillCheckout?.();
      msg.style.color = '#6dbf6d';
      msg.textContent = '✓ Details saved!';
      updateNav();
      setTimeout(() => { if (msg) msg.textContent = ''; }, 3000);
    }
  };

  window.iacSignOut = async function () {
    const sb = getSB();
    if (sb) await sb.auth.signOut();
    try { sessionStorage.removeItem(PROFILE_CACHE_KEY); sessionStorage.removeItem(ORDERS_CACHE_KEY); } catch(e) {}
    currentUser = null;
    currentProfile = null;
    removeModal('iacAccountModal');
    updateNav();
    if (window.showToast) showToast('Signed out.');
  };

  // ── My Orders (loads orders via Netlify function to bypass RLS) ──────────
  const ORDERS_CACHE_KEY = 'iac_orders_cache';
  const ORDERS_CACHE_TTL = 60_000; // 60 seconds

  // ── Demo mode (for recording the return-flow video) ──────────────────────
  // Activate by visiting any page with ?demo_returns=1 — persisted in sessionStorage
  // so it survives sign-in redirects. Deactivate with ?demo_returns=0.
  function isDemoMode() {
    try {
      const p = new URLSearchParams(location.search);
      if (p.get('demo_returns') === '1') { sessionStorage.setItem('iac_demo_returns', '1'); }
      if (p.get('demo_returns') === '0') { sessionStorage.removeItem('iac_demo_returns'); }
      return sessionStorage.getItem('iac_demo_returns') === '1';
    } catch { return false; }
  }
  function makeDemoOrder() {
    const now = Date.now();
    const deliveredAt = new Date(now - 24 * 60 * 60 * 1000).toISOString(); // delivered 1 day ago
    const createdAt   = new Date(now - 6 * 24 * 60 * 60 * 1000).toISOString();
    return {
      id: 'demo-order-1',
      razorpay_order_id: 'IC-DEMO-RETURN',
      created_at: createdAt,
      delivered_at: deliveredAt,
      status: 'delivered',
      amount_paise: 32900,
      customer_name:    currentUser?.user_metadata?.full_name || 'Demo Customer',
      customer_phone:   currentUser?.phone || currentUser?.user_metadata?.phone || '',
      customer_email:   currentUser?.email || '',
      customer_address: 'Your delivery address',
      tracking_id:      'DEMO123456789',
      courier_name:     'Delhivery',
      tracking_url:     'https://www.delhivery.com',
      cart_items: [
        { title: 'The Divorce by Freida McFadden', qty: 1, price: 329, img: '/images/the-divorce-freida-mcfadden.webp' },
      ],
    };
  }

  async function loadMyOrders() {
    const container = document.getElementById('acct-orders-content');
    if (!container) return;
    const sb = getSB();
    if (!sb || !currentUser) {
      container.innerHTML = '<p style="color:#a09080;font-size:0.78rem;">Please sign in to view your orders.</p>';
      return;
    }

    // ── DEMO MODE — inject fake delivered order for video recording ────────
    if (isDemoMode()) {
      const banner = `
        <div style="background:linear-gradient(135deg,#1a1208,#241b13);border:1px solid #c9a84c;
                    padding:0.7rem 1rem;margin-bottom:1rem;font-size:0.68rem;color:#c9a84c;
                    letter-spacing:0.08em;border-radius:4px;display:flex;align-items:center;justify-content:space-between;gap:0.8rem;">
          <span>🎬 Demo mode active — fake delivered order shown for video recording</span>
          <a href="?demo_returns=0" style="color:#e06060;text-decoration:none;font-size:0.6rem;
                                           border:1px solid rgba(224,96,96,0.4);padding:0.25rem 0.6rem;">Exit demo</a>
        </div>`;
      container.innerHTML = banner + '<div id="demo-orders-list"></div>';
      const listEl = document.getElementById('demo-orders-list');
      renderOrders(listEl, [makeDemoOrder()]);
      return;
    }

    // Show cached orders instantly while fetching fresh data
    let orders = [];
    try {
      const cached = JSON.parse(sessionStorage.getItem(ORDERS_CACHE_KEY) || 'null');
      if (cached && cached.uid === currentUser.id && Date.now() - cached.ts < ORDERS_CACHE_TTL) {
        orders = cached.orders;
        // Render immediately from cache — still fetches fresh in background
        renderOrders(container, orders);
      }
    } catch(e) {}

    if (!orders.length) {
      container.innerHTML = `
        <div style="text-align:center;padding:2rem;">
          <div style="font-size:1.5rem;margin-bottom:0.8rem;opacity:0.5;">⟳</div>
          <p style="color:#a09080;font-size:0.75rem;letter-spacing:0.08em;">Loading orders…</p>
        </div>`;
    }

    // Get current access token to pass to the function
    const { data: { session } } = await sb.auth.getSession();
    const token = session?.access_token || '';

    try {
      const res = await fetch(
        `/.netlify/functions/get-my-orders`,
        { headers: { 'Authorization': `Bearer ${token}` } }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load orders');
      orders = json.orders || [];
      // Cache for next open
      try { sessionStorage.setItem(ORDERS_CACHE_KEY, JSON.stringify({ uid: currentUser.id, ts: Date.now(), orders })); } catch(e) {}
    } catch (err) {
      if (!orders.length) {
        container.innerHTML = `<p style="color:#e06060;font-size:0.78rem;">Could not load orders: ${err.message}</p>`;
      }
      return;
    }

    renderOrders(container, orders);
  }

  function isNimbusInTransit(order) {
    const status = String(order?.status || '').toLowerCase();
    if (['out_for_delivery','delivered','rto','undelivered','lost','cancelled','refunded','refund_pending'].includes(status)) return false;
    const raw = String(order?.last_nimbuspost_status || '').toLowerCase().trim();
    return /^(?:in[ -]?transit|reached (?:at|nearest|destination) hub|in sorting centre|sorting|spd)$/.test(raw);
  }

  // Browser-side twin of MOVED_RE in netlify/functions/utils/nimbuspost-track.js
  // (no module system here, hence the copy). Keep them in step: if this one is
  // laxer the Cancel button shows and then cancel-order refuses it.
  // "picked" — unanchored to "picked up" — is the status NimbusPost really
  // sends first, and its absence here is half of why a picked-up parcel still
  // offered a Cancel button.
  //
  // last_courier_status is the courier's own word for bookings that send no
  // scans (iThink, Amazon Shipping...). Twin of pickupState() in
  // netlify/functions/utils/pickup-live.js: anything that is not a "waiting"
  // phrase, a cancellation or an error counts as moved. Without it a parcel
  // Amazon had delivered still showed Cancel (IC-20260919-IUPN2).
  const COURIER_WAITING = new Set(['manifested', 'not picked', 'not picked up', 'pickup pending', 'pending pickup',
    'pickup scheduled', 'pickup not done', 'pickup rescheduled', 'pickup exception', 'pickup failed', 'booked',
    'awb assigned', 'awb generated', 'ready to ship', 'new', 'open', 'data received', 'shipment booked',
    'order placed', 'awaiting pickup', 'manifest generated', 'pickup generated', 'out for pickup']);
  function courierSaysMoved(raw) {
    const s = String(raw || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s || /not found|invalid|no data|no record|error|unauthori[sz]ed|lookup failed/.test(s)) return false;
    if (/cancel/.test(s) && !/rto|return/.test(s)) return false;
    return !COURIER_WAITING.has(s);
  }

  function shipmentHasMoved(order) {
    if (order?.shipment_moved_at || order?.delivered_at || isNimbusInTransit(order)) return true;
    if (courierSaysMoved(order?.last_courier_status)) return true;
    const raw = String(order?.last_nimbuspost_status || '').toLowerCase().trim();
    return /^(?:picked|pickup done|shipped|dispatched|out[ _-]?for[ _-]?delivery|ofd|delivered|rto|return to origin|undelivered|ndr|delivery (?:failed|attempt failed|exception)|lost)/.test(raw);
  }

  /**
   * "I ordered but nothing is here."
   *
   * Orders are matched on the email or phone given at CHECKOUT, and customers
   * regularly sign in afterwards with a different address — a Google account, a
   * work address — so a delivered order shows up as no orders at all. This lets
   * them claim it themselves, proving ownership exactly the way /track/ does:
   * the order ID plus the email or phone that is on the order.
   */
  function linkOrderFormHtml(open) {
    return `
      <div style="margin-top:1.5rem;border-top:1px solid rgba(201,168,76,0.15);padding-top:1.2rem;">
        <button type="button" id="link-order-toggle"
          style="background:none;border:0;color:#c9a84c;font-size:0.7rem;letter-spacing:0.06em;
                 cursor:pointer;padding:0;text-decoration:underline;">
          Ordered with a different email or phone?
        </button>
        <div id="link-order-panel" style="display:${open ? 'block' : 'none'};margin-top:0.9rem;text-align:left;
                    max-width:320px;margin-left:auto;margin-right:auto;">
          <p style="color:#7d6d5b;font-size:0.68rem;line-height:1.7;margin:0 0 0.7rem;">
            Enter the order ID and the email or phone you used at checkout, and we'll add it to this account.
          </p>
          <input id="link-order-id" type="text" placeholder="Order ID, or its last 5 characters" autocomplete="off"
            style="width:100%;box-sizing:border-box;padding:0.55rem 0.7rem;margin-bottom:0.5rem;background:rgba(0,0,0,0.25);
                   border:1px solid rgba(201,168,76,0.25);color:#f0e8d8;font-size:0.75rem;" />
          <input id="link-order-proof" type="text" placeholder="Email or phone used at checkout" autocomplete="off"
            style="width:100%;box-sizing:border-box;padding:0.55rem 0.7rem;margin-bottom:0.6rem;background:rgba(0,0,0,0.25);
                   border:1px solid rgba(201,168,76,0.25);color:#f0e8d8;font-size:0.75rem;" />
          <button type="button" id="link-order-submit"
            style="width:100%;padding:0.55rem;background:#c9a84c;border:0;color:#1a1208;font-size:0.72rem;
                   letter-spacing:0.08em;cursor:pointer;">LINK THIS ORDER</button>
          <p id="link-order-msg" style="font-size:0.68rem;line-height:1.6;margin:0.6rem 0 0;"></p>
        </div>
      </div>`;
  }

  function wireLinkOrderForm(container) {
    const toggle = container.querySelector('#link-order-toggle');
    const panel  = container.querySelector('#link-order-panel');
    const submit = container.querySelector('#link-order-submit');
    if (!toggle || !panel || !submit) return;

    toggle.addEventListener('click', () => {
      panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
      if (panel.style.display === 'block') container.querySelector('#link-order-id')?.focus();
    });

    submit.addEventListener('click', async () => {
      const msg     = container.querySelector('#link-order-msg');
      const orderId = (container.querySelector('#link-order-id')?.value || '').trim();
      const proof   = (container.querySelector('#link-order-proof')?.value || '').trim();
      const say = (text, ok) => { if (msg) { msg.textContent = text; msg.style.color = ok ? '#8fbf7a' : '#e06060'; } };

      if (!orderId || !proof) return say('Both the order ID and your email or phone are needed.', false);

      submit.disabled = true;
      const original = submit.textContent;
      submit.textContent = 'LINKING…';
      try {
        const sb = getSB();
        const { data: { session } } = await sb.auth.getSession();
        const res = await fetch('/.netlify/functions/link-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session?.access_token || ''}` },
          body: JSON.stringify({ order_id: orderId, proof }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { say(data.error || `Could not link that order (HTTP ${res.status}).`, false); return; }
        say(data.already_linked ? 'That order is already on this account.' : (data.message || 'Order linked.'), true);
        // The cached list is now stale by definition.
        try { sessionStorage.removeItem(ORDERS_CACHE_KEY); } catch (e) {}
        setTimeout(loadMyOrders, 900);
      } catch (err) {
        say(err.message || 'Could not reach the server. Try again.', false);
      } finally {
        submit.disabled = false;
        submit.textContent = original;
      }
    });
  }

  // ── "Good to know" — why an order can take a few days ─────────────────────
  //
  // A copy of orderFactsHtml() in public/js/checkout.js. checkout.js is global
  // and this file is inside an IIFE, so the two names never collide — but the
  // WORDS have to stay in step, along with the WhatsApp bot's HOW WE SOURCE
  // BOOKS block and /refund-policy/. Four places tell a customer the same
  // things about sourcing; if they disagree, one of them is lying.
  //
  // The confirmation screen catches them at the happy moment. This one catches
  // them five days later, which is when they are actually anxious and when
  // "you're a scam" gets typed — so it is shown only while something is still
  // on its way, never under a list of delivered orders.
  const FACTS_LIVE_EXCLUDED = ['delivered', 'cancelled', 'refunded', 'partially_refunded',
                               'refund_pending', 'refund_failed', 'rto', 'lost'];

  function ordersStillInFlight(orders) {
    return (orders || []).some(o => !FACTS_LIVE_EXCLUDED.includes(String(o.status || '').toLowerCase()));
  }

  function orderFactsHtml() {
    const item = 'font-size:0.66rem;color:#a09080;line-height:1.8;margin:0 0 0.55rem;';
    return `
      <div style="background:#141210;border:1px solid rgba(201,168,76,0.16);
                  padding:1.1rem 1.4rem;margin:1.6rem 0 0;text-align:left;">
        <p style="font-size:0.58rem;color:#7a6330;letter-spacing:0.18em;text-transform:uppercase;margin:0 0 0.8rem;">
          Good to know
        </p>
        <p style="${item}">
          📚 Many of our titles are arranged from publishers <strong style="color:#c9a84c;">on demand</strong>,
          so a book sometimes has to reach our shelf before it can ship. We'll message you the moment it's dispatched.
        </p>
        <p style="${item}">
          ⏳ If a title is slow to source we try several suppliers — that can add
          <strong style="color:#f0e8d8;">up to about 7 days</strong> before dispatch.
        </p>
        <p style="${item}">
          💚 You can't lose money here. If we still can't arrange it, your order is cancelled
          <strong style="color:#f0e8d8;">automatically within 10 days</strong> and a prepaid order is refunded
          <strong style="color:#f0e8d8;">in full, automatically</strong>, to the same account you paid from.
          Nothing to email, nothing to chase.
        </p>
        <p style="${item}">
          📦 Damaged or wrong book? We replace it. A book missing from your parcel? We send it in the next
          shipment — and if we can't get it, we refund that book.
        </p>
        <p style="font-size:0.66rem;color:#8a7d68;line-height:1.8;margin:0.8rem 0 0;">
          We're a small independent bookshop, not a giant warehouse. Thank you for your patience — and for
          reading with us 💛
        </p>
      </div>`;
  }

  function renderOrders(container, data) {
    if (!data?.length) {
      // Empty here does NOT mean the customer has never ordered. Orders are
      // matched on the email or phone given at CHECKOUT, and plenty of people
      // sign in later with a different address — a Google account, a work
      // address — which leaves them staring at "No orders yet" for an order
      // that was delivered. Say so, and point at the lookup that does work.
      const email = (currentUser && currentUser.email) ? currentUser.email : '';
      container.innerHTML = `
        <div style="text-align:center;padding:3rem 1rem;">
          <div style="font-size:2.5rem;margin-bottom:1rem;opacity:0.4;">📚</div>
          <p style="color:#a09080;font-size:0.78rem;line-height:1.8;">No orders under
            ${email ? `<strong style="color:#c9a84c;">${escAcct(email)}</strong>` : 'this account'} yet.<br/>
            <a href="/" style="color:#c9a84c;">Browse books →</a>
          </p>
          <p style="color:#7d6d5b;font-size:0.7rem;line-height:1.7;margin-top:1.5rem;max-width:300px;margin-left:auto;margin-right:auto;">
            Your order is still safe — you can also look it up with your order ID at
            <a href="/track/" style="color:#c9a84c;">Track Order</a>.
          </p>
          ${linkOrderFormHtml(true)}
        </div>`;
      wireLinkOrderForm(container);
      return;
    }

    container.innerHTML = data.map(o => {
      const date   = new Date(o.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
      const split  = splitInfoClient(o);
      const amount = o.amount_paise ? '₹' + (o.amount_paise / 100).toLocaleString('en-IN') : (split.of ? 'Paid' : '—');
      const items  = Array.isArray(o.cart_items) ? o.cart_items : [];

      // Complete status colour map — covers every status the NimbusPost webhook can set
      const displayStatus = isNimbusInTransit(o) ? 'in_transit' : o.status;
      const statusColor = {
        // Payment states
        pending:              '#a09080',
        paid:                 '#6dbf6d',
        confirmed:            '#c9a84c',
        cod_pending:          '#e8a030',
        partial_cod_pending:  '#e8a030',
        pending_phonepe:      '#a09080',
        // Shipping progression
        shipped:              '#c9a84c',
        in_transit:           '#4db8ff',
        out_for_delivery:     '#4db8ff',   // bright blue — action needed for COD
        delivered:            '#6dbf6d',
        // Problem states
        undelivered:          '#e8a030',
        rto:                  '#e06060',
        lost:                 '#e06060',
        cancelled:            '#e06060',
        refunded:             '#a09080',
      }[displayStatus] || '#a09080';

      // Human-readable label — replace ALL underscores, add emoji for key states
      const STATUS_LABEL = {
        pending:              'Pending',
        paid:                 '✅ Paid',
        confirmed:            'Confirmed',
        cod_pending:          'COD — Pay on Delivery',
        partial_cod_pending:  'Partial COD — Pay Balance on Delivery',
        pending_phonepe:      'Awaiting Payment',
        shipped:              '📦 Shipped',
        in_transit:           '🚚 In Transit',
        out_for_delivery:     '🚚 Out for Delivery',
        delivered:            '✅ Delivered',
        undelivered:          '⚠️ Delivery Attempted',
        rto:                  '↩ Returning to Sender',
        lost:                 '⚠️ Lost in Transit',
        cancelled:            '✕ Cancelled',
        refunded:             '↩ Refunded',
      };
      const statusLabel = STATUS_LABEL[displayStatus] || (displayStatus || 'Pending').replace(/_/g, ' ');

      return `
        <div style="border:1px solid rgba(201,168,76,0.14);margin-bottom:1.2rem;padding:1.4rem;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;
                      margin-bottom:1rem;flex-wrap:wrap;gap:0.5rem;">
            <div>
              <div style="font-size:0.6rem;letter-spacing:0.18em;text-transform:uppercase;
                          color:#a09080;margin-bottom:0.2rem;">${date}</div>
              <div style="font-size:0.65rem;color:#7a6330;letter-spacing:0.04em;
                          font-family:'Montserrat',sans-serif;">${o.razorpay_order_id}</div>
            </div>
            <div style="display:flex;gap:0.8rem;align-items:center;flex-wrap:wrap;">
              <span style="font-family:'Cormorant Garamond',serif;font-size:1.3rem;color:#c9a84c;">
                ${amount}
              </span>
              <span style="font-size:0.52rem;letter-spacing:0.2em;text-transform:uppercase;
                     padding:0.3rem 0.75rem;border:1px solid ${statusColor};color:${statusColor};">
                ${statusLabel}
              </span>
            </div>
          </div>
          ${items.slice(0, 4).map(i => `
            <div style="display:flex;gap:0.9rem;align-items:center;padding:0.6rem 0;
                        border-top:1px solid rgba(201,168,76,0.08);">
              ${i.img
                ? `<img src="${escHtmlAttr(iacImg(i.img,120))}" style="width:40px;height:58px;object-fit:cover;
                         border:1px solid rgba(201,168,76,0.12);flex-shrink:0;" alt="" />`
                : `<div style="width:40px;height:58px;background:#141210;flex-shrink:0;
                               border:1px solid rgba(201,168,76,0.1);"></div>`}
              <div style="flex:1;min-width:0;">
                <div style="font-size:0.8rem;color:#f0e8d8;white-space:nowrap;overflow:hidden;
                            text-overflow:ellipsis;margin-bottom:0.2rem;">${escHtml(i.title || '')}</div>
                <div style="font-size:0.62rem;color:#a09080;">
                  Qty: ${i.qty} &nbsp;·&nbsp; ₹${(i.price * i.qty).toLocaleString('en-IN')}
                </div>
              </div>
            </div>`).join('')}
          ${items.length > 4
            ? `<div style="font-size:0.62rem;color:#7a6330;margin-top:0.5rem;padding-top:0.5rem;
                           border-top:1px solid rgba(201,168,76,0.08);">
                 +${items.length - 4} more item${items.length - 4 > 1 ? 's' : ''}
               </div>` : ''}
          ${o.customer_address
            ? `<div style="margin-top:0.8rem;padding-top:0.8rem;border-top:1px solid rgba(201,168,76,0.08);
                           font-size:0.62rem;color:#a09080;line-height:1.6;">
                 <span style="color:#7a6330;text-transform:uppercase;letter-spacing:0.1em;
                              font-size:0.55rem;">Deliver to</span><br/>
                 ${escHtml(o.customer_address)}
               </div>` : ''}
          ${splitNoticeBlock(o)}
          ${addressUpdateBlock(o)}
          ${orderTrackingBlock(o)}
          ${(split.of || split.children.length) ? '' : (() => { const c = unpickedCancelBlock(o) || cancelOrderBlock(o); return c || lateCancelBlock(o) || requestCancellationBlock(o); })()}
          ${split.of ? '' : returnRequestBlock(o)}
          ${replacementRequestBlock(o)}
          ${invoiceDownloadBlock(o)}
        </div>`;
    }).join('');

    // Only while something is actually still coming — a list of delivered
    // orders does not need explaining, and the card would just be noise.
    if (ordersStillInFlight(data)) container.insertAdjacentHTML('beforeend', orderFactsHtml());

    // Having some orders does not mean having all of them — a customer who
    // checked out under two different emails sees only one set. Keep the claim
    // form reachable, collapsed, at the bottom of the list.
    container.insertAdjacentHTML('beforeend', linkOrderFormHtml(false));
    wireLinkOrderForm(container);
  }

  // ── Saved address banner in checkout ──────────────────────────────────────
  // Shows a one-tap "Use saved address" card above the checkout form
  function showSavedAddressBanner(email, profile) {
    // Only show on checkout page
    const form = document.getElementById('checkoutForm') || document.getElementById('ch-name');
    if (!form) return;
    if (document.getElementById('iac-saved-addr-banner')) return; // already shown

    const banner = document.createElement('div');
    banner.id = 'iac-saved-addr-banner';
    banner.style.cssText = `
      background:rgba(201,168,76,0.08);border:1px solid rgba(201,168,76,0.25);
      padding:0.9rem 1.1rem;margin-bottom:1.2rem;display:flex;align-items:center;
      justify-content:space-between;gap:0.8rem;flex-wrap:wrap;
    `;
    const addrShort = [profile.address, profile.city, profile.pincode].filter(Boolean).join(', ');
    banner.innerHTML = `
      <div style="flex:1;min-width:0;">
        <div style="font-size:0.6rem;letter-spacing:0.18em;text-transform:uppercase;color:#c9a84c;margin-bottom:0.2rem;">📍 Saved Address</div>
        <div style="font-size:0.78rem;color:#f0e8d8;font-weight:500;">${escHtml(profile.name || '')} · ${escHtml(profile.phone || '')}</div>
        <div style="font-size:0.7rem;color:#a09080;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escHtml(addrShort)}</div>
      </div>
      <button onclick="iacUseSavedAddress()" style="
        background:#c9a84c;color:#0d0b08;border:none;padding:0.5rem 1.1rem;
        font-family:'Montserrat',sans-serif;font-size:0.6rem;letter-spacing:0.18em;
        text-transform:uppercase;cursor:pointer;flex-shrink:0;font-weight:600;">
        Use This →
      </button>
    `;

    // Insert before first form field
    const firstField = document.querySelector('#ch-name, [id^="ch-"]');
    if (firstField) {
      const parent = firstField.closest('.form-group, .field-row, div') || firstField.parentNode;
      parent?.parentNode?.insertBefore(banner, parent);
    }

    window.iacUseSavedAddress = function() {
      const fill = (id, val) => { const el = document.getElementById(id); if (el && val) el.value = val; };
      fill('ch-name',  profile.name);
      fill('ch-email', email);
      fill('ch-phone', profile.phone);
      fill('ch-addr',  profile.address);
      fill('ch-pin',   profile.pincode);
      fill('ch-city',  profile.city);
      fill('ch-state', profile.state);
      // Update pincode display
      if (profile.pincode && profile.city && profile.state) {
        const pinMsg = document.getElementById('pinMsg');
        if (pinMsg) { pinMsg.textContent = '✓ ' + profile.city + ', ' + profile.state; pinMsg.style.color = '#8fa87a'; }
      }
      banner.innerHTML = `<div style="color:#6dbf6d;font-size:0.72rem;padding:0.2rem 0;">✓ Address filled in</div>`;
      setTimeout(() => banner.remove(), 2000);
    };
  }

  // ── Tracking / shipping progress block ────────────────────────────────────
  function orderTrackingBlock(order) {
    const baseStatus = String(order.status || '').toLowerCase();
    const status = isNimbusInTransit(order) ? 'in_transit' : baseStatus;
    const shippingStatuses = ['shipped','in_transit','out_for_delivery','delivered','undelivered','rto','lost'];
    if (!shippingStatuses.includes(status)) return '';

    // Progress steps
    const STEPS = ['shipped', 'in_transit', 'out_for_delivery', 'delivered'];
    const stepLabels = { shipped: 'Shipped', in_transit: 'In Transit', out_for_delivery: 'Out for Delivery', delivered: 'Delivered' };
    const activeIdx = STEPS.indexOf(status);  // -1 for rto/undelivered/lost

    const stepsHtml = STEPS.map((s, i) => {
      const done    = activeIdx >= 0 && i <= activeIdx;
      const current = i === activeIdx;
      const dotColor = done ? '#c9a84c' : 'rgba(201,168,76,0.2)';
      const lineColor = (activeIdx >= 0 && i < activeIdx) ? '#c9a84c' : 'rgba(201,168,76,0.15)';
      return `
        <div style="display:flex;flex-direction:column;align-items:center;flex:1;position:relative;">
          ${i > 0 ? `<div style="position:absolute;top:6px;right:50%;width:100%;height:2px;background:${lineColor};z-index:0;"></div>` : ''}
          <div style="width:14px;height:14px;border-radius:50%;background:${dotColor};
                      border:2px solid ${current ? '#c9a84c' : dotColor};
                      z-index:1;flex-shrink:0;${current ? 'box-shadow:0 0 0 3px rgba(201,168,76,0.25);' : ''}"></div>
          <div style="font-size:0.5rem;letter-spacing:0.08em;text-transform:uppercase;margin-top:0.35rem;
                      color:${done ? '#c9a84c' : '#5a4a38'};text-align:center;line-height:1.3;">
            ${stepLabels[s]}
          </div>
        </div>`;
    }).join('');

    // Courier + AWB info
    const courierLine = [
      order.courier_name,
      order.tracking_id ? `AWB: ${order.tracking_id}` : null,
    ].filter(Boolean).join(' · ');

    // Track button
    const trackUrl = order.tracking_url
      || `https://inkandchai.in/track/?id=${encodeURIComponent(order.razorpay_order_id || order.id)}&q=${encodeURIComponent(order.customer_email || order.customer_phone || '')}`;

    const issueNote = {
      undelivered: '⚠️ Delivery was attempted but unsuccessful. Please ensure someone is available or contact us.',
      rto:         '↩ Your package is being returned to us. Please contact support for a refund or re-delivery.',
      lost:        '⚠️ Package marked lost in transit. Please contact our support team immediately.',
    }[status] || '';

    return `
      <div style="margin-top:1rem;padding-top:1rem;border-top:1px solid rgba(201,168,76,0.1);">
        ${STEPS.includes(status) ? `
        <div style="display:flex;align-items:flex-start;padding:0 0.5rem;margin-bottom:0.9rem;">
          ${stepsHtml}
        </div>` : ''}
        ${issueNote ? `<div style="font-size:0.65rem;color:#e8a030;margin-bottom:0.7rem;line-height:1.5;">${escHtml(issueNote)}</div>` : ''}
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0.6rem;">
          ${courierLine ? `<div style="font-size:0.58rem;color:#7a6330;letter-spacing:0.05em;">${escHtml(courierLine)}</div>` : '<div></div>'}
          <a href="${escHtmlAttr(trackUrl)}" target="_blank" rel="noopener"
             style="font-size:0.55rem;letter-spacing:0.18em;text-transform:uppercase;
                    padding:0.35rem 0.85rem;background:transparent;
                    border:1px solid rgba(201,168,76,0.45);color:#c9a84c;text-decoration:none;
                    transition:all 0.2s;">Track Package →</a>
        </div>
      </div>`;
  }

  // ── Invoice download block ────────────────────────────────────────────────
  // Invoice is available ONLY after the order is delivered (status set by the
  // NimbusPost webhook/reconcile, or a manual "delivered" mark in admin). Before
  // that we show a disabled hint instead of the button, so the customer knows an
  // invoice is coming rather than thinking it's missing.
  function invoiceDownloadBlock(order) {
    const status = String(order.status || '').toLowerCase();
    const split = splitInfoClient(order);
    if (split.of) {
      return `
        <div style="margin-top:0.8rem;padding-top:0.8rem;border-top:1px solid rgba(201,168,76,0.08);
                    font-size:0.6rem;color:#8a7f70;">The invoice for these books is on order ${escHtml(split.of)}.</div>`;
    }
    // Terminal non-fulfilment states never get an invoice.
    if (['cancelled','refunded','refund_pending','refund_failed'].includes(status)) return '';

    if (status !== 'delivered') {
      return `
        <div style="margin-top:0.8rem;padding-top:0.8rem;border-top:1px solid rgba(201,168,76,0.08);">
          <span style="display:inline-flex;align-items:center;gap:0.4rem;background:none;
                 border:1px solid rgba(160,144,128,0.25);color:#8a7f70;
                 font-family:'Montserrat',sans-serif;font-size:0.6rem;letter-spacing:0.16em;
                 text-transform:uppercase;padding:0.45rem 1rem;cursor:not-allowed;"
                 title="Your invoice will be available to download once the order is delivered.">
            ⬇ Invoice available after delivery
          </span>
        </div>`;
    }

    const oid = escHtmlAttr(JSON.stringify(order).replace(/'/g,"&#39;"));
    return `
      <div style="margin-top:0.8rem;padding-top:0.8rem;border-top:1px solid rgba(201,168,76,0.08);">
        <button onclick='iacDownloadInvoice(${oid})'
          style="background:none;border:1px solid rgba(201,168,76,0.3);color:#c9a84c;
                 font-family:'Montserrat',sans-serif;font-size:0.6rem;letter-spacing:0.16em;
                 text-transform:uppercase;padding:0.45rem 1rem;cursor:pointer;display:inline-flex;
                 align-items:center;gap:0.4rem;">
          ⬇ Download Invoice
        </button>
      </div>`;
  }

  // Sold By carries the address on the GST certificate (owner, 19 Dec 2026), not the
  // warehouse address shown on the rest of the site (owner, 20 Dec 2026).
  window.iacDownloadInvoice = function(order) {
    const o     = typeof order === 'string' ? JSON.parse(order) : order;
    // Guard: invoice only after delivery, even if this is called directly.
    if (String(o.status || '').toLowerCase() !== 'delivered') {
      alert('The invoice will be available to download once your order is delivered.');
      return;
    }
    const date  = new Date(o.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
    // A split order's invoice lists everything bought: it holds the whole payment.
    const items = splitInfoClient(o).originalCart || (Array.isArray(o.cart_items) ? o.cart_items : []);
    const subtotal = items.reduce((s, i) => s + (i.price * (i.qty || 1)), 0);
    const total  = o.amount_paise ? o.amount_paise / 100 : subtotal;
    const shipping = Math.max(0, Math.round(total - subtotal));
    const orderId = o.razorpay_order_id || o.id || '—';

    const payMethod = {
      paid: 'Prepaid (Online)',
      confirmed: 'Prepaid (Online)',
      cod_pending: 'Cash on Delivery',
      partial_cod_pending: 'Partial COD',
      shipped: o.status === 'cod_pending' ? 'Cash on Delivery' : 'Prepaid (Online)',
      out_for_delivery: 'Prepaid / COD',
      delivered: 'Paid',
    }[o.status] || 'Online';

    // A free replacement was never charged; labelling it Prepaid/COD on the
    // invoice is wrong in both directions.
    const payLabel = (isReplacementOrderClient(o) && !(Number(o.amount_paise || 0) > 0))
      ? 'Free Replacement (No Charge)'
      : isFreeCopyClient(o) ? 'Prepaid (No Charge on This Parcel)'
      : payMethod;

    const rows = items.map((i, idx) => `
      <tr style="${idx % 2 ? 'background:#f9f7f4;' : ''}">
        <td style="padding:10px 12px;font-size:13px;color:#2a1a08;">${escHtml(i.title || 'Book')}</td>
        <td style="padding:10px 12px;text-align:center;font-size:13px;">${i.qty || 1}</td>
        <td style="padding:10px 12px;text-align:right;font-size:13px;">₹${Number(i.price).toLocaleString('en-IN')}</td>
        <td style="padding:10px 12px;text-align:right;font-size:13px;font-weight:600;">
          ₹${(i.price * (i.qty || 1)).toLocaleString('en-IN')}
        </td>
      </tr>`).join('');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>Invoice ${orderId} — Ink &amp; Chai</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', Arial, sans-serif; background: #fff; color: #2a1a08; font-size: 14px; }
  .page { max-width: 760px; margin: 0 auto; padding: 40px 36px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 32px; border-bottom: 2px solid #c9a84c; padding-bottom: 20px; }
  .logo { font-family: Georgia, serif; font-size: 28px; color: #8a6a1f; font-weight: 700; letter-spacing: 0.02em; }
  .logo span { font-weight: 300; color: #a09080; }
  .invoice-meta { text-align: right; }
  .invoice-meta h2 { font-size: 22px; color: #8a6a1f; letter-spacing: 0.12em; text-transform: uppercase; font-weight: 600; margin-bottom: 6px; }
  .invoice-meta p { font-size: 12px; color: #888; line-height: 1.6; }
  .parties { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 28px; }
  .party-box { background: #fdf8ef; border: 1px solid #e8d9b0; padding: 16px 18px; border-radius: 4px; }
  .party-box h4 { font-size: 10px; letter-spacing: 0.22em; text-transform: uppercase; color: #8a6a1f; margin-bottom: 8px; font-weight: 600; }
  .party-box p { font-size: 13px; line-height: 1.7; color: #2a1a08; }
  .party-box strong { font-weight: 600; font-size: 14px; }
  .order-info { display: flex; gap: 16px; margin-bottom: 24px; flex-wrap: wrap; }
  .info-chip { background: #fdf8ef; border: 1px solid #e8d9b0; padding: 10px 16px; border-radius: 4px; font-size: 12px; }
  .info-chip span { display: block; font-size: 10px; color: #8a6a1f; letter-spacing: 0.15em; text-transform: uppercase; margin-bottom: 3px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 0; }
  thead th { background: #8a6a1f; color: #fff; padding: 11px 12px; font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; text-align: left; font-weight: 600; }
  thead th:nth-child(2), thead th:nth-child(3), thead th:nth-child(4) { text-align: center; }
  thead th:nth-child(3), thead th:nth-child(4) { text-align: right; }
  tbody tr:last-child td { border-bottom: 2px solid #c9a84c; }
  .totals { display: flex; justify-content: flex-end; margin-top: 0; }
  .totals-box { min-width: 240px; }
  .totals-row { display: flex; justify-content: space-between; padding: 7px 12px; font-size: 13px; border-bottom: 1px solid #f0e8d0; }
  .totals-row.grand { background: #8a6a1f; color: #fff; font-weight: 700; font-size: 15px; padding: 10px 12px; border-radius: 0 0 4px 4px; }
  .footer { margin-top: 36px; border-top: 1px solid #e8d9b0; padding-top: 18px; display: flex; justify-content: space-between; align-items: flex-end; }
  .footer-note { font-size: 11px; color: #a09080; line-height: 1.7; }
  .thanks { font-family: Georgia, serif; font-size: 18px; color: #8a6a1f; }
  @media print {
    body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .no-print { display: none !important; }
  }
</style>
</head>
<body>
<div class="page">

  <!-- Print / Save button (hidden on print) -->
  <div class="no-print" style="text-align:right;margin-bottom:20px;">
    <button onclick="window.print()"
      style="background:#8a6a1f;color:#fff;border:none;padding:10px 24px;font-size:13px;
             letter-spacing:0.1em;text-transform:uppercase;cursor:pointer;border-radius:3px;">
      🖨 Print / Save as PDF
    </button>
  </div>

  <!-- Header -->
  <div class="header">
    <div>
      <div class="logo">Ink &amp; <span>Chai</span></div>
      <p style="font-size:12px;color:#a09080;margin-top:4px;">inkandchai.in</p>
    </div>
    <div class="invoice-meta">
      <h2>Tax Invoice</h2>
      <p>${orderId}<br/>${date}</p>
    </div>
  </div>

  <!-- Sold By / Ship To -->
  <div class="parties">
    <div class="party-box">
      <h4>Sold By</h4>
      <p>
        <strong>Ink &amp; Chai</strong><br/>
        2379, Third Floor, Kucha Meer Hashim<br/>
        Turkman Gate, Near Masjid<br/>
        New Delhi, Delhi – 110006, India<br/>
        <span style="color:#8a6a1f;">support@inkandchai.in</span>
      </p>
    </div>
    <div class="party-box">
      <h4>Ship To</h4>
      <p>
        <strong>${escHtml(o.customer_name || '—')}</strong><br/>
        ${escHtml(o.customer_address || '—')}<br/>
        ${o.customer_phone ? `<span style="color:#555;">📞 ${escHtml(o.customer_phone)}</span>` : ''}
      </p>
    </div>
  </div>

  <!-- Order chips -->
  <div class="order-info">
    <div class="info-chip"><span>Order ID</span>${orderId}</div>
    <div class="info-chip"><span>Order Date</span>${date}</div>
    <div class="info-chip"><span>Payment</span>${payLabel}</div>
    ${o.tracking_id ? `<div class="info-chip"><span>AWB / Tracking</span>${escHtml(o.tracking_id)}</div>` : ''}
  </div>

  <!-- Items table -->
  <table>
    <thead>
      <tr>
        <th>Description</th>
        <th style="text-align:center;">Qty</th>
        <th style="text-align:right;">Unit Price</th>
        <th style="text-align:right;">Amount</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>

  <!-- Totals -->
  <div class="totals">
    <div class="totals-box">
      <div class="totals-row"><span>Subtotal</span><span>₹${subtotal.toLocaleString('en-IN')}</span></div>
      <div class="totals-row"><span>Shipping</span><span>${shipping > 0 ? '₹' + shipping.toLocaleString('en-IN') : 'FREE'}</span></div>
      <div class="totals-row grand"><span>Total</span><span>₹${total.toLocaleString('en-IN')}</span></div>
    </div>
  </div>

  <!-- Footer -->
  <div class="footer">
    <div class="footer-note">
      Books are non-returnable after 7 days of delivery.<br/>
      For support: support@inkandchai.in · +91 76784 00508<br/>
      This is a computer-generated invoice.
    </div>
    <div class="thanks">Thank you! 📚☕</div>
  </div>

</div>
</body>
</html>`;

    const win = window.open('', '_blank');
    if (win) {
      win.document.write(html);
      win.document.close();
    } else {
      // Fallback: blob download
      const blob = new Blob([html], { type: 'text/html' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `invoice-${orderId}.html`;
      a.click();
    }
  };

  // ── Cancel order block (COD + prepaid within 30 min) ─────────────────────
  const PREPAID_CANCEL_WINDOW = 30 * 60 * 1000; // 30 minutes

  // Mirrors netlify/functions/utils/replacement-order.js. A replacement is a
  // free reshipment of something the customer already paid for: amount_paise is
  // 0, there is no razorpay_payment_id, and once it reaches 'shipped' the cancel
  // block below read "no money captured + not moved yet" as an undispatched COD
  // parcel — so the customer was told their free replacement was Cash on
  // Delivery and offered a Cancel button for it.
  // Sent in separate parcels (admin-split-order): the original keeps the
  // payment; each split shipment is "<original>-S2" with nothing to pay.
  function splitInfoClient(order) {
    let cart = order && order.cart_items;
    if (typeof cart === 'string') { try { cart = JSON.parse(cart); } catch (e) { cart = []; } }
    const m = (Array.isArray(cart) && cart[0] && cart[0]._split) || {};
    const isChild = String((order && order.source) || '').toLowerCase() === 'split' || !!m.of;
    return {
      of: isChild ? String(m.of || '') || 'your original order' : '',
      n: Number(m.n) || 0,
      children: !isChild && Array.isArray(m.children) ? m.children.map(String) : [],
      originalCart: !isChild && Array.isArray(m.original_cart) ? m.original_cart : null,
    };
  }

  function splitNoticeBlock(order) {
    const s = splitInfoClient(order);
    if (!s.of && !s.children.length) return '';
    const text = s.of
      ? `📦 Parcel ${s.n || ''} of order <strong style="color:#c9a84c;">${escHtml(s.of)}</strong>, sent separately so your books reach you sooner. Already paid: nothing to pay on delivery.`
      : `📦 Sent in ${s.children.length + 1} parcels. This one has the books above; the rest come as <strong style="color:#c9a84c;">${s.children.map(escHtml).join(', ')}</strong>, each with its own tracking. To cancel or change anything, message us on WhatsApp.`;
    return `
      <div style="margin-top:0.8rem;padding:0.7rem 0.9rem;border:1px solid rgba(201,168,76,0.18);
                  background:rgba(201,168,76,0.05);font-size:0.66rem;color:#d8ccb8;line-height:1.6;">${text}</div>`;
  }

  function isReplacementOrderClient(order) {
    if (!order) return false;
    if (String(order.source || '').toLowerCase() === 'replacement') return true;
    if (String(order.status || '').toLowerCase() === 'replacement_pending') return true;
    if (/^IC-R-/i.test(String(order.razorpay_order_id || ''))) return true;
    let cart = order.cart_items;
    if (typeof cart === 'string') { try { cart = JSON.parse(cart); } catch (e) { cart = []; } }
    return Array.isArray(cart) && cart.some(i => i && i._replacement);
  }

  // Books sent again with nothing to collect: a copy the shop made of an order
  // (admin-clone-order) or a split parcel. Mirrors isFreeReship in
  // netlify/functions/utils/replacement-order.js. The row has no payment id of
  // its own, which used to read as "COD order" with a Cancel button.
  function isFreeCopyClient(order) {
    return ['clone', 'split'].includes(String((order && order.source) || '').toLowerCase())
      && !(Number(order.amount_paise || 0) > 0);
  }

  function cancelOrderBlock(order) {
    const status = String(order.status || '').toLowerCase();

    // Hard block: once dispatched, no cancellation under any circumstance.
    //
    // The exception is status='shipped' on an unpaid order that has not moved.
    // That comment used to claim the webhook set 'shipped' on pickup — it does
    // not. nimbuspost-ship.js sets it when an AWB is created from the panel,
    // often minutes after the order and with the packet still in the shop. Real
    // courier movement lands in shipment_moved_at via the webhook, which is what
    // shipmentHasMoved() reads. Treating 'shipped' as dispatched hid the Cancel
    // button from customers whose parcel had not gone anywhere, and sent them to
    // the manual request queue instead. cancel-order.js repeats every one of
    // these checks server-side.
    const SHIPPED_STATUSES = ['in_transit', 'out_for_delivery', 'delivered', 'cancelled',
                               'refunded', 'refund_pending', 'rto', 'undelivered', 'lost'];
    if (SHIPPED_STATUSES.includes(status)) return '';

    // Nothing to cancel and nothing to pay on a free replacement. A paid reship
    // (admin sets amount_rs, so amount_paise > 0) is a real order and falls
    // through to the normal rules below.
    if (isReplacementOrderClient(order) && !(Number(order.amount_paise || 0) > 0)) {
      return `
      <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);">
        <div style="font-size:0.6rem;color:#a09080;line-height:1.5;">
          Free replacement · nothing to pay on delivery
        </div>
      </div>`;
    }
    if (isFreeCopyClient(order)) {
      return `
      <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);">
        <div style="font-size:0.6rem;color:#a09080;line-height:1.5;">
          Prepaid · nothing to pay on delivery
        </div>
      </div>`;
    }

    const moneyCaptured = Boolean(order.razorpay_payment_id)
      || Number(order.advance_paid_paise || 0) > 0
      || status === 'paid';
    const awaitingPickup = status === 'shipped' && !moneyCaptured && !shipmentHasMoved(order);
    if (status === 'shipped' && !awaitingPickup) return '';

    const isPartial  = status === 'partial_cod_pending'
      || Number(order.advance_paid_paise || 0) > 0
      || String(order.shipment_payment_type || '').toLowerCase() === 'partial_cod';
    const isCOD      = ['cod_pending', 'confirmed'].includes(status) || awaitingPickup;
    const isPrepaid  = status === 'paid';

    if (!isCOD && !isPrepaid && !isPartial) return '';

    // COD can be cancelled after AWB assignment, but never after NimbusPost has
    // recorded pickup/in-transit movement. The API repeats this check
    // atomically; this client guard only controls whether the button is shown.
    if ((isCOD || isPartial) && shipmentHasMoved(order)) return '';

    // Prepaid only: an assigned tracking_id means the courier has the parcel —
    // even if the webhook hasn't fired "shipped" yet, refunding a prepaid order
    // after handover is a support problem. Keep this gate for prepaid.
    // For COD we deliberately DON'T check tracking_id — an AWB alone doesn't
    // mean the parcel has moved, and the customer should keep the ability to
    // cancel until NP confirms in-transit.
    if ((isPrepaid || isPartial) && order.tracking_id) return '';

    if (isPrepaid || isPartial) {
      const createdAt = order.created_at ? new Date(order.created_at).getTime() : 0;
      const msLeft    = PREPAID_CANCEL_WINDOW - (Date.now() - createdAt);
      if (msLeft <= 0) return ''; // window expired — don't show button
      const mins = String(Math.floor(msLeft / 60000)).padStart(2, '0');
      const secs = String(Math.floor((msLeft % 60000) / 1000)).padStart(2, '0');
      return `
        <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);
                    display:flex;align-items:center;justify-content:space-between;gap:0.8rem;flex-wrap:wrap;">
          <div style="font-size:0.6rem;color:#a09080;line-height:1.5;">
            Cancellation window:
            <span id="cancel-timer-${escJs(order.id)}"
                  data-deadline="${createdAt + PREPAID_CANCEL_WINDOW}"
                  style="color:#e8a030;font-weight:600;">${mins}:${secs}</span>
          </div>
          <button onclick="iacCancelOrder('${escJs(order.id)}', true)"
            id="cancel-btn-${escJs(order.id)}"
            style="font-family:'Montserrat',sans-serif;font-size:0.56rem;letter-spacing:0.16em;text-transform:uppercase;
                   padding:0.65rem 1rem;background:transparent;border:1px solid rgba(232,112,112,0.4);
                   color:#e87070;cursor:pointer;transition:all 0.2s;">
            ${isPartial ? 'Cancel &amp; Refund Advance' : 'Cancel &amp; Refund'}
          </button>
        </div>`;
    }

    // COD
    return `
      <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);
                  display:flex;align-items:center;justify-content:space-between;gap:0.8rem;flex-wrap:wrap;">
        <div style="font-size:0.6rem;color:#a09080;line-height:1.5;">
          COD order · not yet dispatched
        </div>
        <button onclick="iacCancelOrder('${escJs(order.id)}', false)"
          id="cancel-btn-${escJs(order.id)}"
          style="font-family:'Montserrat',sans-serif;font-size:0.56rem;letter-spacing:0.16em;text-transform:uppercase;
                 padding:0.65rem 1rem;background:transparent;border:1px solid rgba(232,112,112,0.4);
                 color:#e87070;cursor:pointer;transition:all 0.2s;">
          Cancel Order
        </button>
      </div>`;
  }

  // Tick countdown timers for prepaid cancel windows
  (function startCancelTimers() {
    setInterval(() => {
      document.querySelectorAll('[id^="cancel-timer-"]').forEach(el => {
        const deadline = parseInt(el.dataset.deadline, 10);
        const msLeft = deadline - Date.now();
        if (msLeft <= 0) {
          // Hide the whole cancel row
          const row = el.closest('div[style*="border-top"]');
          if (row) row.style.display = 'none';
          return;
        }
        const mins = String(Math.floor(msLeft / 60000)).padStart(2, '0');
        const secs = String(Math.floor((msLeft % 60000) / 1000)).padStart(2, '0');
        el.textContent = `${mins}:${secs}`;
      });
    }, 1000);
  })();

  window.iacCancelOrder = async function (orderId, isPrepaid) {
    const confirmMsg = isPrepaid
      ? 'Cancel this prepaid order and request a refund? Refund takes 5–7 business days. This cannot be undone.'
      : 'Are you sure you want to cancel this order? This cannot be undone.';
    if (!confirm(confirmMsg)) return;

    const btn = document.getElementById(`cancel-btn-${orderId}`);
    if (btn) { btn.disabled = true; btn.textContent = 'Cancelling…'; }

    try {
      const sb = getSB();
      const { data: { session } } = await sb.auth.getSession();
      const token = session?.access_token || '';

      const res = await fetch('/.netlify/functions/cancel-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ order_id: orderId }),
      });
      const json = await res.json();

      if (!res.ok) throw new Error(json.error || 'Cancellation failed');

      alert(json.message || 'Order cancelled successfully.');
      await openMyOrders();
    } catch (err) {
      alert('Could not cancel order: ' + err.message);
      if (btn) { btn.disabled = false; btn.textContent = isPrepaid ? 'Cancel & Refund' : 'Cancel Order'; }
    }
  };

  // ── Not picked up 10+ days after ordering ───────────────────────────────────
  // A paid order (prepaid, or partial COD's advance) the courier has not
  // collected: cancel with a full refund. Offered by the server
  // (get-my-orders → order.unpicked_cancel, utils/unpicked-cancel.js), and
  // cancel-unpicked-order asks the courier live before any money moves.
  const UNPICKED_NOTE = 'Customer cancel: not picked up';
  function unpickedCancelBlock(order) {
    const status = String(order.status || '').toLowerCase();
    const row = (inner) => `
      <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);
                  display:flex;align-items:center;justify-content:space-between;gap:0.8rem;flex-wrap:wrap;">${inner}</div>`;
    if (String(order.cancellation_request_note || '').startsWith(UNPICKED_NOTE)
        && !['cancelled', 'refunded', 'refund_pending', 'refund_failed', 'partially_refunded', 'delivered'].includes(status)) {
      return row(`
        <div style="font-size:0.6rem;color:#e8a030;line-height:1.6;">
          <span style="letter-spacing:0.14em;text-transform:uppercase;">Cancellation received</span>
          <span style="display:block;margin-top:0.25rem;color:#a09080;">Our team is stopping the parcel with the courier and will send your full refund within 24 hours.</span>
        </div>`);
    }
    const uc = order.unpicked_cancel;
    if (!uc) return '';
    const what = uc.partial_cod ? 'your advance of' : 'a full refund of';
    // Stock notice (utils/stock-notice): a booked COD order may be cancelled too, nothing to refund.
    const gets = Number(uc.refund_paise) > 0
      ? `You can cancel it and get ${what} ${inrPaise(uc.refund_paise)} back.`
      : `You can cancel it${uc.stock_notice ? ' any time' : ''}. Cash on Delivery, so there is nothing to pay or refund.`;
    return row(`
        <div style="font-size:0.6rem;color:#a09080;line-height:1.5;">
          ${uc.stock_notice ? 'Sorry — a book in this order is out of stock and on its way to us from the publisher.' : uc.early ? 'Not shipped yet.' : 'Sorry — the courier still hasn\'t collected this order.'}
          <span style="display:block;margin-top:0.2rem;color:#e8a030;">${gets}</span>
        </div>
        <button onclick="iacUnpickedCancel('${escJs(order.id)}')"
          id="unpicked-cancel-btn-${escJs(order.id)}"
          data-refund="${Number(uc.refund_paise) || 0}" data-early="${uc.early ? '1' : ''}"
          style="font-family:'Montserrat',sans-serif;font-size:0.56rem;letter-spacing:0.16em;text-transform:uppercase;
                 padding:0.65rem 1rem;background:transparent;border:1px solid rgba(232,112,112,0.4);
                 color:#e87070;cursor:pointer;transition:all 0.2s;">
          ${Number(uc.refund_paise) > 0 ? 'Cancel &amp; Refund' : 'Cancel order'}
        </button>`);
  }

  window.iacUnpickedCancel = async function (orderId) {
    const btn = document.getElementById(`unpicked-cancel-btn-${orderId}`);
    const refund = Number(btn?.dataset.refund || 0);
    const early = btn?.dataset.early === '1';
    if (!confirm(refund > 0
      ? `Cancel this order?\n\n${early ? "It hasn't been shipped yet" : "The courier hasn't picked it up yet"}, so you'll get ${inrPaise(refund)} back in full to your original payment method. This cannot be undone.`
      : 'Cancel this order?\n\nIt is Cash on Delivery, so there is nothing to pay or refund. This cannot be undone.')) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Cancelling…'; }
    try {
      const sb = getSB();
      const { data: { session } } = await sb.auth.getSession();
      const res = await fetch('/.netlify/functions/cancel-unpicked-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session?.access_token || ''}` },
        body: JSON.stringify({ order_id: orderId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Cancellation failed');
      alert(json.message || 'Order cancelled.');
    } catch (err) {
      alert(err.message);
    }
    await openMyOrders().catch(() => {});
  };

  // ── Prepaid cancellation after the 30-minute window ─────────────────────────
  // Offered once the courier has picked the parcel up, until it is out for
  // delivery; never between the 30-minute window and pickup. The terms come
  // from the server (get-my-orders → order.late_cancel, computed by
  // utils/prepaid-late-cancel.js), so the amount on the button is the amount
  // cancel-prepaid-order refunds: shipping kept back (₹148 per 0.5 kg).
  function inrPaise(p) {
    return '₹' + (Number(p || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function lateCancelBlock(order) {
    const row = (inner) => `
      <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);
                  display:flex;align-items:center;justify-content:space-between;gap:0.8rem;flex-wrap:wrap;">${inner}</div>`;

    if (order.late_cancel_state === 'awaiting_return') {
      return row(`
        <div style="font-size:0.6rem;color:#e8a030;line-height:1.6;">
          <span style="letter-spacing:0.14em;text-transform:uppercase;">Cancelled</span>
          <span style="display:block;margin-top:0.25rem;color:#a09080;">We've asked the courier to return your parcel. Your refund of
          ${inrPaise(order.refund_amount_paise)} is sent automatically once it's on its way back. If it reaches you first, please refuse the delivery.</span>
        </div>`);
    }

    const lc = order.late_cancel;
    if (!lc) return '';
    const terms = lc.deduction_paise
      ? `Refund ${inrPaise(lc.refund_paise)} · ${inrPaise(lc.deduction_paise)} shipping kept (${lc.slab_kg} kg)`
      : `Full refund of ${inrPaise(lc.refund_paise)}`;
    return row(`
        <div style="font-size:0.6rem;color:#a09080;line-height:1.5;">
          Changed your mind? You can cancel until it's out for delivery.
          <span style="display:block;margin-top:0.2rem;color:#e8a030;">${terms}</span>
        </div>
        <button onclick="iacLateCancel('${escJs(order.id)}')"
          id="late-cancel-btn-${escJs(order.id)}"
          data-refund="${Number(lc.refund_paise) || 0}" data-deduction="${Number(lc.deduction_paise) || 0}"
          style="font-family:'Montserrat',sans-serif;font-size:0.56rem;letter-spacing:0.16em;text-transform:uppercase;
                 padding:0.65rem 1rem;background:transparent;border:1px solid rgba(232,112,112,0.4);
                 color:#e87070;cursor:pointer;transition:all 0.2s;">
          Cancel Order
        </button>`);
  }

  window.iacLateCancel = async function (orderId) {
    const btn = document.getElementById(`late-cancel-btn-${orderId}`);
    const refund = Number(btn?.dataset.refund || 0);
    const deduction = Number(btn?.dataset.deduction || 0);
    const msg = deduction
      ? `Cancel this order?\n\nThe courier has already picked up your parcel, so the shipping charge of ${inrPaise(deduction)} is kept back and ${inrPaise(refund)} is refunded to your original payment method.\n\nWe'll ask the courier to bring it back, and the refund is sent once the courier confirms it is returning. This cannot be undone.`
      : `Cancel this order?\n\nYou'll get a full refund of ${inrPaise(refund)} to your original payment method. This cannot be undone.`;
    if (!confirm(msg)) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Cancelling…'; }
    try {
      const sb = getSB();
      const { data: { session } } = await sb.auth.getSession();
      const res = await fetch('/.netlify/functions/cancel-prepaid-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session?.access_token || ''}` },
        body: JSON.stringify({ order_id: orderId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Cancellation failed');
      alert(json.message || 'Order cancelled.');
      await openMyOrders();
    } catch (err) {
      alert('Could not cancel order: ' + err.message);
      if (btn) { btn.disabled = false; btn.textContent = 'Cancel Order'; }
      await openMyOrders().catch(() => {});
    }
  };

  // ── No cancellation requests ─────────────────────────────────────────────────
  // Shown only when the instant-cancel block above is NOT available (prepaid
  // past its 30-minute window, or anything that has shipped). There used to be
  // a "Request Cancellation" button here that alerted the team; customers can
  // no longer request one at all, so the card just says the window is closed.
  // request-cancellation.js refuses every request server-side as well. The
  // instant cancel above (prepaid 30 min, COD before pickup) is untouched.
  const SHIPPED_FOR_REQUEST = ['shipped', 'in_transit', 'out_for_delivery', 'rto', 'undelivered', 'lost'];
  function orderHasShipped(order) {
    const status = String(order.status || '').toLowerCase();
    return SHIPPED_FOR_REQUEST.includes(status) || !!order.tracking_id || shipmentHasMoved(order);
  }

  function requestCancellationBlock(order) {
    const status = String(order.status || '').toLowerCase();

    // Terminal states: nothing to say. Delivered uses the Return flow instead.
    const NO_REQUEST = ['cancelled', 'refunded', 'refund_pending', 'refund_failed',
                        'partially_refunded', 'delivered'];
    if (NO_REQUEST.includes(status)) return '';

    const shipped = orderHasShipped(order);
    // A request sent before this change is still with the team: say so, until
    // the order ships.
    if (!shipped && order.cancellation_requested_at) {
      return `
        <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);
                    font-size:0.6rem;color:#e8a030;line-height:1.6;">
          ⏳ Cancellation requested — our team is reviewing it. The order isn't cancelled yet; we'll be in touch.
        </div>`;
    }

    return `
      <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);
                  font-size:0.6rem;color:#a09080;line-height:1.6;">
        <span style="letter-spacing:0.14em;text-transform:uppercase;color:#e06060;">Cancellation expired</span>
        <span style="display:block;margin-top:0.25rem;">${shipped
          ? 'Your order has been shipped, so it can no longer be cancelled. If there is a problem once it arrives, you can request a return.'
          : 'The cancellation window for this order has closed, and it is being prepared for dispatch. If there is a problem once it arrives, you can request a return.'}</span>
      </div>`;
  }

  // ── A return on this order ──────────────────────────────────────────────
  // From get-my-orders → order.return_request. Requested → approved (a courier
  // accepted the pickup: AWB + tracking) → received back → refunded.
  function returnRequestBlock(order) {
    const r = order.return_request;
    if (!r && !order.return_request_status) return '';
    const rstatus = String((r && r.status) || order.return_request_status || '');
    const rs = (p) => '₹' + Math.round((Number(p) || 0) / 100).toLocaleString('en-IN');
    const badge = (text, colour) => `<span style="font-size:0.56rem;letter-spacing:0.14em;text-transform:uppercase;padding:0.28rem 0.7rem;border:1px solid ${colour}66;color:${colour};">${text}</span>`;
    const note = (html) => `<div style="font-size:0.66rem;color:#a09080;line-height:1.6;margin-top:0.5rem;">${html}</div>`;
    const books = r && r.items && r.items.length
      ? note('Returning: ' + r.items.map(i => escHtml(i.title) + (i.qty > 1 ? ' × ' + i.qty : '')).join(', ')) : '';
    let head = '', body = '';

    if (rstatus === 'rejected' || rstatus === 'cancelled') {
      head = badge(rstatus === 'rejected' ? '↩ Return not approved' : '↩ Return cancelled', '#e06060');
      body = rstatus === 'rejected' ? note('Please contact support for details.') : '';
    } else if (rstatus === 'pending') {
      head = badge('↩ Return requested', '#e8a030');
      body = note('Our team will review it and be in touch. Keep the books ready.')
        + `<button onclick="iacCancelReturn('${escJs(order.id)}')" style="margin-top:0.6rem;font-family:'Montserrat',sans-serif;font-size:0.52rem;letter-spacing:0.14em;text-transform:uppercase;padding:0.4rem 0.8rem;background:transparent;border:1px solid rgba(224,96,96,0.4);color:#e06060;cursor:pointer;">Cancel Return Request</button>`;
    } else if (!r) {
      head = badge('↩ Return ' + escHtml(rstatus.replace(/_/g, ' ')), '#6dbf6d');
    } else if (r.received_at || ['refunded', 'wallet_issued', 'refunding', 'manual_refund_pending'].includes(r.refund_status)) {
      head = badge('✓ Return received', '#6dbf6d');
      const amt = rs(r.refund_paise);
      body = note(r.refund_status === 'refunded' ? `${amt} has been refunded to your original payment method. It can take 5–7 business days to show.`
        : r.refund_status === 'wallet_issued' ? `Your store credit is ready${r.wallet_code ? `: <strong style="color:#c9a84c;font-family:monospace;">${escHtml(r.wallet_code)}</strong>` : ''} — check your email. Use it in the coupon box at checkout.`
        : r.refund_status === 'manual_payout_pending' ? `We received your books. ${amt} is being transferred to the UPI/bank account you gave us.`
        : `We received your books. Your refund of ${amt} is being processed.`);
    } else if (r.awb || r.india_post) {
      head = badge('✓ Return approved', '#6dbf6d');
      if (r.india_post) {
        body = note('No courier can collect from your pincode, so please send the books to us by India Post Speed Post — we pay the postage. The address and steps are in your email.');
      } else {
        const moving = ['picked_up', 'in_transit', 'out_for_delivery'].includes(r.tracking_stage);
        body = note((moving ? 'Picked up — your return is on its way to us.' : `Pickup booked with ${escHtml(r.courier || 'our courier')}. Please keep the books packed; the courier will collect them.`)
          + `<br>Pickup tracking no.: <strong style="color:#c9a84c;font-family:monospace;">${escHtml(r.awb)}</strong>`
          + (r.tracking_url ? ` · <a href="${escHtmlAttr(r.tracking_url)}" target="_blank" rel="noopener" style="color:#c9a84c;">Track pickup</a>` : ''))
          + note(r.refund_method === 'wallet'
            ? `Your ${rs(r.refund_paise)}${r.wallet_bonus_rupees ? ` + ₹${r.wallet_bonus_rupees} bonus` : ''} store credit is emailed when the books reach us (usually 2–3 days after pickup).`
            : `Your refund of ${rs(r.refund_paise)} is issued when the books reach us (usually 2–3 days after pickup), not at pickup.`);
      }
    } else {
      head = badge('⏳ Return requested', '#e8a030');
      body = note('We are booking a courier to collect the books. This page shows the pickup tracking number as soon as the courier accepts — we also send it by email and WhatsApp.');
    }
    return `
      <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);">
        ${head}${books}${body}
      </div>`;
  }

  // ── Update delivery address (one-time, only before the order ships) ────────
  const ADDR_LOCKED_STATUSES = ['shipped','in_transit','out_for_delivery','delivered','rto','undelivered','lost','cancelled','refunded'];
  function canEditOrderAddress(order) {
    if (!order) return false;
    if (order.tracking_id) return false;
    if (order.shipped_at) return false;
    if (ADDR_LOCKED_STATUSES.includes(String(order.status || '').toLowerCase())) return false;
    if (order.address_updated_by_customer_at) return false;
    return true;
  }

  function addressUpdateBlock(order) {
    if (order.address_updated_by_customer_at) {
      return `<div style="margin-top:0.5rem;font-size:0.6rem;color:#6dbf6d;">✓ Address updated (one-time change used).</div>`;
    }
    if (!canEditOrderAddress(order)) return '';
    const oid = order.razorpay_order_id || order.id;
    const q   = order.customer_email || order.customer_phone || '';
    return `
      <div id="addr-wrap-${escJs(order.id)}" style="margin-top:0.5rem;">
        <button type="button" data-oid="${escHtmlAttr(oid)}" data-q="${escHtmlAttr(q)}"
          onclick="iacShowAddrEditor(this)"
          style="background:transparent;border:1px solid rgba(201,168,76,0.4);color:#c9a84c;
                 padding:0.4rem 0.85rem;font-size:0.54rem;letter-spacing:0.14em;text-transform:uppercase;
                 cursor:pointer;font-family:'Montserrat',sans-serif;">✏️ Update delivery address</button>
        <span style="font-size:0.58rem;color:#7a6330;margin-left:0.5rem;">You can change this once, before it ships.</span>
        <div class="addr-form" style="display:none;margin-top:0.55rem;">
          <textarea class="addr-input" rows="3" placeholder="Full address with area, city, state and pincode"
            style="width:100%;box-sizing:border-box;background:#0d0b08;border:1px solid rgba(201,168,76,0.22);
                   color:#f0e8d8;padding:0.55rem 0.7rem;font-family:inherit;font-size:0.74rem;resize:vertical;">${escHtml(order.customer_address || '')}</textarea>
          <div style="display:flex;gap:0.4rem;margin-top:0.45rem;">
            <button type="button" onclick="iacSaveAddr(this)"
              style="background:#c9a84c;border:1px solid #c9a84c;color:#1a1408;padding:0.45rem 0.9rem;
                     font-size:0.54rem;letter-spacing:0.14em;text-transform:uppercase;font-weight:600;cursor:pointer;font-family:'Montserrat',sans-serif;">Save</button>
            <button type="button" onclick="iacHideAddrEditor(this)"
              style="background:transparent;border:1px solid rgba(160,144,128,0.3);color:#a09080;padding:0.45rem 0.9rem;
                     font-size:0.54rem;letter-spacing:0.14em;text-transform:uppercase;cursor:pointer;font-family:'Montserrat',sans-serif;">Cancel</button>
          </div>
          <div class="addr-msg" style="margin-top:0.4rem;font-size:0.62rem;display:none;"></div>
        </div>
      </div>`;
  }

  window.iacShowAddrEditor = function (btn) {
    const wrap = btn.closest('[id^="addr-wrap-"]');
    wrap.querySelector('.addr-form').style.display = '';
    btn.style.display = 'none';
  };
  window.iacHideAddrEditor = function (btn) {
    const wrap = btn.closest('[id^="addr-wrap-"]');
    wrap.querySelector('.addr-form').style.display = 'none';
    const editBtn = wrap.querySelector('button[data-oid]');
    if (editBtn) editBtn.style.display = '';
  };
  window.iacSaveAddr = async function (btn) {
    const wrap = btn.closest('[id^="addr-wrap-"]');
    const editBtn = wrap.querySelector('button[data-oid]');
    const msg = wrap.querySelector('.addr-msg');
    const address = (wrap.querySelector('.addr-input')?.value || '').trim();
    if (address.length < 12 || !/\b[1-9]\d{5}\b/.test(address)) {
      msg.style.display = ''; msg.style.color = '#e06060';
      msg.textContent = address.length < 12
        ? 'Please enter a complete address (with city and pincode).'
        : 'Please include your 6-digit pincode in the address.';
      return;
    }
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Saving…';
    msg.style.display = 'none';
    try {
      const res = await fetch('/.netlify/functions/update-order-address', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: editBtn.dataset.oid, q: editBtn.dataset.q, address }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) throw new Error(json.error || 'Could not update the address.');
      wrap.innerHTML = `<div style="font-size:0.62rem;color:#6dbf6d;line-height:1.6;">✓ Address updated — we'll ship here. This can only be changed once.</div>`;
    } catch (err) {
      msg.style.display = ''; msg.style.color = '#e06060';
      msg.textContent = err.message;
      btn.disabled = false; btn.textContent = orig;
    }
  };

  // ── Request a replacement ───────────────────────────────────────────────
  // The store replaces, it does not take returns. One form, one dropdown:
  //   defective  (misprint, torn/missing pages, binding)  → request-replacement
  //   wrong_book                                           → request-replacement
  //   missing    (book not in the parcel)                  → report-missing-books
  // Defective and wrong book are open for 7 days after delivery; a missing book
  // can be reported any time after delivery, as before.
  const REPLACEMENT_WINDOW_DAYS = 7;
  function replacementWindowInfo(order) {
    const t = order.delivered_at ? new Date(order.delivered_at).getTime() : NaN;
    if (!Number.isFinite(t)) return { eligible: false, daysLeft: 0 };
    const msLeft = t + REPLACEMENT_WINDOW_DAYS * 86400000 - Date.now();
    return { eligible: msLeft >= 0, daysLeft: Math.max(0, Math.ceil(msLeft / 86400000)) };
  }

  function replacementRequestBlock(order) {
    const status = String(order.status || '').toLowerCase();
    const items = Array.isArray(order.cart_items) ? order.cart_items : [];

    if (order.replacement_order_id) {
      return `
        <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);">
          <span style="font-size:0.56rem;letter-spacing:0.14em;text-transform:uppercase;
                       padding:0.28rem 0.7rem;border:1px solid rgba(109,191,109,0.4);color:#6dbf6d;">
            🔄 Replacement created
          </span>
          <span style="font-size:0.62rem;color:#a09080;margin-left:0.5rem;">
            Order <strong style="color:#c9a84c;">${escHtml(order.replacement_order_id)}</strong> is on the way.
          </span>
        </div>`;
    }
    // Already reported — show a confirmation note instead of the form.
    if (items.some(i => i && i._missing)) {
      const flagged = items.filter(i => i && i._missing).map(i => i.title || i.name).filter(Boolean);
      return `
        <div style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);">
          <span style="font-size:0.56rem;letter-spacing:0.14em;text-transform:uppercase;
                       padding:0.28rem 0.7rem;border:1px solid rgba(232,160,48,0.4);color:#e8a030;">
            📦 Missing book reported
          </span>
          <span style="font-size:0.62rem;color:#a09080;margin-left:0.5rem;line-height:1.5;">
            ${escHtml(flagged.join(', '))} — our team will be in touch. Check your email &amp; WhatsApp.
          </span>
        </div>`;
    }
    if (status !== 'delivered' || order.return_request_status) return '';
    // A free replacement is itself not replaced again from here.
    if (isReplacementOrderClient(order)) return '';

    const lineItems = items
      .map(i => ({ title: String(i.title || i.name || '').trim(), qty: Math.max(1, Number(i.qty) || 1) }))
      .filter(i => i.title);
    if (!lineItems.length) return '';

    const win = replacementWindowInfo(order);
    const closedNote = win.eligible ? '' : ' (closed — 7 days after delivery)';
    // Stock clearance books (server: get-my-orders no_return_titles): no
    // returns, only replacements. request-return refuses them anyway.
    const noRet = new Set(Array.isArray(order.no_return_titles) ? order.no_return_titles : []);
    const allNoRet = lineItems.every(it => noRet.has(it.title));
    // Paid for on an earlier order, so this row has nothing to refund
    // (request-return refuses it): a person helps instead. Replacing works.
    const freeCopy = isFreeCopyClient(order);
    const returnNote = freeCopy ? ' (please raise a support ticket)' : allNoRet ? ' (not available — stock clearance sale)' : closedNote;
    // Books not replaced either (server: no_replacement_titles, e.g. Belonging).
    const noRepl = new Set(Array.isArray(order.no_replacement_titles) ? order.no_replacement_titles : []);
    const allNoRepl = lineItems.every(it => noRepl.has(it.title));
    const replNote = allNoRepl ? ' (not available for this book)' : closedNote;
    const oid = order.razorpay_order_id || order.id;
    const q   = order.customer_email || order.customer_phone || '';
    const field = 'width:100%;box-sizing:border-box;background:#0d0b08;border:1px solid rgba(201,168,76,0.22);color:#f0e8d8;padding:0.5rem 0.7rem;font-family:inherit;font-size:0.72rem;';
    return `
      <div id="miss-wrap-${escJs(order.id)}" data-cod-upi="${escHtmlAttr(missUpiFieldHtml(order) ? '1' : '')}" style="margin-top:0.9rem;padding-top:0.9rem;border-top:1px solid rgba(201,168,76,0.08);">
        <div style="font-size:0.6rem;letter-spacing:0.16em;text-transform:uppercase;color:#c9a84c;margin-bottom:0.4rem;">↩ Return or replace</div>
        <div style="font-size:0.62rem;color:#a09080;line-height:1.5;margin-bottom:0.6rem;">
          Return any book within 7 days of delivery for a full refund — we collect it from you${freeCopy ? '. This parcel was paid for on an earlier order, so <a href="/support/?order=' + encodeURIComponent(oid) + '" style="color:#c9a84c;">raise a support ticket</a> to return a book from it' : ' (Cash on Delivery orders are refunded as store credit)'}. A defective, misprinted, wrong or missing book is replaced free of charge.
          ${win.eligible ? `<span style="color:#7a6330;">${win.daysLeft} day${win.daysLeft === 1 ? '' : 's'} left to return or replace.</span>` : ''}
        </div>
        ${noRepl.size ? `<div style="font-size:0.62rem;color:#e8a030;line-height:1.5;margin-bottom:0.6rem;">🏷️ No returns or replacements — ${escHtml([...noRepl].join(', '))}.</div>` : ''}
        ${[...noRet].some(t => !noRepl.has(t)) ? `<div style="font-size:0.62rem;color:#e8a030;line-height:1.5;margin-bottom:0.6rem;">🏷️ Stock clearance sale: no returns, only replacements — ${escHtml([...noRet].filter(t => !noRepl.has(t)).join(', '))}.</div>` : ''}
        <select class="repl-reason" onchange="iacReplReasonChanged(this)" style="${field}font-size:0.76rem;padding:0.6rem 0.7rem;margin-bottom:0.6rem;">
          <option value="">Choose what you need…</option>
          <option value="return"${win.eligible && !allNoRet && !freeCopy ? '' : ' disabled'}>Return for a refund${returnNote}</option>
          <option value="defective"${win.eligible && !allNoRepl ? '' : ' disabled'}>Defective book / misprint${replNote}</option>
          <option value="wrong_book"${win.eligible && !allNoRepl ? '' : ' disabled'}>Wrong book received${replNote}</option>
          <option value="missing"${allNoRepl ? ' disabled' : ''}>Book missing from the parcel${allNoRepl ? ' (not available for this book)' : ''}</option>
        </select>
        <div class="repl-body" style="display:none;">
          <div class="repl-which" style="font-size:0.62rem;color:#a09080;line-height:1.5;margin-bottom:0.5rem;">Tap the book(s) that need replacing.</div>
          <div class="miss-books" style="display:flex;flex-direction:column;gap:0.4rem;margin-bottom:0.7rem;">
            ${lineItems.map(it => `
              <div class="miss-row" data-title="${escHtmlAttr(it.title)}" data-max="${it.qty}"${noRet.has(it.title) ? ' data-noret="1"' : ''} style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;">
                <button type="button" data-on="0" onclick="iacToggleMissBook(this)"
                  style="flex:1;min-width:60%;text-align:left;background:#0d0b08;border:1px solid rgba(201,168,76,0.22);color:#f0e8d8;
                         padding:0.55rem 0.8rem;font-size:0.74rem;cursor:pointer;font-family:inherit;transition:all 0.15s;">
                  <span style="display:inline-block;width:1.1rem;">☐</span> ${escHtml(it.title)}${it.qty > 1 ? ` <span style="color:#a09080;">(ordered ${it.qty})</span>` : ''}
                </button>
                ${it.qty > 1 ? `<label style="font-size:0.64rem;color:#a09080;display:flex;align-items:center;gap:0.25rem;">Qty
                  <select class="miss-qty" disabled style="background:#0d0b08;border:1px solid rgba(201,168,76,0.22);color:#f0e8d8;padding:0.3rem;font-family:inherit;font-size:0.72rem;">
                    ${Array.from({ length: it.qty }, (_, k) => k + 1).map(n => `<option value="${n}"${n === it.qty ? ' selected' : ''}>${n}</option>`).join('')}
                  </select></label>` : ''}
              </div>`).join('')}
          </div>
          <div class="repl-upi-slot" style="display:none;">${missUpiFieldHtml(order)}</div>
          ${returnRefundFieldsHtml(order)}
          <textarea class="miss-comment" rows="2" maxlength="500" required placeholder="Required — what happened? e.g. pages 40–56 are blank"
            style="${field}resize:vertical;margin-bottom:0.6rem;"></textarea>
          <div class="repl-photos-wrap" style="margin-bottom:0.6rem;">
            <div style="font-size:0.6rem;color:#a09080;margin-bottom:0.3rem;">Photo evidence (required, 1–3 photos) — parcel, label and received books</div>
            <input class="repl-photos" type="file" accept="image/jpeg,image/png,image/webp" multiple required aria-required="true" style="width:100%;color:#a09080;font-size:0.7rem;"/>
          </div>
          <button class="repl-submit" data-id="${escHtmlAttr(order.id)}" data-oid="${escHtmlAttr(oid)}" data-q="${escHtmlAttr(q)}" onclick="iacSubmitReplacementRequest(this)"
            style="font-family:'Montserrat',sans-serif;font-size:0.56rem;letter-spacing:0.16em;text-transform:uppercase;
                   padding:0.6rem 1rem;background:rgba(109,191,109,0.08);border:1px solid rgba(109,191,109,0.45);
                   color:#6dbf6d;cursor:pointer;">
            Request free replacement
          </button>
          <div class="miss-msg" style="margin-top:0.6rem;font-size:0.66rem;display:none;"></div>
        </div>
      </div>`;
  }

  window.iacReplReasonChanged = function (sel) {
    const wrap = sel.closest('[id^="miss-wrap-"]');
    const r = sel.value;
    wrap.querySelector('.repl-body').style.display = r ? '' : 'none';
    wrap.querySelector('.repl-upi-slot').style.display = r === 'missing' ? '' : 'none';
    wrap.querySelector('.repl-photos-wrap').style.display = r === 'return' ? 'none' : '';
    wrap.querySelector('.ret-refund').style.display = r === 'return' ? '' : 'none';
    wrap.querySelector('.repl-submit').textContent = r === 'return' ? 'Request return & pickup' : 'Request free replacement';
    // Clearance books can be replaced but not returned: hide them for a return.
    wrap.querySelectorAll('.miss-row[data-noret="1"]').forEach(row => {
      row.style.display = r === 'return' ? 'none' : '';
      const b = row.querySelector('button');
      if (r === 'return' && b && b.dataset.on === '1') iacToggleMissBook(b);
    });
    if (r === 'return') {
      wrap.querySelector('.repl-which').textContent = 'Tap the book(s) you want to return.';
      wrap.querySelector('.miss-comment').placeholder = 'Optional — why are you returning it? It helps us improve.';
      return;
    }
    wrap.querySelector('.repl-which').textContent = r === 'missing'
      ? 'Tap the book(s) that were missing from your parcel.'
      : r === 'wrong_book' ? 'Tap the book(s) you ordered that were sent wrong.'
      : 'Tap the book(s) that are defective or misprinted.';
    wrap.querySelector('.miss-comment').placeholder = r === 'missing'
      ? 'Required — what happened? e.g. the packet was open and one book was missing'
      : r === 'wrong_book' ? 'Required — which book did you receive instead?'
      : 'Required — what is wrong? e.g. pages 40–56 are blank, or the binding came apart';
  };

  // Phone photos are often several MB; the endpoint takes up to 2 MB each.
  function iacShrinkPhoto(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.82));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`"${file.name}" could not be read as an image.`)); };
      img.src = url;
    });
  }

  // How a return is refunded, decided by how the order was paid (the server's
  // own answer, get-my-orders return_refund_method): prepaid goes back to the
  // original payment method, Cash on Delivery is store credit only.
  function returnRefundFieldsHtml(order) {
    const wallet = (order.return_refund_method || (isCodOrder(order) ? 'wallet' : 'original')) === 'wallet';
    return `
      <div class="ret-refund" style="display:none;margin-bottom:0.6rem;border:1px solid rgba(201,168,76,0.22);padding:0.5rem 0.7rem;">
        <div style="font-size:0.72rem;color:#f0e8d8;">${wallet ? 'Refund as store credit' : 'Refund to your original payment method'}</div>
        <div style="font-size:0.62rem;color:#a09080;line-height:1.5;margin-top:0.2rem;">${wallet
          ? 'Cash on Delivery orders are refunded in Ink &amp; Chai store credit only: a code for your next order, valid 6 months.'
          : 'Back to the card, UPI or wallet you paid with.'}</div>
        <div style="font-size:0.6rem;color:#7a6330;line-height:1.5;margin-top:0.4rem;">The ${wallet ? 'credit' : 'refund'} is issued when the books reach us — usually 2–3 days after the courier collects them.</div>
      </div>`;
  }

  window.iacSubmitReturn = async function (btn) {
    const wrap = btn.closest('[id^="miss-wrap-"]');
    const msg = wrap.querySelector('.miss-msg');
    const say = (t) => { msg.style.display = ''; msg.style.color = '#e06060'; msg.textContent = t; };
    const picked = [...wrap.querySelectorAll('.miss-books .miss-row')]
      .filter(row => row.querySelector('button')?.dataset.on === '1')
      .map(row => {
        const max = Math.max(1, Number(row.dataset.max) || 1);
        return { title: row.dataset.title, qty: Math.min(max, Math.max(1, Number(row.querySelector('.miss-qty')?.value) || max)) };
      });
    if (!picked.length) return say('Please tap the book(s) you want to return.');
    const note = (wrap.querySelector('.miss-comment').value || '').trim();

    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Sending…';
    msg.style.display = 'none';
    try {
      const sb = getSB();
      let token = '';
      try { token = (await sb?.auth.getSession())?.data?.session?.access_token || ''; } catch (e) {}
      if (!token) throw new Error('Please sign in again to request a return.');
      const res = await fetch('/.netlify/functions/request-return', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ order_id: btn.dataset.id, items: picked, reason: note || 'Returned within 7 days' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not request the return.');
      }
      wrap.innerHTML = `
        <div style="padding-top:0.2rem;">
          <span style="font-size:0.56rem;letter-spacing:0.14em;text-transform:uppercase;padding:0.28rem 0.7rem;border:1px solid rgba(232,160,48,0.4);color:#e8a030;">⏳ Return requested</span>
          <div style="font-size:0.66rem;color:#a09080;line-height:1.6;margin-top:0.5rem;">${escHtml(data.message || '')}</div>
        </div>`;
      // The pickup is booked in the background; show the AWB once it is.
      setTimeout(() => { try { loadMyOrders(); } catch (e) {} }, 45000);
    } catch (e) {
      say(e.message);
      btn.disabled = false; btn.textContent = orig;
    }
  };

  window.iacSubmitReplacementRequest = async function (btn) {
    const wrap = btn.closest('[id^="miss-wrap-"]');
    const reason = wrap.querySelector('.repl-reason').value;
    if (reason === 'return') return window.iacSubmitReturn(btn);
    if (reason === 'missing') return window.iacReportMissing(btn);
    const msg = wrap.querySelector('.miss-msg');
    const say = (t) => { msg.style.display = ''; msg.style.color = '#e06060'; msg.textContent = t; };
    if (!reason) return say('Please choose a reason.');
    const picked = [...wrap.querySelectorAll('.miss-books .miss-row')]
      .filter(row => row.querySelector('button')?.dataset.on === '1')
      .map(row => {
        const max = Math.max(1, Number(row.dataset.max) || 1);
        const qty = Math.min(max, Math.max(1, Number(row.querySelector('.miss-qty')?.value) || max));
        return { title: row.dataset.title, qty };
      });
    if (!picked.length) return say('Please tap the book(s) that need replacing.');
    const commentEl = wrap.querySelector('.miss-comment');
    const note = (commentEl.value || '').trim();
    if (note.length < 10) { commentEl.focus(); return say('Please tell us what happened (at least 10 characters).'); }

    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Sending…';
    msg.style.display = 'none';
    try {
      const photos = await window.IACClaimEvidence.read(wrap.querySelector('.repl-photos'), iacShrinkPhoto);
      const sb = getSB();
      let token = '';
      try { token = (await sb?.auth.getSession())?.data?.session?.access_token || ''; } catch (e) {}
      const res = await fetch('/.netlify/functions/request-replacement', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: `Bearer ${token}` } : {}),
        body: JSON.stringify({ original_order_id: btn.dataset.oid, q: btn.dataset.q, reason, note, photos, items: picked }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not request the replacement.');
      wrap.innerHTML = `
        <div style="padding-top:0.2rem;">
          <span style="font-size:0.56rem;letter-spacing:0.14em;text-transform:uppercase;
                       padding:0.28rem 0.7rem;border:1px solid rgba(109,191,109,0.4);color:#6dbf6d;">✓ Replacement requested</span>
          <span style="font-size:0.62rem;color:#a09080;margin-left:0.5rem;line-height:1.5;">
            📦 Free replacement order <strong style="color:#c9a84c;">${escHtml(data.replacement_order_id)}</strong> has been created — it ships at no charge.
            Keep the original copy until it arrives, in case we need to inspect it.
          </span>
        </div>`;
    } catch (e) {
      say(e.message);
      btn.disabled = false; btn.textContent = orig;
    }
  };

  // Mirrors netlify/functions/utils/order-payment-kind.js CLAUSE FOR CLAUSE, and
  // fails closed the same way: partial COD has a deposit captured online, so it
  // refunds to that instrument and is NOT treated as COD here.
  //
  // The mirror has to be exact now that the UPI ID is required rather than
  // offered. It used to be enough to be roughly right: the server re-checked
  // and discarded anything it did not need, so the worst a disagreement cost
  // was a field shown needlessly. Since the server started REFUSING a COD
  // report with no handle, a browser that reads the same order as prepaid hides
  // the field and leaves the customer looking at an error about a box that is
  // not on their screen. `payment_type` and `payment_status` were the two
  // clauses this copy was missing.
  //
  // get-my-orders returns the whole row, so every field the server reads is
  // here to read. If these two ever drift again, the server's answer is the
  // right one and this is the copy that is wrong.
  function isCodOrder(order) {
    const persisted = String(order?.shipment_payment_type || '').toLowerCase();
    if (persisted === 'cod') return true;
    if (persisted === 'prepaid' || persisted === 'partial_cod') return false;
    const items = Array.isArray(order?.cart_items) ? order.cart_items : [];
    const metaItem = items.find(i => i && (i._payment || i.__payment));
    const meta = metaItem?._payment || metaItem?.__payment || {};
    const mode = String(meta.mode || meta.payment_type || '').toLowerCase();
    if (mode === 'partial_cod' || mode === 'prepaid' || mode === 'online') return false;
    if (mode === 'cod') return true;
    const status = String(order?.status || '').toLowerCase();
    if (status === 'partial_cod_pending') return false;
    if (status === 'cod_pending' || status === 'cod_awaiting_confirmation') return true;
    if (order?.payment_status) return false;
    if (String(order?.razorpay_payment_id || '').trim()) return false;
    return status === 'shipped' || status === 'delivered';
  }

  // A COD parcel was never paid for online, so if the missing book cannot be
  // arranged there is no instrument to refund to. REQUIRED, COD only: the
  // report is the one moment the customer is still engaged, and a handle asked
  // for afterwards — from someone who believes the matter is settled — mostly
  // never comes, leaving the money owed for a book that never shipped with
  // nowhere to go. report-missing-books refuses the report without it.
  function missUpiFieldHtml(order) {
    // The server's flag (get-my-orders) wins; the mirror is only a fallback for
    // a response from before the flag existed.
    const required = ('refund_upi_required' in order) ? !!order.refund_upi_required : isCodOrder(order);
    if (!required) return '';
    return `
      <div style="border:1px solid rgba(201,168,76,0.25);background:rgba(201,168,76,0.05);padding:0.6rem 0.7rem;margin-bottom:0.6rem;">
        <div style="font-size:0.62rem;color:#f0e8d8;margin-bottom:0.3rem;">Your UPI ID <span style="color:#e8a030;">(required)</span></div>
        <div style="font-size:0.62rem;color:#a09080;line-height:1.5;margin-bottom:0.45rem;">
          We'll send the missing book free of charge. But this order was Cash on Delivery — there is
          no online payment for us to reverse — so if we can't arrange the book, your UPI ID is the
          only way we can refund what it cost you. Please add it now so we never have to come back and ask.
        </div>
        <input class="miss-upi" type="text" inputmode="email" autocomplete="off" maxlength="128" required aria-required="true" placeholder="e.g. 9876543210@ybl"
          style="width:100%;box-sizing:border-box;background:#0d0b08;border:1px solid rgba(201,168,76,0.22);color:#f0e8d8;
                 padding:0.45rem 0.6rem;font-family:inherit;font-size:0.72rem;"/>
      </div>`;
  }

  window.iacToggleMissBook = function (btn) {
    const on = btn.dataset.on === '1';
    btn.dataset.on = on ? '0' : '1';
    btn.querySelector('span').textContent = on ? '☐' : '☑';
    btn.style.background = on ? '#0d0b08' : 'rgba(201,168,76,0.16)';
    btn.style.borderColor = on ? 'rgba(201,168,76,0.22)' : '#c9a84c';
    btn.style.color = on ? '#f0e8d8' : '#c9a84c';
    const sel = btn.closest('.miss-row')?.querySelector('.miss-qty');
    if (sel) sel.disabled = (btn.dataset.on !== '1');
  };

  window.iacReportMissing = async function (btn) {
    const wrap = btn.closest('[id^="miss-wrap-"]');
    const msg  = wrap.querySelector('.miss-msg');
    const missing = [...wrap.querySelectorAll('.miss-books .miss-row')]
      .filter(row => row.querySelector('button')?.dataset.on === '1')
      .map(row => {
        const title = row.dataset.title;
        const max = Math.max(1, Number(row.dataset.max) || 1);
        const sel = row.querySelector('.miss-qty');
        const qty = Math.min(max, Math.max(1, Number(sel?.value) || max));
        return { title, qty };
      });
    if (!missing.length) {
      msg.style.display = ''; msg.style.color = '#e06060';
      msg.textContent = 'Please tap the book(s) that were missing.';
      return;
    }
    // COD only: the field is rendered only for those orders, and where it is
    // rendered it is required. The server enforces it too — this is here so the
    // customer hears it before the round trip, with the cursor in the box.
    const upiEl = wrap.querySelector('.miss-upi');
    if (upiEl && !upiEl.value.trim()) {
      msg.style.display = ''; msg.style.color = '#e06060';
      msg.textContent = 'Please add your UPI ID — this order was Cash on Delivery, so it is the only way we can refund you if the book cannot be arranged.';
      upiEl.focus();
      return;
    }
    // A written account is required — it's the only way we learn what actually
    // happened (packet open, wrong book swapped in, seal broken, etc.).
    const commentEl = wrap.querySelector('.miss-comment');
    const commentText = (commentEl?.value || '').trim();
    if (commentText.length < 10) {
      msg.style.display = ''; msg.style.color = '#e06060';
      msg.textContent = 'Please tell us what happened (at least 10 characters) — e.g. "the packet was open and one book was missing".';
      commentEl?.focus();
      return;
    }

    const confirmLines = missing.map(m => m.qty > 1 ? `${m.title} ×${m.qty}` : m.title);
    if (!confirm(`Report that ${missing.length > 1 ? 'these were' : 'this was'} missing from your parcel?\n\n• ${confirmLines.join('\n• ')}`)) return;

    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Sending…';
    msg.style.display = 'none';
    try {
      const photos = await window.IACClaimEvidence.read(wrap.querySelector('.repl-photos'), iacShrinkPhoto);
      const res = await fetch('/.netlify/functions/report-missing-books', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: btn.dataset.oid, q: btn.dataset.q, missing, photos, comment: commentText,
          upi_id: (upiEl?.value || '').trim(),
        }),
      });
      const json = await res.json().catch(() => ({}));
      // The server insists on a UPI ID this page did not ask for. Put the box
      // on screen rather than leave the customer reading about a field that is
      // not there (they typed it into the comment instead).
      if (json.need_upi && !wrap.querySelector('.miss-upi')) {
        const holder = document.createElement('div');
        holder.innerHTML = missUpiFieldHtml({ refund_upi_required: true });
        wrap.querySelector('.miss-comment')?.before(holder.firstElementChild);
        msg.style.display = ''; msg.style.color = '#e06060';
        msg.textContent = 'Please add your UPI ID in the box above — this order was Cash on Delivery, so it is the only way we can refund you if the book cannot be arranged.';
        wrap.querySelector('.miss-upi')?.focus();
        btn.disabled = false; btn.textContent = orig;
        return;
      }
      if (!res.ok || !json.success) throw new Error(json.error || 'Could not submit your report.');
      wrap.innerHTML = `
        <div style="padding-top:0.2rem;">
          <span style="font-size:0.56rem;letter-spacing:0.14em;text-transform:uppercase;
                       padding:0.28rem 0.7rem;border:1px solid rgba(109,191,109,0.4);color:#6dbf6d;">✓ Reported</span>
          <span style="font-size:0.62rem;color:#a09080;margin-left:0.5rem;line-height:1.5;">
            Thanks — we've noted <strong style="color:#c9a84c;">${escHtml((Array.isArray(json.missing) && json.missing.length ? json.missing : confirmLines).join(', '))}</strong> as missing.
            ${json.replacement_order_id
              ? `📦 A free replacement order <strong style="color:#c9a84c;">${escHtml(json.replacement_order_id)}</strong> has been created — it ships at no charge.`
              : `You'll get a confirmation by email &amp; WhatsApp and our team will reach out.`}
          </span>
        </div>`;
    } catch (err) {
      msg.style.display = ''; msg.style.color = '#e06060';
      msg.textContent = err.message;
      btn.disabled = false; btn.textContent = orig;
    }
  };

  // ── Cancel Return Request ──────────────────────────────────────────────────
  window.iacCancelReturn = async function (orderId) {
    if (!confirm('Cancel your return request?\n\nYou can submit a new one anytime within the 7-day window.')) return;
    const sb = getSB();
    if (!sb || !currentUser) return;

    try {
      const { data: { session } } = await sb.auth.getSession();
      const res = await fetch('/.netlify/functions/cancel-return', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token || ''}`,
        },
        body: JSON.stringify({ order_id: orderId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Could not cancel return request.');
      loadMyOrders();
    } catch (err) {
      alert('Error: ' + err.message);
    }
  };

  // ── Wishlist ───────────────────────────────────────────────────────────────
  const WISH_KEY = 'iac_wishlist';

  window.getWishlist = function () {
    try { return JSON.parse(localStorage.getItem(WISH_KEY) || '[]'); } catch { return []; }
  };

  window.toggleWishlist = function (book) {
    const list = getWishlist();
    const idx  = list.findIndex(b => b.url === book.url);
    if (idx >= 0) {
      list.splice(idx, 1);
      if (window.showToast) showToast('Removed from wishlist');
    } else {
      list.push({ url: book.url, title: book.title || book.t, img: book.img, price: book.price || book.p });
      if (window.showToast) showToast('Added to wishlist ♥');
    }
    localStorage.setItem(WISH_KEY, JSON.stringify(list));
    updateWishBtns(book.url);
  };

  window.isWishlisted = function (url) {
    return getWishlist().some(b => b.url === url);
  };

  function updateWishBtns(url) {
    document.querySelectorAll(`.wish-btn[data-url="${CSS.escape(url)}"]`).forEach(btn => {
      btn.classList.toggle('wishlisted', isWishlisted(url));
      btn.title = isWishlisted(url) ? 'Remove from wishlist' : 'Save to wishlist';
    });
  }

  // ── Pincode checker ────────────────────────────────────────────────────────
  const EXPRESS_PINCODES = new Set([
    '110001','110002','110003','110004','110005','110006','110007','110008','110009','110010',
    '110011','110012','110013','110014','110015','110016','110017','110018','110019','110020',
    '110021','110022','110023','110024','110025','110026','110027','110028','110029','110030',
    '110031','110032','110033','110034','110035','110036','110037','110038','110039','110040',
    '110041','110042','110043','110044','110045','110046','110047','110048','110049','110050',
    '110051','110052','110053','110054','110055','110056','110057','110058','110059','110060',
    '110061','110062','110063','110064','110065','110066','110067','110068','110069','110070',
    '110071','110072','110073','110074','110075','110076','110077','110078','110079','110080',
    '110081','110082','110083','110084','110085','110086','110087','110088','110089','110090',
    '110091','110092','110093','110094','110095','110096','110097',
    '201301','201302','201303','201304','201305','201306','201307','201308','201309','201310',
    '122001','122002','122003','122004','122010','122011','122015','122016','122017','122018',
    '122022','122051','122052','122053','122054',
  ]);

  window.checkPincode = function () {
    const pin = (document.getElementById('pincodeInput')?.value || '').replace(/\D/g, '');
    const res = document.getElementById('pincodeResult');
    if (!res) return;
    if (pin.length !== 6) {
      res.innerHTML = '<span style="color:#e06060;">Please enter a valid 6-digit pincode.</span>';
      return;
    }
    if (EXPRESS_PINCODES.has(pin)) {
      res.innerHTML = `
        <span style="color:#6dbf6d;">✓ We deliver to <strong>${pin}</strong>!</span>
        <span style="color:#a09080;font-size:0.68rem;margin-left:0.5rem;">Estimated delivery: 1–3 days</span>`;
    } else {
      res.innerHTML = `
        <span style="color:#c9a84c;">✓ We deliver to <strong>${pin}</strong>!</span>
        <span style="color:#a09080;font-size:0.68rem;margin-left:0.5rem;">Estimated delivery: 4–7 days via courier</span>`;
    }
  };

  // ── Helpers ────────────────────────────────────────────────────────────────
  function removeModal(id) {
    document.getElementById(id)?.remove();
  }

  function escHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function escHtmlAttr(s) {
    return escHtml(s).replace(/"/g, '&quot;');
  }

  // Route same-site covers through Netlify Image CDN (resize + webp) to cut
  // image bandwidth. Leaves data:, external, and legacy image-proxy untouched.
  function iacImg(src, w) {
    var s = String(src || '');
    if (!s || s.startsWith('data:')) return s;
    var p = s.replace(/^https?:\/\/inkandchai\.in/i, '');
    if (!(p.startsWith('/images/') || p.startsWith('/spimg/') || p.startsWith('/.netlify/functions/image-proxy'))) return s;
    return '/.netlify/images?url=' + encodeURIComponent(p) + '&w=' + w + '&fm=webp&q=72';
  }

  function escJs(s) {
    return String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n');
  }

  // ── Bootstrap ──────────────────────────────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

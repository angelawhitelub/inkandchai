/**
 * Did this visitor arrive from a Google Ads click?
 *
 * Loaded on every storefront page. When a landing URL carries gclid / gbraid /
 * wbraid it is remembered here (90 days, Google's click window), so the answer
 * survives the visitor browsing a few pages before checkout. The Google tag's
 * own _gcl_* cookies are checked too.
 *
 * Checkout sends window.iacAdClick() with the order: 'gclid:<id>' (or gbraid /
 * wbraid), or 'none'. The Google Ads retraction feed uses it to skip orders
 * Google never counted as conversions -- retracting those is what filled the
 * daily upload with "This conversion doesn't exist" errors. See
 * netlify/functions/utils/ad-click.js.
 */
(function () {
  'use strict';
  var KEY = 'iac_ad_click';
  var TTL = 90 * 86400000;
  var ID = /^[A-Za-z0-9_.\-]{8,200}$/;

  function remember() {
    try {
      var p = new URLSearchParams(location.search);
      var kinds = ['gclid', 'gbraid', 'wbraid'];
      for (var i = 0; i < kinds.length; i++) {
        var v = p.get(kinds[i]);
        if (v && ID.test(v)) {
          localStorage.setItem(KEY, JSON.stringify({ v: kinds[i] + ':' + v, t: Date.now() }));
          return;
        }
      }
    } catch (e) { /* storage blocked */ }
  }

  function cookie(name) {
    var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  // _gcl_aw = "GCL.<timestamp>.<gclid>", _gcl_gb = "GCL.<timestamp>.<gbraid>".
  function fromCookie(name, kind) {
    var parts = cookie(name).split('.');
    var id = parts.slice(2).join('.');
    return id && ID.test(id) ? kind + ':' + id : '';
  }

  window.iacAdClick = function () {
    try {
      var s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (s && s.v && Date.now() - s.t < TTL) return s.v;
    } catch (e) { /* fall through to cookies */ }
    return fromCookie('_gcl_aw', 'gclid') || fromCookie('_gcl_gb', 'gbraid') || 'none';
  };

  remember();

  // ── Where did this visitor come from? (owner, 18 Dec 2026) ───────────────
  // Instagram, Google search, WhatsApp... sent with the order so the admin's
  // Order Sources tab can say. The last real source in 30 days wins, as in
  // Google Analytics: coming back by typing the address does not erase it.
  // Kept on the visitor's own device; names only, never the click ids.
  var SRC = 'iac_src';
  var SRC_TTL = 30 * 86400000;
  var OWN = /(^|\.)inkandchai\.in$/i;
  var PAY = /razorpay|phonepe|paytm|cashfree|billdesk|juspay|payu|ccavenue|npci|bank|3dsecure|cardinalcommerce|arcot|netsafe/i;
  var NAMES = /^(gclid|gbraid|wbraid|gad_source|fbclid|utm_id)$/;
  var VALUES = /^utm_(source|medium|campaign)$/;

  function appName() {
    var ua = navigator.userAgent || '';
    return /Instagram/.test(ua) ? 'Instagram' : /FBAN|FBAV|FB_IAB/.test(ua) ? 'Facebook' : '';
  }
  function tagsOf() {
    var out = [];
    try {
      new URLSearchParams(location.search).forEach(function (v, k) {
        if (NAMES.test(k)) out.push(k);
        else if (VALUES.test(k) && v) out.push(k + '=' + v.replace(/[^\w.-]+/g, '_').slice(0, 60));
      });
    } catch (e) { /* no tags */ }
    return out.slice(0, 8).join(' ');
  }
  function readSource() {
    try {
      var s = JSON.parse(localStorage.getItem(SRC) || 'null');
      return s && s.l && Date.now() - s.l.at < SRC_TTL ? s : null;
    } catch (e) { return null; }
  }
  function noteSource() {
    try {
      var host = '';
      try { host = document.referrer ? new URL(document.referrer).hostname : ''; } catch (e) { host = ''; }
      if (OWN.test(host)) return;                       // moving around our own site
      if (PAY.test(host)) return;                       // back from a payment page
      var t = tagsOf(), a = appName(), s = readSource();
      if (!host && !t && !(a && !s)) return;            // typed the address: keep what we knew
      var now = { r: host.slice(0, 80), t: t, a: a, p: location.pathname.slice(0, 160), at: Date.now() };
      localStorage.setItem(SRC, JSON.stringify({ f: (s && s.f) || now, l: now }));
    } catch (e) { /* storage blocked */ }
  }
  window.iacOrderSource = function () {
    try { return readSource() || { l: { r: '', t: '', a: appName(), p: '', at: Date.now() } }; } catch (e) { return null; }
  };
  noteSource();
})();

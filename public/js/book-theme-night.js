/**
 * "Spiritual night" product page theme (owner, 4 Dec 2026). Loaded by the
 * Worker only on the pages listed in netlify/functions/utils/book-themes.js.
 *
 *   - a starfield behind the page: three depths that drift with scroll, tilt
 *     and the pointer; stars near the pointer or a finger brighten;
 *   - a crescent moon: tap it for a shower of shooting stars, and now and then
 *     one crosses on its own;
 *   - small gold sparks follow the pointer (desktop only);
 *   - a "Night edition" chip in the breadcrumb row.
 *
 * Reduced motion: still stars, no shooting stars, no sparks. The canvas stops
 * drawing while the tab is hidden. Nothing here touches the cart or prices.
 */
(function () {
  'use strict';
  var root = document.documentElement;
  if (root.getAttribute('data-book-theme') !== 'night') return;

  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var fine = window.matchMedia && window.matchMedia('(pointer: fine)').matches;
  var DPR = Math.min(window.devicePixelRatio || 1, 2);

  // ── Sky canvas ──────────────────────────────────────────────────────────
  var canvas = document.createElement('canvas');
  canvas.id = 'bookNightSky';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.insertBefore(canvas, document.body.firstChild);
  var ctx = canvas.getContext('2d');
  var W = 0, H = 0, stars = [], shooters = [];
  var pointer = { x: -9999, y: -9999, on: false };
  var tilt = { x: 0, y: 0 };
  var scrollY = window.scrollY || 0;
  var accent = root.getAttribute('data-book-accent') || 'peer';
  var TINTS = accent === 'aab'
    ? ['255,255,255', '200,255,235', '247,230,173']
    : ['255,255,255', '210,220,255', '247,230,173'];

  function resize() {
    W = window.innerWidth; H = window.innerHeight;
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    var count = Math.round(Math.min(220, Math.max(90, (W * H) / 7000)));
    stars = [];
    for (var i = 0; i < count; i++) {
      var depth = i % 3;                                   // 0 far, 1 mid, 2 near
      stars.push({
        x: Math.random() * W,
        y: Math.random() * H * 1.6,                        // taller than the screen, for scroll drift
        r: [0.55, 0.9, 1.35][depth] * (0.7 + Math.random() * 0.6),
        d: depth,
        tw: Math.random() * Math.PI * 2,                   // twinkle phase
        sp: 0.6 + Math.random() * 1.6,                     // twinkle speed
        tint: TINTS[Math.random() < 0.12 ? 2 : (Math.random() < 0.3 ? 1 : 0)],
      });
    }
    if (reduce) draw(0);
  }

  function shoot(fromX, fromY, burst) {
    var n = burst ? 7 : 1;
    for (var i = 0; i < n; i++) {
      var ang = (Math.PI * (0.72 + Math.random() * 0.16));  // down and to the left
      var speed = 9 + Math.random() * 7;
      shooters.push({
        x: (fromX != null ? fromX : W * (0.55 + Math.random() * 0.45)) + (burst ? (Math.random() - 0.5) * 60 : 0),
        y: (fromY != null ? fromY : H * Math.random() * 0.35) + (burst ? (Math.random() - 0.5) * 40 : 0),
        vx: Math.cos(ang) * speed, vy: Math.sin(ang) * speed,
        life: 0, max: 55 + Math.random() * 30, delay: burst ? i * 7 : 0,
      });
    }
  }

  function draw(t) {
    ctx.clearRect(0, 0, W, H);
    var time = t / 1000;
    for (var i = 0; i < stars.length; i++) {
      var s = stars[i];
      var par = [0.04, 0.09, 0.16][s.d];
      var x = s.x + tilt.x * (s.d + 1) * 6;
      var y = ((s.y - scrollY * par + tilt.y * (s.d + 1) * 6) % (H * 1.6) + H * 1.6) % (H * 1.6);
      if (y > H + 4) continue;
      var a = reduce ? 0.75 : 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(time * s.sp + s.tw));
      var r = s.r;
      if (pointer.on) {
        var dx = x - pointer.x, dy = y - pointer.y, dist = dx * dx + dy * dy;
        if (dist < 140 * 140) { var k = 1 - Math.sqrt(dist) / 140; a = Math.min(1, a + k * 0.9); r = r * (1 + k * 1.4); }
      }
      ctx.beginPath();
      ctx.fillStyle = 'rgba(' + s.tint + ',' + a.toFixed(3) + ')';
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      if (r > 1.6) {                                       // a soft glow on bright ones
        ctx.beginPath();
        ctx.fillStyle = 'rgba(' + s.tint + ',' + (a * 0.12).toFixed(3) + ')';
        ctx.arc(x, y, r * 3.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    for (var j = shooters.length - 1; j >= 0; j--) {
      var m = shooters[j];
      if (m.delay > 0) { m.delay--; continue; }
      m.life++; m.x += m.vx; m.y += m.vy;
      var fade = 1 - m.life / m.max;
      if (fade <= 0) { shooters.splice(j, 1); continue; }
      var g = ctx.createLinearGradient(m.x, m.y, m.x - m.vx * 9, m.y - m.vy * 9);
      g.addColorStop(0, 'rgba(255,248,225,' + fade.toFixed(3) + ')');
      g.addColorStop(1, 'rgba(247,230,173,0)');
      ctx.strokeStyle = g; ctx.lineWidth = 1.8; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(m.x, m.y); ctx.lineTo(m.x - m.vx * 9, m.y - m.vy * 9); ctx.stroke();
    }
  }

  var running = false, nextShot = 0;
  function loop(t) {
    if (!running) return;
    if (!nextShot) nextShot = t + 5000 + Math.random() * 6000;
    if (t > nextShot) { shoot(); nextShot = t + 7000 + Math.random() * 9000; }
    draw(t);
    requestAnimationFrame(loop);
  }
  function start() { if (reduce || running || document.hidden) return; running = true; requestAnimationFrame(loop); }
  function stop() { running = false; }

  window.addEventListener('resize', resize, { passive: true });
  window.addEventListener('scroll', function () { scrollY = window.scrollY || 0; if (reduce) draw(0); }, { passive: true });
  document.addEventListener('visibilitychange', function () { if (document.hidden) stop(); else start(); });
  window.addEventListener('pointermove', function (e) {
    pointer.x = e.clientX; pointer.y = e.clientY; pointer.on = true;
    if (fine) { tilt.x = (e.clientX / W - 0.5) * 2; tilt.y = (e.clientY / H - 0.5) * 2; }
  }, { passive: true });
  window.addEventListener('pointerleave', function () { pointer.on = false; }, { passive: true });
  window.addEventListener('touchend', function () { setTimeout(function () { pointer.on = false; }, 600); }, { passive: true });
  if (!fine && window.DeviceOrientationEvent) {
    window.addEventListener('deviceorientation', function (e) {
      if (e.gamma == null) return;
      tilt.x = Math.max(-1, Math.min(1, e.gamma / 30));
      tilt.y = Math.max(-1, Math.min(1, (e.beta - 45) / 30));
    }, { passive: true });
  }

  // ── Moon ────────────────────────────────────────────────────────────────
  var moon = document.createElement('button');
  moon.type = 'button';
  moon.className = 'bn-moon';
  moon.setAttribute('aria-label', 'Tap the moon for shooting stars');
  moon.innerHTML = '<span class="bn-moon-tip">Tap the moon</span>'
    + '<svg viewBox="0 0 100 100" aria-hidden="true"><defs>'
    + '<radialGradient id="bnMoonG" cx="38%" cy="35%" r="70%"><stop offset="0" stop-color="#fffaf0"/><stop offset=".55" stop-color="#f7e6ad"/><stop offset="1" stop-color="#d9b45c"/></radialGradient>'
    + '<mask id="bnMoonM"><rect width="100" height="100" fill="#fff"/><circle cx="64" cy="40" r="36" fill="#000"/></mask></defs>'
    + '<circle cx="48" cy="52" r="38" fill="url(#bnMoonG)" mask="url(#bnMoonM)"/>'
    + '<path d="M80 22l2.2 5 5 2.2-5 2.2-2.2 5-2.2-5-5-2.2 5-2.2z" fill="#fff6d8"/></svg>';
  var coverBox = document.querySelector('main.wrap > section.cover');
  if (coverBox && window.matchMedia && window.matchMedia('(max-width: 760px)').matches) coverBox.appendChild(moon);
  else document.body.appendChild(moon);
  moon.addEventListener('click', function () {
    moon.classList.add('bn-used');
    if (reduce) return;
    var b = moon.getBoundingClientRect();
    shoot(b.left + b.width * 0.2, b.top + b.height * 0.7, true);
    if (navigator.vibrate) try { navigator.vibrate(12); } catch (e) {}
  });

  // ── Line under the title ────────────────────────────────────────────────
  // In the breadcrumb row: it spans the full width in every layout.
  var crumb = document.querySelector('main.wrap > section:not(.cover) > .crumb');
  if (crumb && !document.querySelector('.bn-tag')) {
    var tag = document.createElement('span');
    tag.className = 'bn-tag';
    tag.innerHTML = '☾ <b>Night edition</b>';
    crumb.appendChild(tag);
  }

  // ── Sparks behind the pointer (desktop) ─────────────────────────────────
  if (fine && !reduce) {
    var last = 0;
    window.addEventListener('pointermove', function (e) {
      var now = Date.now();
      if (now - last < 45) return;
      last = now;
      var s = document.createElement('span');
      s.className = 'bn-spark';
      s.style.left = e.clientX + 'px';
      s.style.top = e.clientY + 'px';
      s.style.setProperty('--dx', ((Math.random() - 0.5) * 24).toFixed(1) + 'px');
      s.style.setProperty('--dy', (8 + Math.random() * 18).toFixed(1) + 'px');
      document.body.appendChild(s);
      setTimeout(function () { s.remove(); }, 950);
    }, { passive: true });
  }

  resize();
  start();
})();

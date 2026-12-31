/**
 * Pincode delivery estimate for the product page.
 *
 * Replaces the fixed "Delhi NCR / Nearby states / Rest of India" table, which
 * was a guess with no pincode behind it, with a real per-pincode date from the
 * courier network. The old table stays in the markup as the no-JS fallback and
 * is only removed once this has an answer to put in its place.
 *
 * The pincode is remembered, so a shopper types it once and every product page
 * afterwards opens with their own delivery date already on it.
 *
 * Contract with the page: an element with [data-delivery-eta] containing the
 * fallback markup, optionally carrying data-extra-days for slow-to-pick titles.
 */
(function () {
  'use strict';

  var STORE_KEY = 'iac_delivery_pincode';
  var ENDPOINT = '/.netlify/functions/delivery-estimate';
  var GEO_ENDPOINT = '/.netlify/functions/reverse-pincode';

  function readPin() {
    try { return (localStorage.getItem(STORE_KEY) || '').replace(/\D/g, '').slice(0, 6); }
    catch (e) { return ''; }
  }
  function writePin(pin) {
    try { localStorage.setItem(STORE_KEY, pin); } catch (e) {}
  }

  function fmtDate(iso) {
    var parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!parts) return '';
    var d = new Date(Date.UTC(+parts[1], +parts[2] - 1, +parts[3]));
    return new Intl.DateTimeFormat('en-IN', {
      weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
    }).format(d);
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function formHtml(pin) {
    return ''
      + '<div class="eta-head">Estimated delivery</div>'
      + '<div class="eta-pin-row">'
      +   '<input class="eta-pin-input" type="text" inputmode="numeric" maxlength="10" autocomplete="postal-code" '
      +     'placeholder="Pincode or postcode" aria-label="Delivery pincode or postcode" value="' + esc(pin) + '" />'
      +   '<button type="button" class="eta-pin-btn">CHECK</button>'
      + '</div>'
      // Shown only where the browser actually has geolocation. Typing six
      // digits is not hard, so this is a shortcut, never the only way in.
      + (navigator.geolocation
          ? '<button type="button" class="eta-pin-geo">\uD83D\uDCCD Use my location</button>'
          : '')
      + '<div class="eta-pin-result" role="status" aria-live="polite"></div>';
  }

  function render(box, state) {
    var out = box.querySelector('.eta-pin-result');
    if (!out) return;
    out.style.color = '';
    if (state.loading) {
      out.className = 'eta-pin-result eta-pin-loading';
      out.textContent = state.message || 'Checking couriers…';
      return;
    }
    if (state.abroad) {
      // A postcode from outside India (owner, 12 Dec 2026: "10001" only said
      // "Enter a 6-digit pincode"). Couriers here cannot date it; say what
      // we can: where we ship, how long, the 30-day refund.
      var soft = 'style="margin:0 0 4px;font-size:12.5px;line-height:1.45;color:inherit;opacity:.8"';
      out.className = 'eta-pin-result eta-intl';
      // .eta-pin-result is a muted grey; this is the answer, so the box's ink.
      try { out.style.color = getComputedStyle(box).color; } catch (e) {}
      out.innerHTML = '<div style="margin:0 0 4px;font-size:13px;line-height:1.45;color:inherit">\uD83C\uDF0D <strong style="color:inherit;font-weight:700">That looks like a postcode outside India.</strong></div>'
        + '<div ' + soft + '>We deliver to 150 countries, usually in <strong style="color:inherit">10\u201330 days</strong> after it ships. Choose your country at checkout to see the shipping charge.</div>'
        + '<div ' + soft + '><strong style="color:inherit">If it does not arrive,</strong> we refund everything you paid. '
        + '<a href="/refund-policy/#international" style="color:inherit;text-decoration:underline">How it works</a></div>'
        + '<div ' + soft + '>In India? Enter your 6-digit pincode.</div>';
      return;
    }
    if (state.error) {
      out.className = 'eta-pin-result eta-pin-error';
      out.textContent = state.error;
      return;
    }
    if (state.serviceable === false) {
      out.className = 'eta-pin-result eta-pin-error';
      out.textContent = state.message || 'No courier currently delivers to this pincode.';
      return;
    }
    var lines = [];
    if (state.estimated_delivery) {
      lines.push('<div class="eta-pin-date">Delivery by <strong>' + esc(fmtDate(state.estimated_delivery)) + '</strong></div>');
    }
    if (state.place) lines.push('<div class="eta-pin-place">to ' + esc(state.place) + '</div>');
    lines.push('<div class="eta-pin-cod">' + (state.cod_available
      ? 'Cash on delivery available'
      : 'Prepaid only at this pincode') + '</div>');
    out.className = 'eta-pin-result eta-pin-ok';
    out.innerHTML = lines.join('');
  }

  // ── Visitors abroad (owner, 12 Dec 2026) ─────────────────────────────────
  // The pincode box asks Indian couriers, so a UK postcode could not even be
  // typed. Visitors whose IP is abroad (the same /currency.json the prices
  // use; owner rule: country by IP only) see their country instead. Shipping
  // itself is quoted at checkout, as a total only: never the India Post rate,
  // the weight or the Rs 500 here. /currency.json also says whether we deliver
  // there and what we promise (d.ship: { days, refund }), from the server's list
  // in utils/intl-rates: worldwide since 18 Dec 2026. SHIP_TO is only for an
  // answer saved before that, and for names that need "the".
  var SHIP_TO = { AE: 'the United Arab Emirates', SA: 'Saudi Arabia', QA: 'Qatar', KW: 'Kuwait', OM: 'Oman', BH: 'Bahrain', US: 'the United States', GB: 'the United Kingdom', CA: 'Canada', AU: 'Australia', SG: 'Singapore', NP: 'Nepal' };
  var THE = { NL: 1, PH: 1, MV: 1, GM: 1, KY: 1, SB: 1, DO: 1, AE: 1, US: 1, GB: 1 };
  var OLD_PROMISE = { days: '10\u201320 days', refund: 30 };
  var countryAsk = null, shipInfo = null;
  function keep(d) {
    var cc = String((d && d.country) || 'IN').toUpperCase();
    shipInfo = d && d.ship !== undefined ? d.ship : (SHIP_TO[cc] ? OLD_PROMISE : null);
    return cc;
  }
  function visitorCountry() {
    if (countryAsk) return countryAsk;
    try {
      var c = JSON.parse(sessionStorage.getItem('iac_currency') || 'null');
      if (c && c.d && c.d.country && Date.now() - c.t < 3600e3) return (countryAsk = Promise.resolve(keep(c.d)));
    } catch (e) {}
    countryAsk = fetch('/currency.json', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(keep)
      .catch(function () { return 'IN'; });
    return countryAsk;
  }
  function countryName(cc) {
    try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(cc) || cc; } catch (e) { return cc; }
  }
  function abroadHtml(cc) {
    var to = shipInfo ? (SHIP_TO[cc] || (THE[cc] ? 'the ' : '') + countryName(cc)) : '';
    // Own inline styles: .eta-pin-date strong is an old dark-theme cream that
    // vanishes on the light page. Colours follow the box's own text colour.
    var line = 'style="margin:0 0 4px;font-size:13px;line-height:1.45;color:inherit"';
    var soft = 'style="margin:0 0 4px;font-size:12.5px;line-height:1.45;color:inherit;opacity:.8"';
    var body = to
      ? '<div ' + line + '>\uD83C\uDF0D Delivering to <strong style="color:inherit;font-weight:700">' + esc(to) + '</strong></div>'
        + '<div ' + soft + '>Usually arrives in <strong style="color:inherit">' + esc(shipInfo.days) + '</strong> after it ships. Shipping is added at checkout.</div>'
        + '<div ' + soft + '>International cards: choose <strong style="color:inherit">Razorpay</strong> at checkout (no cash on delivery abroad).</div>'
        + '<div class="eta-head" style="margin-top:10px">' + shipInfo.refund + '-day refund</div>'
        + '<div ' + soft + '>Not delivered within <strong style="color:inherit">' + shipInfo.refund + ' days of dispatch</strong>? We refund everything you paid, books and shipping. '
        +   '<a href="/refund-policy/#international" style="color:inherit;text-decoration:underline">How it works</a></div>'
      : '<div ' + line + '>\uD83C\uDF0D We do not deliver to <strong style="color:inherit;font-weight:700">' + esc(countryName(cc)) + '</strong> yet.</div>'
        + '<div ' + soft + '>We deliver across India and to 150 other countries. You can still order for an address in one of them.</div>';
    return '<div class="eta-head">Estimated delivery</div>'
      + '<div class="eta-intl" role="status" style="margin-top:6px">' + body + '</div>'
      + '<button type="button" class="eta-india" style="all:unset;cursor:pointer;margin-top:4px;font-size:12.5px;text-decoration:underline;color:inherit;opacity:.85">Delivering in India? Check a pincode</button>';
  }

  // The trust tiles under the box ("Delivery in 2-5 days", "Cash on delivery";
  // the Worker may have reworded them to FREE delivery / Pay 10% now) are about
  // India. Abroad they say what is true there. Matched by words, not position.
  function tileText(tile, b, i, href) {
    var tb = tile.querySelector('.tt b'), ti = tile.querySelector('.tt i');
    if (tb) tb.textContent = b;
    if (ti) {
      ti.textContent = '';
      if (href) { var a = document.createElement('a'); a.href = href; a.textContent = i + ' \u2192'; a.style.cursor = 'pointer'; ti.appendChild(a); }
      else ti.textContent = i;
    }
  }
  function fixTiles(cc) {
    var to = shipInfo;
    var rows = document.querySelectorAll('.trust');
    for (var r = 0; r < rows.length; r++) {
      if (rows[r].dataset.etaAbroad === '1') continue;
      rows[r].dataset.etaAbroad = '1';
      var tiles = rows[r].children;
      for (var k = 0; k < tiles.length; k++) {
        var b = ((tiles[k].querySelector('.tt b') || {}).textContent || '').toLowerCase();
        if (/cash on delivery|\bcod\b/.test(b)) {
          if (to) tileText(tiles[k], to.refund + '-day refund', 'If it has not arrived', '/refund-policy/#international');
          else tiles[k].style.display = 'none';
        } else if (/deliver/.test(b)) {
          if (to) tileText(tiles[k], 'Delivery in ' + to.days, 'Tracked post from India');
          else tileText(tiles[k], 'India + 150 countries', 'Not to ' + countryName(cc) + ' yet');
        }
      }
    }
  }

  function attach(box) {
    if (box.dataset.etaReady === '1') return;
    box.dataset.etaReady = '1';
    if (!box.__etaChecked && box.dataset.etaIndia !== '1') {
      box.__etaChecked = true;
      var plain = box.innerHTML;
      visitorCountry().then(function (cc) {
        if (!cc || cc === 'IN' || box.dataset.etaIndia === '1' || readPin()) { box.dataset.etaReady = ''; attach(box); return; }
        box.innerHTML = abroadHtml(cc);
        box.dataset.etaAnswered = '1';
        try { fixTiles(cc); } catch (e) {}
        var b = box.querySelector('.eta-india');
        if (b) b.addEventListener('click', function () {
          box.dataset.etaIndia = '1'; box.dataset.etaReady = ''; box.dataset.etaAnswered = '';
          box.innerHTML = plain; attach(box);
          var i = box.querySelector('.eta-pin-input'); if (i) i.focus();
        });
      });
      return;
    }

    var fallback = box.innerHTML;         // the zone table, kept for failure
    var saved = readPin();
    box.innerHTML = formHtml(saved);

    var input = box.querySelector('.eta-pin-input');
    var btn = box.querySelector('.eta-pin-btn');
    var extraDays = parseInt(box.getAttribute('data-extra-days'), 10) || 0;
    var inFlight = null;

    function restoreFallback() {
      // Only if we never managed to show a real answer — otherwise the shopper
      // would watch their delivery date turn back into a generic table.
      if (box.dataset.etaAnswered === '1') return;
      box.innerHTML = fallback;
      box.dataset.etaReady = '';
      attach(box);
    }

    function check(raw) {
      var pin = String(raw || '').replace(/\D/g, '');
      if (!/^\d{6}$/.test(pin) || /[a-z]/i.test(String(raw || ''))) {
        // 5-digit ZIPs, 4-digit codes, "CA17 4QT", "M5V 2T6": not an Indian pincode.
        var t = String(raw || '').trim();
        if (t.length >= 3 && (/[a-z]/i.test(t) || /^\d{3,5}$|^\d{7,10}$/.test(pin))) { render(box, { abroad: true }); return; }
        render(box, { error: 'Enter a 6-digit pincode.' });
        return;
      }
      writePin(pin);
      render(box, { loading: true });
      var mine = (inFlight = {});

      // The place name comes from the existing pincode lookup, so a shopper can
      // see they typed the pincode they meant. It must never block the date.
      Promise.all([
        fetch(ENDPOINT + '?pincode=' + encodeURIComponent(pin) + (extraDays ? '&extra_days=' + extraDays : ''))
          .then(function (r) { return r.json(); }),
        fetch('/.netlify/functions/pincode-lookup?pin=' + encodeURIComponent(pin))
          .then(function (r) { return r.json(); })
          .catch(function () { return {}; }),
      ]).then(function (res) {
        if (inFlight !== mine) return;          // a newer check has started
        var eta = res[0] || {};
        var loc = res[1] || {};
        if (eta.error && eta.serviceable !== false && !eta.estimated_delivery) {
          render(box, { error: eta.error });
          return;
        }
        var place = [loc.city, loc.state].filter(Boolean).join(', ');
        box.dataset.etaAnswered = '1';
        render(box, {
          serviceable: eta.serviceable,
          message: eta.message,
          estimated_delivery: eta.estimated_delivery,
          cod_available: eta.cod_available,
          place: place,
        });
      }).catch(function () {
        if (inFlight !== mine) return;
        render(box, { error: 'Could not check just now. Please try again.' });
        restoreFallback();
      });
    }

    // Geolocation → pincode → the same check the typed path runs. The browser
    // asks for permission on the click; nothing happens until it is granted.
    var geoBtn = box.querySelector('.eta-pin-geo');
    if (geoBtn) geoBtn.addEventListener('click', function () {
      if (!navigator.geolocation) return;
      geoBtn.disabled = true;
      render(box, { loading: true, message: 'Finding your location…' });
      navigator.geolocation.getCurrentPosition(function (pos) {
        // Rounded before it leaves the page: a pincode needs a neighbourhood,
        // not a doorstep, and the coarser value caches at the edge.
        var lat = Math.round(pos.coords.latitude * 1000) / 1000;
        var lon = Math.round(pos.coords.longitude * 1000) / 1000;
        fetch(GEO_ENDPOINT + '?lat=' + lat + '&lon=' + lon)
          .then(function (r) { return r.json(); })
          .then(function (data) {
            geoBtn.disabled = false;
            var pin = String((data && data.pincode) || '').replace(/\D/g, '');
            if (!/^\d{6}$/.test(pin)) {
              render(box, { error: (data && data.message) || 'Could not find your pincode. Please type it in.' });
              return;
            }
            if (input) input.value = pin;
            check(pin);
          })
          .catch(function () {
            geoBtn.disabled = false;
            render(box, { error: 'Could not read your location. Please type your pincode.' });
          });
      }, function (err) {
        geoBtn.disabled = false;
        render(box, {
          error: err && err.code === 1
            ? 'Location permission was declined — type your pincode instead.'
            : 'Could not read your location. Please type your pincode.',
        });
      }, { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 });
    });

    if (btn) btn.addEventListener('click', function () { check(input.value || ''); });
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); check(input.value || ''); }
      });
      input.addEventListener('input', function () {
        // Letters and spaces stay: postcodes abroad have them.
        var v = (input.value || '').replace(/[^0-9a-z ]/gi, '').slice(0, 10);
        if (v !== input.value) input.value = v;
        if (/^\d{6}$/.test(v)) check(v);      // no reason to make them press a button
      });
    }

    if (/^\d{6}$/.test(saved)) check(saved);
  }

  function init() {
    var boxes = document.querySelectorAll('[data-delivery-eta]');
    for (var i = 0; i < boxes.length; i++) attach(boxes[i]);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // Dynamic product pages build their markup after load.
  window.iacDeliveryEtaInit = init;
})();

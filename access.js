/**
 * Solace invite-only gate + signup attribution.
 * Exposes window.SolaceAccess = { attribution(), hasAccess(), showGate(message), signOut() }.
 * Loaded on every page; the chat widget calls showGate() when /api/chat returns 401.
 */
(function () {
  'use strict';
  var ATTR_KEY = 'solace-attrib';

  // ---- first-touch attribution (referrer + UTM), kept for 30 days ----
  function captureAttribution() {
    try {
      var existing = JSON.parse(localStorage.getItem(ATTR_KEY) || 'null');
      if (existing && Date.now() - new Date(existing.first_seen).getTime() < 30 * 864e5) return;
    } catch (e) { /* ignore */ }
    var q = new URLSearchParams(location.search);
    var ref = '';
    try {
      if (document.referrer && new URL(document.referrer).host !== location.host) ref = document.referrer;
    } catch (e) { /* ignore */ }
    var a = {
      referrer: ref.substring(0, 300),
      landing: location.pathname,
      first_seen: new Date().toISOString()
    };
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].forEach(function (k) {
      if (q.get(k)) a[k] = q.get(k).substring(0, 100);
    });
    if (!a.utm_source && q.get('ref')) a.utm_source = q.get('ref').substring(0, 100);
    try { localStorage.setItem(ATTR_KEY, JSON.stringify(a)); } catch (e) { /* ignore */ }
  }
  function attribution() {
    try { return JSON.parse(localStorage.getItem(ATTR_KEY) || 'null') || {}; } catch (e) { return {}; }
  }
  function hasAccess() {
    return /(?:^|;\s*)solace_access=1(?:;|$)/.test(document.cookie);
  }

  // ---- styles ----
  var css = [
    '.sa-overlay{position:fixed;inset:0;background:rgba(20,16,12,.55);display:flex;align-items:center;justify-content:center;z-index:10000;padding:1rem}',
    '.sa-card{background:var(--color-surface-2,#FFFDF9);color:var(--color-text,#2C2418);border:1px solid var(--color-border,#D1C7BA);border-radius:16px;max-width:420px;width:100%;padding:1.75rem;box-shadow:0 20px 60px rgba(0,0,0,.25);position:relative;font:inherit}',
    '.sa-card h2{margin:0 0 .5rem;font-size:1.35rem}',
    '.sa-card p{margin:0 0 1rem;color:var(--color-text-muted,#8B7E6E);line-height:1.5}',
    '.sa-card input[type=email]{width:100%;box-sizing:border-box;padding:.75rem .9rem;border:1px solid var(--color-border,#D1C7BA);border-radius:10px;font:inherit;background:var(--color-bg,#FAF8F5);color:inherit}',
    '.sa-card button[type=submit]{margin-top:.75rem;width:100%;padding:.8rem;border:0;border-radius:10px;background:var(--color-primary,#B87333);color:#fff;font:inherit;font-weight:600;cursor:pointer}',
    '.sa-card button[type=submit]:disabled{opacity:.6;cursor:default}',
    '.sa-close{position:absolute;top:.6rem;right:.8rem;background:none;border:0;font-size:1.5rem;line-height:1;color:var(--color-text-muted,#8B7E6E);cursor:pointer}',
    '.sa-hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}',
    '.sa-msg{margin-top:.75rem;font-size:.95rem}',
    '.sa-alt{margin:1rem 0 0;font-size:.9rem;text-align:center}',
    '.sa-alt a{color:var(--color-primary-text,#8A5D26)}',
    '.sa-msg.sa-err{color:var(--color-error,#c44)}',
    '.sa-toast{position:fixed;bottom:1.5rem;left:50%;transform:translateX(-50%);background:var(--color-secondary,#5B7F6E);color:#fff;padding:.75rem 1.25rem;border-radius:999px;z-index:10001;box-shadow:0 8px 24px rgba(0,0,0,.2)}'
  ].join('');
  function injectCss() {
    if (document.getElementById('sa-css')) return;
    var s = document.createElement('style');
    s.id = 'sa-css';
    s.textContent = css;
    document.head.appendChild(s);
  }

  // ---- gate modal ----
  var overlay = null;
  function closeGate() {
    if (overlay) { overlay.remove(); overlay = null; }
  }
  function showGate(message) {
    injectCss();
    closeGate();
    overlay = document.createElement('div');
    overlay.className = 'sa-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'sa-title');
    overlay.innerHTML =
      '<div class="sa-card">' +
      '<button type="button" class="sa-close" aria-label="Close">&times;</button>' +
      '<h2 id="sa-title">Solace is invite-only for now</h2>' +
      '<p class="sa-lead"></p>' +
      '<form novalidate>' +
      '<label for="sa-email" class="sa-hp">Email</label>' +
      '<input id="sa-email" type="email" name="email" autocomplete="email" placeholder="you@example.com" required>' +
      '<div class="sa-hp" aria-hidden="true"><input type="text" name="website" tabindex="-1" autocomplete="off"></div>' +
      '<input type="hidden" name="ts">' +
      '<button type="submit">Request access</button>' +
      '<div class="sa-msg" role="status" aria-live="polite"></div>' +
      '</form>' +
      '<p class="sa-alt"><a href="/.auth/login/github?post_login_redirect_uri=%2F%3Faccess%3Dgranted">Invited by GitHub account? Sign in with GitHub</a></p>' +
      '</div>';
    overlay.querySelector('.sa-lead').textContent = message ||
      'Have an invite? Enter your email and we\'ll send you a sign-in link. No invite yet? Leave your email and you\'ll go on the waitlist.';
    var form = overlay.querySelector('form');
    form.ts.value = Date.now();
    var msg = overlay.querySelector('.sa-msg');
    var btn = form.querySelector('button[type=submit]');

    overlay.querySelector('.sa-close').addEventListener('click', closeGate);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeGate(); });
    document.addEventListener('keydown', function onKey(e) {
      if (e.key === 'Escape') { closeGate(); document.removeEventListener('keydown', onKey); }
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      msg.className = 'sa-msg';
      msg.textContent = '';
      var email = form.email.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        msg.className = 'sa-msg sa-err';
        msg.textContent = 'Please enter a valid email address.';
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Sending...';
      fetch('/api/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, website: form.website.value, ts: form.ts.value, attribution: attribution() })
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (res.ok && res.d.success) {
            form.email.style.display = 'none';
            btn.style.display = 'none';
            msg.textContent = res.d.message;
            if (window.appInsights) window.appInsights.trackEvent({ name: 'access_requested' });
          } else {
            throw new Error(res.d.error || 'Something went wrong.');
          }
        })
        .catch(function (err) {
          msg.className = 'sa-msg sa-err';
          msg.textContent = err.message || 'Network error. Please try again.';
          btn.disabled = false;
          btn.textContent = 'Request access';
        });
    });

    document.body.appendChild(overlay);
    form.email.focus();
  }

  function toast(text) {
    injectCss();
    var t = document.createElement('div');
    t.className = 'sa-toast';
    t.setAttribute('role', 'status');
    t.textContent = text;
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 5000);
  }

  function signOut() {
    return fetch('/api/session', { method: 'DELETE' }).then(function () { location.reload(); });
  }

  // ---- landing from a magic link ----
  function handleReturn() {
    var q = new URLSearchParams(location.search);
    var state = q.get('access');
    if (!state) return;
    q.delete('access');
    var clean = location.pathname + (q.toString() ? '?' + q.toString() : '') + location.hash;
    history.replaceState(null, '', clean);
    if (state === 'granted') toast('You\'re in. Open the chat and say hello to Solace.');
    else if (state === 'expired') showGate('That sign-in link expired or was already used. Enter your email for a fresh one.');
  }

  captureAttribution();
  window.SolaceAccess = { attribution: attribution, hasAccess: hasAccess, showGate: showGate, signOut: signOut };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', handleReturn);
  else handleReturn();
})();

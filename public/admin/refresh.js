// An explicit admin refresh is independent of normal storefront deployments.
// The revision in the page identifies what was actually loaded, even if the
// first version check happens after a release. A tab never clears login data.
(() => {
  const revision = Number(document.currentScript.dataset.revision);
  const url = new URL(location.href);
  if (url.searchParams.has('__adminRefresh')) {
    url.searchParams.delete('__adminRefresh');
    history.replaceState(history.state, '', url);
  }

  // The short-lived service worker migration should leave new pages alone.
  navigator.serviceWorker?.addEventListener('message', event => {
    if (event.data === 'iac-admin-revision') event.ports[0]?.postMessage(revision);
  });

  // Ask an existing site worker to pick up the migration for sibling tabs.
  // Browsers used only for admin do not need a new service worker.
  if (navigator.serviceWorker && Date.now() < Date.parse('2026-12-27T00:00:00Z')) {
    navigator.serviceWorker.getRegistration('/').then(reg => reg?.update()).catch(() => {});
  }

  const edited = new Set();
  let lastInput = 0;
  document.addEventListener('input', event => {
    const field = event.target;
    lastInput = Date.now();
    if (field.matches('textarea, input:not([type=search]), select, [contenteditable]')) edited.add(field);
  }, true);
  function busy() {
    if (Date.now() - lastInput < 5000 || document.querySelector('[aria-busy="true"],dialog[open]')) return true;
    for (const field of edited) {
      if (!field.isConnected) { edited.delete(field); continue; }
      if (field.isContentEditable || field.tagName === 'SELECT') return true;
      if (field.matches('[type=checkbox],[type=radio]') ? field.checked !== field.defaultChecked : field.value !== field.defaultValue) return true;
    }
    return false;
  }

  let checking = false;
  const key = 'iac_admin_refresh_attempt';
  async function check() {
    if (checking || document.hidden || !navigator.onLine) return;
    checking = true;
    try {
      const res = await fetch('/admin/refresh.json?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const { revision: next } = await res.json();
      if (!Number.isSafeInteger(next) || next <= revision || document.hidden) return;
      if (Number(sessionStorage.getItem(key)) >= next) return;
      if (busy()) {
        if (!document.getElementById('adminRefreshPending')) {
          const notice = document.createElement('div');
          notice.id = 'adminRefreshPending';
          notice.setAttribute('role', 'status');
          notice.style.cssText = 'position:fixed;z-index:2147483600;top:8px;left:50%;transform:translateX(-50%);width:max-content;max-width:90vw;background:#14312f;color:white;padding:12px 16px;border-radius:10px;font:500 16px/1.4 system-ui';
          notice.textContent = 'Admin update ready. Save your work before reloading. ';
          const button = document.createElement('button');
          button.type = 'button';
          button.style.cssText = 'background:white;color:#14312f;padding:6px 10px;border-radius:6px;cursor:pointer';
          button.textContent = 'Reload';
          button.onclick = () => location.reload();
          notice.append(button);
          document.body.append(notice);
        }
        return;
      }
      sessionStorage.setItem(key, String(next));
      const target = new URL(location.href);
      target.searchParams.set('__adminRefresh', next);
      location.replace(target);
    } catch {
      // Stay usable offline or when storage is blocked.
    } finally {
      checking = false;
    }
  }
  setInterval(check, 60000);
  window.addEventListener('pageshow', check);
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', check);
})();

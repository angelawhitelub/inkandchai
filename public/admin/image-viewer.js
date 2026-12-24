/**
 * Photos, videos and PDFs open on top of the page instead of in a new tab
 * (owner, 25 Dec 2026). Close with ✕, Esc or a click outside; ← → move between
 * the files of the same ticket, claim or review; a click on a photo zooms it.
 *
 *   openMedia([{ url | load(), type, name }], index)
 *   <a data-viewer href="…">   opens in it; its neighbours with data-viewer are
 *                              the set. ⌘/Ctrl-click still gives a new tab.
 */
(function () {
  'use strict';
  let box; let items = []; let at = 0; let turn = 0; let before = null;

  const CSS = `
#imageViewer{position:fixed;inset:0;width:100vw;height:100dvh;max-width:none;max-height:none;margin:0;padding:0;border:0;background:rgba(12,10,8,.9);color:#fff;overflow:hidden}
#imageViewer[open]{display:flex;flex-direction:column}
#imageViewer::backdrop{background:none}
#imageViewer .iv-bar{display:flex;align-items:center;gap:12px;padding:10px 14px;font:500 15px/1.4 Manrope,system-ui,sans-serif}
#imageViewer .iv-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#fff}
#imageViewer .iv-stage{flex:1;min-height:0;overflow:auto;display:flex;padding:0 14px 14px}
#imageViewer .iv-stage>*{margin:auto}
#imageViewer img,#imageViewer video{max-width:100%;max-height:100%;object-fit:contain;border-radius:4px;background:#fff}
#imageViewer video{background:#000}
#imageViewer img{cursor:zoom-in}
#imageViewer img.big{max-width:none;max-height:none;cursor:zoom-out}
#imageViewer iframe{width:min(1000px,100%);height:100%;border:0;background:#fff;border-radius:4px}
#imageViewer .iv-note{font:500 16px/1.5 Manrope,system-ui,sans-serif;color:#fff;text-align:center}
#imageViewer .iv-note a{color:#fff;text-decoration:underline}
#imageViewer button{flex:none;min-width:44px;height:44px;margin:0;padding:0 14px;border:0;border-radius:22px;background:rgba(255,255,255,.16);color:#fff;font:600 17px/1 Manrope,system-ui,sans-serif;letter-spacing:0;text-transform:none;cursor:pointer}
#imageViewer button:hover{background:rgba(255,255,255,.3)}
#imageViewer button:focus-visible{outline:2px solid #fff;outline-offset:2px}
#imageViewer [hidden]{display:none!important}`;

  const el = (tag, props) => Object.assign(document.createElement(tag), props);

  function build() {
    document.head.appendChild(el('style', { textContent: CSS }));
    box = el('dialog', { id: 'imageViewer' });
    box.setAttribute('aria-label', 'Photo');
    box.innerHTML = '<div class="iv-bar"><span class="iv-name"></span><button type="button" data-go="-1" aria-label="Previous">←</button><button type="button" data-go="1" aria-label="Next">→</button><button type="button" data-close>✕ Close</button></div><div class="iv-stage"></div>';
    document.body.appendChild(box);
    box.addEventListener('click', (e) => {
      const go = e.target.closest('[data-go]');
      if (go) show(at + Number(go.dataset.go));
      else if (e.target.tagName === 'IMG') e.target.classList.toggle('big');
      else if (e.target.closest('[data-close]') || e.target === box || e.target.classList.contains('iv-stage')) box.close();
    });
    // The page below also listens for Esc; it must close only the photo.
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); box.close(); }
      else if (e.target.tagName !== 'VIDEO' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); show(at + (e.key === 'ArrowLeft' ? -1 : 1)); }
    });
    box.addEventListener('close', () => {
      turn += 1;
      box.querySelector('.iv-stage').replaceChildren();          // stops a playing video
      if (before && before.isConnected) before.focus({ preventScroll: true });
    });
  }

  function note(text, url) {
    const p = el('p', { className: 'iv-note', textContent: text });
    if (url) p.append(' ', el('a', { href: url, target: '_blank', rel: 'noopener', textContent: 'Open the file' }));
    return p;
  }

  function media(url, type) {
    if (/^video\//.test(type)) return el('video', { src: url, controls: true, autoplay: true, playsInline: true });
    if (type === 'application/pdf') return el('iframe', { src: url, title: 'PDF' });
    const img = el('img', { src: url, alt: '' });
    img.onerror = () => img.replaceWith(note('This photo cannot be shown here.', url));
    return img;
  }

  async function show(i) {
    if (i < 0 || i >= items.length) return;
    at = i;
    const mine = turn += 1;
    const item = items[i];
    const stage = box.querySelector('.iv-stage');
    const [prev, next] = box.querySelectorAll('[data-go]');
    prev.hidden = next.hidden = items.length < 2;
    prev.disabled = i === 0; next.disabled = i === items.length - 1;
    prev.style.opacity = prev.disabled ? 0.35 : 1; next.style.opacity = next.disabled ? 0.35 : 1;
    box.querySelector('.iv-name').textContent = (items.length > 1 ? `${i + 1} of ${items.length}` : '') + (item.name ? (items.length > 1 ? ' · ' : '') + item.name : '');
    stage.replaceChildren(note('Loading…'));
    try {
      const url = item.url || await item.load();
      if (mine === turn) stage.replaceChildren(media(url, String(item.type || '')));
    } catch (e) {
      if (mine === turn) stage.replaceChildren(note('Could not open the file: ' + e.message));
    }
  }

  window.openMedia = function (list, index) {
    if (!list || !list.length) return;
    if (!box) build();
    before = document.activeElement;
    items = list;
    if (!box.open) box.showModal();
    box.querySelector('[data-close]').focus({ preventScroll: true });
    show(Math.max(0, Math.min(index || 0, list.length - 1)));
  };

  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[data-viewer]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    const set = [...a.parentNode.querySelectorAll('a[data-viewer]')];
    window.openMedia(set.map((x) => ({ url: x.href, type: x.dataset.viewer, name: x.title })), set.indexOf(a));
  });
})();

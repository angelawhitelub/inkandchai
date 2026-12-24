/* Sidebar links stay in the original permission and tab routing system. */
(() => {
  const nav = document.getElementById('adminTabBar');
  const toggle = document.getElementById('navToggle');
  const narrow = matchMedia('(max-width: 1080px)');
  const groups = [...nav.querySelectorAll('.admin-nav-group')];
  const visible = el => !el.hidden && el.style.display !== 'none';
  const linksFor = group => [...group.querySelectorAll('.admin-tab')].filter(visible);

  function showRail(show) {
    document.body.classList.toggle('rail-open', show);
    toggle.setAttribute('aria-expanded', String(show));
    nav.inert = !show;
  }
  function resetRail() {
    let collapsed = false;
    try { collapsed = localStorage.iac_admin_rail === 'closed'; } catch {}
    showRail(!narrow.matches && !collapsed);
  }
  resetRail();
  narrow.addEventListener('change', resetRail);
  toggle.onclick = () => {
    showRail(nav.inert);
    if (narrow.matches && !nav.inert) nav.querySelector('.admin-tab.active')?.focus();
    if (!narrow.matches) {
      try { localStorage.iac_admin_rail = nav.inert ? 'closed' : 'open'; } catch {}
    }
  };
  document.getElementById('navBackdrop').onclick = () => { showRail(false); toggle.focus(); };
  nav.addEventListener('click', event => {
    if (!event.target.closest('a') || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (narrow.matches) showRail(false);
    window.scrollTo(0,0);
  });
  function expand(current) {
    for (const group of groups) {
      group.querySelector('button').setAttribute('aria-expanded', String(current === group));
      group.querySelector('.admin-nav-menu').hidden = group !== current;
    }
  }
  for (const group of groups) {
    const trigger = group.querySelector('button');
    trigger.onclick = () => expand(trigger.getAttribute('aria-expanded') === 'true' ? null : group);
    group.addEventListener('keydown', event => {
      const links = linksFor(group);
      if (!links.length || !['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
      event.preventDefault();
      expand(group);
      const current = links.indexOf(event.target);
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? links.length - 1 :
        event.key === 'ArrowDown' ? (current + 1) % links.length : (current < 1 ? links.length : current) - 1;
      links[index].focus();
    });
  }
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const trigger = nav.querySelector('[aria-expanded=true]');
    if (trigger && nav.contains(event.target)) { expand(null); trigger.focus(); }
    else if (narrow.matches && !nav.inert) { showRail(false); toggle.focus(); }
  });

  let lastTab;
  function sync() {
    const active = nav.querySelector('.admin-tab.active');
    for (const link of nav.querySelectorAll('.admin-tab')) {
      if (link === active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (active && active !== lastTab) {
      lastTab = active;
      const label = [...active.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
      document.getElementById('activePage').textContent = label?.textContent.trim() || 'Admin';
      expand(active.closest('.admin-nav-group'));
    }
    for (const group of groups) {
      const links = linksFor(group);
      group.hidden = !links.length;
      group.classList.toggle('has-active', links.includes(active));
      const count = links.flatMap(link => [...link.querySelectorAll('span[id]')])
        .filter(visible).reduce((total, badge) => total + (parseInt(badge.textContent, 10) || 0), 0);
      const badge = group.querySelector('.admin-group-count');
      badge.hidden = !count;
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.setAttribute('aria-label', count + ' notifications');
      const divider = group.querySelector('.admin-menu-divider');
      if (divider) {
        const children = [...divider.parentElement.children], at = children.indexOf(divider);
        divider.hidden = !children.slice(0, at).some(el => links.includes(el)) || !children.slice(at + 1).some(el => links.includes(el));
      }
    }
  }
  const observer = new MutationObserver(sync);
  nav.querySelectorAll('.admin-tab').forEach(link => observer.observe(link, {subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['class','style','hidden']}));
  sync();
})();

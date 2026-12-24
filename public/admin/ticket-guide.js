// Shared by the desktop and phone dashboards. Only record an impression once
// the dialog is visible, and keep the local flag while the server write syncs.
window.ticketGuide = (() => {
  const url = '/.netlify/functions/admin-support-tickets';
  let active;
  function reset() {
    active?.abort();
    active = null;
    document.getElementById('ticket-guide')?.close();
  }

  async function show(request, openTickets, mobile = false) {
    if (active || !window.HTMLDialogElement) return;
    active = new AbortController();
    const { signal } = active;
    try {
      const res = await request(url + '?guide=1', { cache: 'no-store', signal });
      if (!res.ok) return;
      const { key, seen } = await res.json();
      if (!key || seen !== false || signal.aborted) return;
      if (document.hidden) {
        await new Promise(resolve => document.addEventListener('visibilitychange', resolve, { once: true, signal }));
      }
      if (signal.aborted) return;
      const acknowledge = () => request(url, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'guide_seen' }) });
      let alreadyShown = false;
      try { alreadyShown = !!localStorage.getItem(key); } catch {}
      if (alreadyShown) {
        // Retry a lost acknowledgement without interrupting the employee.
        await acknowledge();
        return;
      }

      const dialog = document.createElement('dialog');
      dialog.id = 'ticket-guide';
      dialog.setAttribute('aria-labelledby', 'ticket-guide-title');
      dialog.innerHTML = `
        <div class="tg-label">Quick guide</div>
        <h2 id="ticket-guide-title" tabindex="-1" autofocus>How to handle tickets</h2>
        <ol>
          <li><div><strong>Find the next ticket</strong>
            <p>Open ${mobile ? 'Care → Tickets' : 'Tickets'} and choose <b>Needs reply</b>. Check overdue tickets first. <b>Customer replied</b> shows follow-ups.</p></div></li>
          <li><div><strong>Read the conversation</strong>
            <p>Open a ticket and check the order. <b>Reply</b> emails the customer. Use <b>${mobile ? 'Status → Add internal note' : 'Internal note'}</b> for your team only.</p></div></li>
          <li><div><strong>Choose what happens next</strong>
            <p>Need more details? ${mobile ? 'Send your question, then choose <b>Status → Waiting on customer</b>.' : 'Select <b>Waiting on customer</b> before sending your question.'} Once fixed, use <b>${mobile ? 'Status → Close with resolution' : 'Resolve &amp; close'}</b> to send the solution.</p></div></li>
        </ol>
        <div class="tg-actions"><button type="button">Got it</button><button type="button" data-open>Open Tickets →</button></div>`;
      dialog.addEventListener('close', () => dialog.remove(), { once: true });
      dialog.querySelector('button').onclick = () => dialog.close();
      dialog.querySelector('[data-open]').onclick = () => { dialog.close(); openTickets(); };
      document.body.append(dialog);
      dialog.showModal();
      try { localStorage.setItem(key, '1'); } catch {}
      await acknowledge();
    } catch {
      // A failed walkthrough request must never block sign-in or the inbox.
    }
  }
  return { show, reset };
})();

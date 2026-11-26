// Notification bell in the header: unread count, a list of high-intent Leads from Runs,
// "Mark all read", and each item opens its Lead in the inbox. Titles are Reddit text:
// textContent only.
import { $, el, api, toast, productName } from './core.js';
import { href } from './router.js';

const POLL_MS = 30000;
let data = { notifications: [], unread: 0 };

function render() {
  const btn = $('#bellBtn');
  const count = $('#bellCount');
  count.textContent = data.unread > 99 ? '99+' : String(data.unread);
  count.hidden = !data.unread;
  btn.setAttribute('aria-label', `Notifications, ${data.unread} unread`);
  $('#bellReadAll').disabled = !data.unread;
  const list = $('#bellList');
  if (!data.notifications.length) {
    list.replaceChildren(el('li', { class: 'bell-empty muted', text: 'No notifications yet.' }));
    return;
  }
  list.replaceChildren(
    ...data.notifications.slice(0, 50).map((n) =>
      el(
        'li',
        { class: n.read ? 'bell-item' : 'bell-item unread' },
        el(
          'a',
          {
            href: href('inbox', { product: n.product, lead: n.leadId }),
            onclick: () => open(n),
          },
          el('span', { class: 'badge', text: String(n.score) }),
          el('span', { class: 'bell-title', text: n.title || '(untitled)' }),
          el('span', { class: 'bell-meta muted', text: productName(n.product) }),
        ),
      ),
    ),
  );
}

async function refresh() {
  try {
    data = await api('/api/notifications');
    render();
  } catch {
    /* keep the last state; the next poll retries */
  }
}

async function open(n) {
  setOpen(false);
  if (n.read) return;
  try {
    data = await api('/api/notifications/read', { method: 'POST', body: { id: n.id } });
    render();
  } catch (e) {
    toast(e.message, true);
  }
}

function setOpen(on) {
  $('#bellPanel').hidden = !on;
  $('#bellBtn').setAttribute('aria-expanded', String(on));
}

export function initBell() {
  $('#bellBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const on = $('#bellPanel').hidden;
    setOpen(on);
    if (on) refresh();
  });
  $('#bellReadAll').addEventListener('click', async () => {
    try {
      data = await api('/api/notifications/read-all', { method: 'POST', body: {} });
      render();
    } catch (e) {
      toast(e.message, true);
    }
  });
  document.addEventListener('click', (e) => {
    if (!$('#bellPanel').hidden && !e.target.closest('.bell')) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#bellPanel').hidden) setOpen(false);
  });
  window.addEventListener('run-finished', refresh);
  setInterval(refresh, POLL_MS);
  refresh();
}

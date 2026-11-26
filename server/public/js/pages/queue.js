// Reply queue and Mentions: filtered views of GET /api/leads (view=replies|mentions) that
// share the Lead inbox card. Reply queue: drafted Leads still to answer, by Fit score.
// Mentions: Leads naming a competitor or Product, with name chips to follow one name.
import { api, el, emptyMsg, toast, state as app } from '../core.js';
import { buildLeadCard, leadKey, patchStatus } from '../leadcard.js';

const open = new Set(); // keys of Leads whose details are shown, kept across reloads

function feedOf(leads, reload) {
  const feed = el('div', { class: 'feed layout-list' });
  if (!leads.length) return feed;
  feed.append(
    ...leads.map((l) =>
      buildLeadCard(l, {
        isOpen: (lead) => open.has(leadKey(lead)),
        onToggle: (lead, isOpen) => (isOpen ? open.add(leadKey(lead)) : open.delete(leadKey(lead))),
        onStatus: async (lead, status) => {
          try {
            await patchStatus(lead, status);
          } catch (e) {
            toast(`Update failed: ${e.message}`, true);
          }
          await reload();
        },
      }),
    ),
  );
  return feed;
}

function query(view, extra = {}) {
  const q = new URLSearchParams({ view });
  if (app.product) q.set('product', app.product);
  for (const [k, v] of Object.entries(extra)) if (v) q.set(k, v);
  return `/api/leads?${q}`;
}

const countText = (n) => `${n} Lead${n === 1 ? '' : 's'}`;

export async function renderReplies(view) {
  const count = el('p', { class: 'muted' });
  const body = el('div');
  view.append(
    el(
      'section',
      { class: 'panel' },
      el('p', { class: 'muted', text: 'Leads with a draft that you have not replied to, rejected or archived.' }),
      count,
    ),
    body,
  );
  const reload = async () => {
    try {
      const data = await api(query('replies'));
      count.textContent = countText(data.leads.length);
      body.replaceChildren(
        data.leads.length
          ? feedOf(data.leads, reload)
          : emptyMsg('No drafts waiting. Drafts appear here after scoring.'),
      );
    } catch (e) {
      body.replaceChildren(emptyMsg(`Could not load the Reply queue: ${e.message}`));
    }
  };
  await reload();
}

export async function renderMentions(view, params = {}) {
  let mention = typeof params.mention === 'string' ? params.mention.slice(0, 200) : '';
  const count = el('p', { class: 'muted' });
  const chips = el('div', { class: 'kw mention-chips', role: 'group', 'aria-label': 'Filter by name' });
  const body = el('div');
  view.append(
    el(
      'section',
      { class: 'panel' },
      el('p', { class: 'muted', text: 'Leads whose thread names a competitor or one of your Products.' }),
      chips,
      count,
    ),
    body,
  );
  const chip = (label, value, names) =>
    el('button', {
      type: 'button',
      class: `btn chip${value.toLowerCase() === mention.toLowerCase() ? ' active' : ''}`,
      'aria-pressed': String(value.toLowerCase() === mention.toLowerCase()),
      text: label,
      onclick: () => {
        mention = value;
        reload();
        renderChips(names);
      },
    });
  const renderChips = (names) =>
    chips.replaceChildren(chip('All names', '', names), ...names.map((n) => chip(n, n, names)));
  const reload = async () => {
    try {
      const data = await api(query('mentions', { mention }));
      renderChips(data.mentions || []);
      count.textContent = countText(data.leads.length);
      body.replaceChildren(
        data.leads.length ? feedOf(data.leads, reload) : emptyMsg('No Leads mention a competitor or Product yet.'),
      );
    } catch (e) {
      body.replaceChildren(emptyMsg(`Could not load Mentions: ${e.message}`));
    }
  };
  await reload();
}

// Overview: Workspace summary counts, top open Leads, per-Product open counts, last Run.
import { api, el, emptyMsg, state, relAge, band, safeRedditUrl, toast } from '../core.js';
import { href } from '../router.js';

function stat(label, value, link, hint) {
  return el(
    'a',
    { class: 'stat', href: link },
    el('span', { class: 'stat-value', text: String(value) }),
    el('span', { class: 'stat-label', text: label }),
    hint ? el('span', { class: 'stat-hint muted', text: hint }) : null,
  );
}

function lastRunText(run) {
  if (!run) return 'No Run recorded yet.';
  const when = Date.parse(run.endedAt || run.startedAt || run.at || '');
  const ago = when ? relAge(when / 1000) : 'unknown time';
  const outcome = run.outcome || run.status || 'finished';
  return `${ago} · ${run.product} · ${outcome}`;
}

function leadRow(lead) {
  const link = safeRedditUrl(lead.url);
  const title = link
    ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: lead.title || lead.id })
    : el('span', { text: lead.title || lead.id });
  return el(
    'li',
    { class: 'lead-row' },
    el('span', { class: `badge b-${band(lead.score)}`, text: lead.score == null ? '–' : String(lead.score) }),
    el(
      'div',
      { class: 'lead-main' },
      title,
      el(
        'div',
        { class: 'lead-meta muted' },
        el('span', { text: lead.productName }),
        el('span', { text: lead.subreddit ? `r/${lead.subreddit}` : '' }),
        el('span', { text: relAge(lead.createdUtc) }),
        lead.hasDraft ? el('span', { class: 'chip', text: 'draft waiting' }) : null,
      ),
    ),
  );
}

export async function renderOverview(view) {
  let s;
  try {
    const q = state.product ? `?product=${encodeURIComponent(state.product)}` : '';
    s = await api(`/api/workspace/summary${q}`);
  } catch (e) {
    toast(`Could not load the summary: ${e.message}`, true);
    view.append(emptyMsg('The Workspace summary is unavailable.'));
    return;
  }
  const t = s.totals;
  view.append(
    el(
      'div',
      { class: 'stats' },
      stat('Leads', t.leads, href('inbox', { status: 'all' })),
      stat(
        'Open high-intent',
        t.highIntentOpen,
        href('inbox', { status: 'new,pending', minScore: s.threshold }),
        `score ≥ ${s.threshold}`,
      ),
      stat('Drafts waiting', t.draftsWaiting, href('inbox', { status: 'new,pending', drafted: 1 })),
      stat('Replied', t.replied, href('inbox', { status: 'replied' })),
    ),
  );

  const top = el('section', { class: 'panel' }, el('h2', { text: 'Top open Leads' }));
  if (s.topLeads.length) top.append(el('ol', { class: 'lead-list' }, ...s.topLeads.map(leadRow)));
  else top.append(emptyMsg('No open Leads right now.'));

  const prod = el('section', { class: 'panel' }, el('h2', { text: 'Open Leads by Product' }));
  if (s.products.length)
    prod.append(
      el(
        'ul',
        { class: 'product-counts' },
        ...s.products.map((p) =>
          el(
            'li',
            {},
            el('a', { href: href('overview', { product: p.slug }), text: p.name }),
            el('span', { class: 'muted', text: `${p.open} open · ${p.highIntentOpen} high-intent` }),
          ),
        ),
      ),
    );
  else prod.append(emptyMsg('No Products yet.'));

  const run = el(
    'section',
    { class: 'panel' },
    el('h2', { text: 'Last Run' }),
    el('p', { class: 'muted', text: lastRunText(s.lastRun) }),
  );

  view.append(el('div', { class: 'overview-grid' }, top, el('div', { class: 'stack' }, prod, run)));
}

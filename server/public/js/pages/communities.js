// Communities: per-Product watched subreddits with fit status, monitoring toggle,
// add/remove, and a detail panel (qualified discussions, 30-day chart, Open on Reddit).
import {
  api,
  el,
  emptyMsg,
  activeSlug,
  productName,
  productPath,
  relAge,
  band,
  safeRedditUrl,
  toast,
} from '../core.js';

const STATUS_TEXT = { promising: 'Promising', exploring: 'Exploring', review: 'Review needed' };
const SVG_NS = 'http://www.w3.org/2000/svg';

function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  node.append(...children);
  return node;
}

// Inline SVG bar chart of Leads discovered per day.
function seriesChart(series, { width = 300, height = 80, compact = false } = {}) {
  const max = Math.max(1, ...series.map((d) => d.count));
  const gap = 2;
  const bw = (width - gap * (series.length - 1)) / series.length;
  const total = series.reduce((n, d) => n + d.count, 0);
  const chart = svg('svg', {
    class: compact ? 'spark' : 'series-chart',
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    role: 'img',
    'aria-label': `${total} Leads discovered in the last ${series.length} days`,
    preserveAspectRatio: 'none',
  });
  chart.append(svg('line', { class: 'axis', x1: 0, x2: width, y1: height - 0.5, y2: height - 0.5 }));
  series.forEach((d, i) => {
    const h = d.count ? Math.max(2, (d.count / max) * (height - 4)) : 0;
    const bar = svg('rect', { class: 'bar', x: i * (bw + gap), y: height - h, width: bw, height: h, rx: 1 });
    bar.append(svg('title', {}, `${d.date}: ${d.count} Lead${d.count === 1 ? '' : 's'}`));
    chart.append(bar);
  });
  return chart;
}

function statusPill(status) {
  return el('span', { class: `fit fit-${status}`, text: STATUS_TEXT[status] || status });
}

function redditLink(c) {
  return el('a', {
    class: 'btn',
    href: c.redditUrl,
    target: '_blank',
    rel: 'noopener noreferrer',
    text: 'Open on Reddit',
  });
}

export async function renderCommunities(view) {
  const slug = activeSlug();
  if (!slug) {
    view.append(emptyMsg('Add a Product first to watch Communities.'));
    return;
  }
  const base = `${productPath(slug)}/communities`;
  const commPath = (name) => `${base}/${encodeURIComponent(name)}`;
  let selected = null;

  const list = el('div', { class: 'community-list' });
  const detail = el('section', { class: 'panel community-detail' });

  const input = el('input', {
    type: 'text',
    placeholder: 'r/subreddit',
    'aria-label': 'Community to add',
    maxlength: '30',
  });
  const form = el(
    'form',
    {
      class: 'community-add',
      onsubmit: async (e) => {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) return;
        try {
          const c = await api(base, { method: 'POST', body: { name } });
          input.value = '';
          selected = c.name;
          toast(`Added r/${c.name}`);
          await refresh();
        } catch (err) {
          toast(err.message, true);
        }
      },
    },
    input,
    el('button', { class: 'btn primary', type: 'submit', text: 'Add Community' }),
  );

  view.append(
    el('p', {
      class: 'muted',
      text: `Communities watched for ${productName(slug)}. Discovery skips unmonitored ones.`,
    }),
    form,
    el('div', { class: 'communities-grid' }, list, detail),
  );

  async function toggle(c) {
    try {
      await api(commPath(c.name), { method: 'PATCH', body: { monitored: !c.monitored } });
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function remove(c) {
    if (!confirm(`Stop watching r/${c.name}? Its Leads stay in the inbox.`)) return;
    try {
      await api(commPath(c.name), { method: 'DELETE', body: {} });
      if (selected === c.name) selected = null;
      toast(`Removed r/${c.name}`);
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  function row(c) {
    const box = el('input', {
      type: 'checkbox',
      'aria-label': `Monitor r/${c.name}`,
      title: 'Monitored by Discovery',
      onchange: () => toggle(c),
    });
    box.checked = c.monitored;
    return el(
      'div',
      { class: `community-row${selected === c.name ? ' selected' : ''}${c.monitored ? '' : ' off'}` },
      el('label', { class: 'switch' }, box),
      el(
        'button',
        {
          class: 'community-open',
          type: 'button',
          onclick: () => {
            selected = c.name;
            refresh();
          },
        },
        el('span', { class: 'community-name', text: `r/${c.name}` }),
        statusPill(c.status),
        el('span', { class: 'muted', text: `${c.leads} Leads · ${c.qualified} at 70+` }),
      ),
      seriesChart(c.series, { width: 90, height: 24, compact: true }),
      el('button', { class: 'btn', type: 'button', text: 'Remove', onclick: () => remove(c) }),
    );
  }

  async function showDetail(name) {
    let d;
    try {
      d = await api(commPath(name));
    } catch (err) {
      detail.replaceChildren(emptyMsg(err.message));
      return;
    }
    const discussions = d.discussions.length
      ? el(
          'ol',
          { class: 'lead-list' },
          ...d.discussions.map((p) => {
            const link = safeRedditUrl(p.url);
            return el(
              'li',
              { class: 'lead-row' },
              el('span', { class: `badge b-${band(p.score)}`, text: String(p.score) }),
              el(
                'div',
                { class: 'lead-main' },
                link
                  ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: p.title || p.id })
                  : el('span', { text: p.title || p.id }),
                el('div', { class: 'lead-meta muted', text: relAge(p.createdUtc) }),
              ),
            );
          }),
        )
      : emptyMsg('No qualified discussions (Fit score 70+) yet.');
    detail.replaceChildren(
      el('div', { class: 'detail-head' }, el('h2', { text: `r/${d.name}` }), statusPill(d.status), redditLink(d)),
      el('p', { class: 'muted', text: d.monitored ? 'Monitored by Discovery.' : 'Not monitored: Discovery skips it.' }),
      el('h3', { text: 'Leads discovered per day (30 days)' }),
      seriesChart(d.series, { width: 300, height: 80 }),
      el('h3', { text: 'Qualified discussions' }),
      discussions,
    );
  }

  async function refresh() {
    let communities;
    try {
      ({ communities } = await api(base));
    } catch (err) {
      toast(`Could not load Communities: ${err.message}`, true);
      list.replaceChildren(emptyMsg('Communities are unavailable.'));
      return;
    }
    if (!communities.some((c) => c.name === selected)) selected = communities[0]?.name ?? null;
    list.replaceChildren(
      ...(communities.length ? communities.map(row) : [emptyMsg('No Communities yet. Add one above.')]),
    );
    if (selected) await showDetail(selected);
    else detail.replaceChildren(emptyMsg('Select a Community to see its activity.'));
  }

  await refresh();
}

// Activity: one entry per Run per Product, newest first (from /api/runs).
import { el, api, state, productName, emptyMsg } from '../core.js';
import { currentPage } from '../router.js';

const STEP_ORDER = ['discovery', 'retrieval', 'scoring', 'drafting', 'digest'];
const COUNT_LABELS = {
  seen: 'search results',
  requests: 'searches',
  added: 'new threads',
  updated: 'updated',
  retrieved: 'retrieved',
  scored: 'scored',
  drafted: 'drafted',
};

const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

function duration(a, b) {
  if (!a || !b) return '';
  const s = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

// Flat counts become "N label"; nested objects (per-source counts) become "source: ...".
function countsList(counts = {}) {
  const items = [];
  for (const [k, v] of Object.entries(counts)) {
    if (k === 'retrievalNote') continue;
    if (v && typeof v === 'object') {
      for (const [src, sv] of Object.entries(v)) {
        const detail =
          sv && typeof sv === 'object'
            ? Object.entries(sv)
                .map(([a, b]) => `${b} ${a}`)
                .join(', ')
            : String(sv);
        items.push(`${src}: ${detail}`);
      }
    } else items.push(`${v} ${COUNT_LABELS[k] || k}`);
  }
  return items;
}

function runCard(a) {
  const steps = Object.entries(a.steps || {}).sort((x, y) => STEP_ORDER.indexOf(x[0]) - STEP_ORDER.indexOf(y[0]));
  const errors = Array.isArray(a.errors) ? a.errors : [];
  const status = a.status || 'unknown';
  return el(
    'article',
    { class: 'panel run-entry' },
    el(
      'div',
      { class: 'run-head' },
      el('strong', { text: productName(a.product) }),
      el('span', { class: `run-status s-${status}`, text: status }),
      el('span', { class: 'muted', text: a.trigger === 'daily' ? 'daily timer' : a.trigger || '' }),
      a.resumed ? el('span', { class: 'muted', text: 'resumed' }) : null,
    ),
    el('p', {
      class: 'muted',
      text:
        `${fmt(a.startedAt)} → ${fmt(a.endedAt)}` +
        (a.endedAt ? ` (${duration(a.startedAt, a.endedAt)})` : '') +
        (a.source ? ` · source: ${a.source}` : ''),
    }),
    steps.length
      ? el('ul', { class: 'run-steps' }, ...steps.map(([k, v]) => el('li', { class: `step-${v}`, text: `${k}: ${v}` })))
      : null,
    el('ul', { class: 'run-counts' }, ...countsList(a.counts).map((t) => el('li', { text: t }))),
    a.counts?.retrievalNote ? el('p', { class: 'run-note', text: a.counts.retrievalNote }) : null,
    errors.length
      ? el(
          'details',
          { class: 'run-errors' },
          el('summary', { text: `${errors.length} error${errors.length === 1 ? '' : 's'}` }),
          el('ul', {}, ...errors.map((e) => el('li', { text: String(e) }))),
        )
      : null,
  );
}

export async function renderActivity(view) {
  const q = state.product ? `?product=${encodeURIComponent(state.product)}` : '';
  const load = async () => {
    const { runs } = await api(`/api/runs${q}`);
    view.replaceChildren(
      el('p', {
        class: 'muted',
        text: state.product ? `Runs for ${productName(state.product)}` : 'Runs for all Products',
      }),
      ...(runs.length ? runs.map(runCard) : [emptyMsg('No Runs yet. Press Retrieve now to start one.')]),
    );
  };
  await load();
  const onDone = () => {
    if (currentPage() !== 'activity') return window.removeEventListener('run-finished', onDone);
    load().catch(() => {});
  };
  window.addEventListener('run-finished', onDone);
}

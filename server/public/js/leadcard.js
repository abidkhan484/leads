// Shared Lead card: the row and in-place details used by the Lead inbox, Reply queue and
// Mentions pages. Edits (draft, notes, thread text, review tick) save straight away.
import { $, $$, STATUS_LABEL, api, productPath, productName, toast, el, relAge, band, safeRedditUrl } from './core.js';

export const leadKey = (lead) => `${lead.product}/${lead.id}`;
const key = leadKey;
const leadPath = (lead) => `${productPath(lead.product)}/posts/${encodeURIComponent(lead.id)}`;

// PATCH a Lead's Status and update the Lead in place.
export async function patchStatus(lead, status) {
  Object.assign(lead, await api(leadPath(lead), { method: 'PATCH', body: { status } }));
  toast(`Marked ${STATUS_LABEL[status].toLowerCase()}`);
  return lead;
}

// Retrieval got the whole thread, or the user pasted it.
function isSnippetOnly(lead) {
  if (lead.bodyEdited) return false;
  if (lead.retrieval) return lead.retrieval.status !== 'full';
  return lead.source === 'websearch';
}

function competitorOf(lead) {
  if (typeof lead.competitor === 'string' && lead.competitor) return lead.competitor;
  if (Array.isArray(lead.mentions) && lead.mentions.length) return lead.mentions.join(', ');
  if (lead.competitor) return 'yes';
  return null;
}

// Build one Lead card (row + in-place details). opts:
//   isOpen(lead) -> bool, onToggle(lead, open), onSelect(), onStatus(lead, status)
export function buildLeadCard(lead, opts = {}) {
  const card = $('#cardTpl').content.firstElementChild.cloneNode(true);
  card.dataset.key = key(lead);
  const score = lead.intent?.score;
  const badge = $('.badge', card);
  badge.textContent = score == null ? '–' : String(score);
  badge.classList.add(`b-${band(score)}`);
  badge.title = score == null ? 'Not scored yet' : 'Fit score';
  $('.sub', card).textContent = lead.subreddit ? `r/${lead.subreddit}` : '';
  $('.product-tag', card).textContent = lead.productName || productName(lead.product);
  const age = $('.age', card);
  age.textContent = lead.createdUtc ? relAge(lead.createdUtc) : 'date unknown';
  if (lead.createdUtc) age.title = new Date(lead.createdUtc * 1000).toLocaleString();
  else if (lead.fetchedAt) age.title = `Found ${new Date(lead.fetchedAt).toLocaleString()}`;
  $('.snippet-badge', card).hidden = !isSnippetOnly(lead);
  const comp = competitorOf(lead);
  const compBadge = $('.competitor-badge', card);
  compBadge.hidden = !comp;
  if (comp) compBadge.textContent = comp === 'yes' ? 'Competitor mention' : `Competitor: ${comp}`;
  const pill = $('.status-pill', card);
  pill.textContent = STATUS_LABEL[lead.status] || lead.status || '';
  pill.classList.add(`s-${lead.status}`);
  $('.title', card).textContent = lead.title || '(no title)';
  $('.preview', card).textContent = (lead.summary || lead.body || '').slice(0, 280);

  const kw = $('.kw', card);
  for (const k of lead.matchedKeywords || []) kw.append(el('span', { class: 'chip', text: k }));
  if (!kw.childElementCount) kw.remove();

  const toggle = $('.toggle-details', card);
  const details = $('.details', card);
  const setOpen = (open) => {
    if (open && !details.dataset.filled) fillDetails(lead, card, opts);
    details.hidden = !open;
    toggle.textContent = open ? 'Hide details' : 'Show details';
    toggle.setAttribute('aria-expanded', String(open));
    opts.onToggle?.(lead, open);
  };
  toggle.addEventListener('click', () => setOpen(details.hidden));
  if (opts.isOpen?.(lead)) setOpen(true);
  if (opts.onSelect) {
    card.addEventListener('focusin', opts.onSelect);
    card.addEventListener('click', opts.onSelect);
  }
  return card;
}

const FIT_PARTS = [
  ['relevance', 'Relevance', 40],
  ['intent', 'Buying intent', 30],
  ['freshness', 'Freshness', 20],
  ['evidence', 'Evidence', 10],
];

function fillDetails(lead, card, opts) {
  const details = $('.details', card);
  details.dataset.filled = '1';

  const bars = $('.fit-bars', card);
  if (lead.fit && typeof lead.fit === 'object') {
    for (const [k, label, max] of FIT_PARTS) {
      const v = Number(lead.fit[k]) || 0;
      bars.append(
        el(
          'div',
          { class: 'fit-row' },
          el('span', { class: 'fit-label', text: label }),
          el('meter', { min: '0', max: String(max), value: String(Math.min(v, max)) }),
          el('span', { class: 'fit-value', text: `${v}/${max}` }),
        ),
      );
    }
  } else bars.append(el('p', { class: 'muted', text: 'No breakdown for this Lead yet.' }));
  const reason = $('.reason', card);
  if (lead.intent?.reason) reason.textContent = lead.intent.reason;
  else reason.remove();
  const summary = $('.summary', card);
  if (lead.summary) summary.textContent = lead.summary;
  else summary.remove();

  const body = $('.body', card);
  body.textContent = lead.body || 'No thread text yet.';
  if (isSnippetOnly(lead)) {
    const why = lead.retrieval?.error ? ` (${lead.retrieval.error})` : '';
    body.before(
      el('p', {
        class: 'snippet-note',
        text: `Snippet only${why}: Retrieval did not get the full thread. Check it on Reddit, or paste the text below.`,
      }),
    );
  }
  const comments = $('.comments', card);
  for (const c of lead.comments || []) {
    const depth = Math.max(0, Math.min(5, Number(c.depth) || 0));
    comments.append(
      el(
        'div',
        { class: `comment d-${depth}` },
        el('div', { class: 'comment-meta muted', text: `u/${c.author || '?'} · ${c.score ?? 0} points` }),
        el('div', { class: 'comment-body', text: c.body || '' }),
      ),
    );
  }

  const bodyTa = $('.body-edit', card);
  bodyTa.value = lead.body || '';
  $('.body-wrap', card).open = isSnippetOnly(lead);
  $('.save-body', card).addEventListener('click', () => saveBody(lead, bodyTa, card));

  const draft = $('.draft', card);
  draft.value = lead.draft?.text || '';
  $('.edited', card).hidden = !lead.draft?.edited;
  draft.addEventListener('blur', () => saveDraft(lead, draft, card));

  const reviewed = $('.reviewed', card);
  const copy = $('.copy', card);
  const syncReview = () => {
    reviewed.checked = Boolean(lead.reviewedAt);
    copy.disabled = !lead.reviewedAt;
    copy.title = lead.reviewedAt ? '' : 'Tick the review box first';
  };
  syncReview();
  reviewed.addEventListener('change', async () => {
    try {
      Object.assign(
        lead,
        await api(`${leadPath(lead)}/review`, { method: 'PUT', body: { reviewed: reviewed.checked } }),
      );
    } catch (e) {
      toast(`Save failed: ${e.message}`, true);
    }
    syncReview();
  });
  copy.addEventListener('click', () => {
    if (lead.reviewedAt) copyText(draft.value);
  });
  $('.regen', card).addEventListener('click', (e) => regenerate(lead, card, e.currentTarget));

  const open = $('.open', card);
  const href = safeRedditUrl(lead.url);
  if (href) open.href = href;
  else open.remove();

  for (const b of $$('.st', card)) {
    b.classList.toggle('active', b.dataset.status === lead.status);
    b.addEventListener('click', () =>
      opts.onStatus?.(lead, b.dataset.status === lead.status ? 'new' : b.dataset.status),
    );
  }

  const notes = $('.notes', card);
  notes.value = lead.notes || '';
  notes.addEventListener('blur', async () => {
    if (notes.value === (lead.notes || '')) return;
    try {
      Object.assign(lead, await api(leadPath(lead), { method: 'PATCH', body: { notes: notes.value } }));
      toast('Notes saved');
    } catch (e) {
      toast(`Save failed: ${e.message}`, true);
    }
  });
}

async function saveBody(lead, ta, card) {
  if (ta.value === (lead.body || '') && lead.bodyEdited) {
    toast('No changes');
    return;
  }
  try {
    Object.assign(lead, await api(leadPath(lead), { method: 'PATCH', body: { body: ta.value } }));
    $('.snippet-badge', card).hidden = !isSnippetOnly(lead);
    $('.snippet-note', card)?.remove();
    $('.body', card).textContent = lead.body || '';
    toast('Thread text saved; regenerate the draft to use it');
  } catch (e) {
    toast(`Save failed: ${e.message}`, true);
  }
}

async function saveDraft(lead, ta, card) {
  if (ta.value === (lead.draft?.text || '')) return;
  try {
    Object.assign(lead, await api(leadPath(lead), { method: 'PATCH', body: { draft: { text: ta.value } } }));
    $('.edited', card).hidden = !lead.draft?.edited;
    toast('Draft saved');
  } catch (e) {
    toast(`Save failed: ${e.message}`, true);
  }
}

async function copyText(text) {
  if (!text) {
    toast('Nothing to copy', true);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('Reply copied');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.className = 'offscreen';
    document.body.append(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('Reply copied');
    } catch {
      toast('Copy failed', true);
    }
    ta.remove();
  }
}

async function regenerate(lead, card, btn) {
  // Confirm whenever the user's text would be lost.
  const current = $('.draft', card).value;
  const unsaved = current !== (lead.draft?.text || '');
  if ((lead.draft?.edited || unsaved) && current.trim() && !confirm('Replace your draft text with a new one?')) return;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Writing…';
  try {
    Object.assign(lead, await api(`${leadPath(lead)}/draft`, { method: 'POST', body: {} }));
    $('.draft', card).value = lead.draft?.text || '';
    $('.edited', card).hidden = !lead.draft?.edited;
    toast('New draft ready');
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

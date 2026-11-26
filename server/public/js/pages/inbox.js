// Lead inbox: Leads from every Product (or the one picked in the sidebar), ranked by Fit
// score, with tabs, search, filter chips and in-place details. Also hosts the legacy
// Keywords form (a later ticket replaces it).
import {
  $,
  $$,
  STATUS_LABEL,
  api,
  productPath,
  activeSlug,
  state as app,
  productName,
  toast,
  el,
  relAge,
  band,
  safeRedditUrl,
  emptyMsg,
} from '../core.js';

const state = {
  leads: [],
  sel: -1,
  tab: 'all',
  layout: 'list',
  open: new Set(), // keys of Leads whose details are shown
  jobTimer: null,
  slug: null, // Keywords form Product
  cfg: null,
};
const key = (lead) => `${lead.product}/${lead.id}`;
const leadPath = (lead) => `${productPath(lead.product)}/posts/${encodeURIComponent(lead.id)}`;

function remember(name, value) {
  try {
    localStorage.setItem(`inbox.${name}`, value);
  } catch {
    /* storage unavailable */
  }
}
function recall(name) {
  try {
    return localStorage.getItem(`inbox.${name}`);
  } catch {
    return null;
  }
}

// ---------- listing ----------
function listQuery() {
  const q = new URLSearchParams();
  if (app.product) q.set('product', app.product);
  q.set('tab', state.tab);
  const search = $('#inboxSearch').value.trim();
  if (search) q.set('q', search);
  if ($('#fCommunity').value) q.set('community', $('#fCommunity').value);
  if ($('#fKeyword').value) q.set('keyword', $('#fKeyword').value);
  if ($('#fStatus').value) q.set('status', $('#fStatus').value);
  const comments = $('#fComments').value;
  if (/^\d+$/.test(comments) && Number(comments) > 0) q.set('minComments', comments);
  if (Number($('#minScore').value) > 0) q.set('minScore', $('#minScore').value);
  if ($('#drafted').value) q.set('drafted', $('#drafted').value);
  return q;
}

async function loadLeads({ keepSel = false } = {}) {
  const prev = state.leads[state.sel];
  try {
    const data = await api(`/api/leads?${listQuery()}`);
    state.leads = data.leads;
    fillSelect($('#fCommunity'), data.communities, (s) => `r/${s}`);
    fillSelect($('#fKeyword'), data.keywords, (s) => s);
    const idx = keepSel && prev ? state.leads.findIndex((l) => key(l) === key(prev)) : -1;
    state.sel = idx >= 0 ? idx : state.leads.length ? 0 : -1;
    $('#inboxCount').textContent = `${state.leads.length} Lead${state.leads.length === 1 ? '' : 's'}`;
    renderFeed();
  } catch (e) {
    toast(`Could not load Leads: ${e.message}`, true);
  }
}

function fillSelect(sel, list, label) {
  const cur = sel.value;
  sel.replaceChildren(new Option('Any', ''));
  for (const s of list || []) sel.append(new Option(label(s), s));
  sel.value = (list || []).includes(cur) ? cur : '';
}

function renderTabs() {
  for (const b of $$('#page-inbox .tab')) b.setAttribute('aria-selected', String(b.dataset.tab === state.tab));
  for (const b of $$('#page-inbox [data-layout]')) b.classList.toggle('active', b.dataset.layout === state.layout);
  const feed = $('#feed');
  feed.classList.toggle('layout-list', state.layout === 'list');
  feed.classList.toggle('layout-cards', state.layout === 'cards');
}

function renderFeed() {
  const feed = $('#feed');
  feed.replaceChildren();
  if (!state.leads.length) {
    feed.append(emptyMsg('No Leads match these filters.'));
    return;
  }
  const frag = document.createDocumentFragment();
  state.leads.forEach((l, i) => frag.append(buildCard(l, i)));
  feed.append(frag);
  markSelected(false);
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

function buildCard(lead, index) {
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
    if (open && !details.dataset.filled) fillDetails(lead, card);
    details.hidden = !open;
    toggle.textContent = open ? 'Hide details' : 'Show details';
    toggle.setAttribute('aria-expanded', String(open));
    if (open) state.open.add(key(lead));
    else state.open.delete(key(lead));
  };
  toggle.addEventListener('click', () => setOpen(details.hidden));
  if (state.open.has(key(lead))) setOpen(true);

  const select = () => {
    if (state.sel !== index) {
      state.sel = index;
      markSelected(false);
    }
  };
  card.addEventListener('focusin', select);
  card.addEventListener('click', select);
  return card;
}

const FIT_PARTS = [
  ['relevance', 'Relevance', 40],
  ['intent', 'Buying intent', 30],
  ['freshness', 'Freshness', 20],
  ['evidence', 'Evidence', 10],
];

function fillDetails(lead, card) {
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
    b.addEventListener('click', () => setStatus(lead, b.dataset.status === lead.status ? 'new' : b.dataset.status));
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

async function setStatus(lead, status) {
  try {
    Object.assign(lead, await api(leadPath(lead), { method: 'PATCH', body: { status } }));
    toast(`Marked ${STATUS_LABEL[status].toLowerCase()}`);
    const keepIdx = state.sel;
    await loadLeads({ keepSel: true });
    // If the Lead left the current view, stay at the same position (= next Lead).
    if (!state.leads.some((l) => key(l) === key(lead)) && state.leads.length) {
      state.sel = Math.min(keepIdx, state.leads.length - 1);
      markSelected(true);
    }
  } catch (e) {
    toast(`Update failed: ${e.message}`, true);
  }
}

function markSelected(scroll) {
  const cards = $$('#feed .card');
  cards.forEach((c, i) => c.classList.toggle('selected', i === state.sel));
  const c = cards[state.sel];
  if (c && scroll) {
    c.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    c.focus({ preventScroll: true });
  }
}

// ---------- keyboard ----------
function onKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if ($('#page-inbox').hidden || !state.leads.length) return;
  const lead = state.leads[state.sel];
  switch (e.key) {
    case 'j':
      state.sel = Math.min(state.sel + 1, state.leads.length - 1);
      markSelected(true);
      break;
    case 'k':
      state.sel = Math.max(state.sel - 1, 0);
      markSelected(true);
      break;
    case 'r':
      if (lead) setStatus(lead, 'replied');
      break;
    case 'x':
      if (lead) setStatus(lead, 'rejected');
      break;
    default:
      return;
  }
  e.preventDefault();
}

// ---------- jobs (fetch / score one Product) ----------
async function startJob(step) {
  const slug = activeSlug();
  if (!slug) return;
  try {
    const job = await api(`${productPath(slug)}/${step}`, { method: 'POST', body: {} });
    watchJob(job);
  } catch (e) {
    if (e.status === 409 && e.data?.job) {
      toast(e.message, true);
      watchJob(e.data.job);
    } else toast(e.message, true);
  }
}

function watchJob(job) {
  clearTimeout(state.jobTimer);
  renderJob(job);
  if (job.status !== 'running') return;
  const poll = async () => {
    try {
      const j = await api(`/api/jobs/${encodeURIComponent(job.id)}`);
      renderJob(j);
      if (j.status === 'running') {
        state.jobTimer = setTimeout(poll, 1500);
        return;
      }
      toast(j.status === 'done' ? `${j.step} finished` : `${j.step} failed (exit ${j.exitCode})`, j.status !== 'done');
      if (!$('#page-inbox').hidden) loadLeads({ keepSel: true });
    } catch (e) {
      renderJob({ ...job, status: 'failed', log: `${job.log || ''}\n[ui] ${e.message}` });
    }
  };
  state.jobTimer = setTimeout(poll, 1000);
}

function renderJob(j) {
  const box = $('#job');
  box.hidden = false;
  box.dataset.status = j.status;
  $('#jobTitle').textContent =
    `${j.step} · ${j.slug} · ${j.status}${j.exitCode != null && j.status !== 'running' ? ` (exit ${j.exitCode})` : ''}`;
  const log = $('#jobLog');
  log.textContent = j.log || (j.status === 'running' ? 'Starting…' : '');
  log.scrollTop = log.scrollHeight;
  $('#jobClose').hidden = j.status === 'running';
  const busy = j.status === 'running';
  $('#fetchBtn').disabled = busy;
  $('#scoreBtn').disabled = busy;
}

// ---------- add a Lead by hand ----------
function fillAddProducts() {
  const sel = $('#addForm').elements.product;
  sel.replaceChildren(...app.products.map((p) => new Option(p.name || p.slug, p.slug)));
  sel.value = activeSlug() || '';
}

function initAddForm() {
  const form = $('#addForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = form.elements;
    const slug = f.product.value;
    if (!slug) return toast('Pick a Product first', true);
    const body = { url: f.url.value.trim() };
    if (f.text.value.trim()) body.text = f.text.value;
    try {
      const post = await api(`${productPath(slug)}/posts`, { method: 'POST', body });
      toast(`Added ${post.title ? `"${post.title.slice(0, 60)}"` : post.id}`);
      form.reset();
      fillAddProducts();
      form.closest('details').open = false;
      await loadLeads({ keepSel: true });
    } catch (err) {
      toast(`Add failed: ${err.message}`, true);
    }
  });
}

// ---------- legacy Keywords form ----------
const lines = (v) => (v || []).join('\n');
const fromLines = (s) =>
  s
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);

async function useProduct(slug, { reload = false } = {}) {
  if (!slug) return false;
  if (slug === state.slug && state.cfg && !reload) return true;
  state.slug = slug;
  state.cfg = await api(productPath(slug));
  fillForms();
  return true;
}

function fillForms() {
  const kw = $('#kwForm');
  for (const k of ['keywords', 'negativeKeywords', 'subreddits', 'competitors'])
    kw.elements[k].value = lines(state.cfg[k]);
}

async function saveConfig(form, patch) {
  const msg = $('.save-msg', form);
  msg.textContent = 'Saving…';
  try {
    state.cfg = await api(productPath(state.slug), { method: 'PUT', body: patch });
    fillForms();
    msg.textContent = 'Saved';
    setTimeout(() => {
      msg.textContent = '';
    }, 2000);
  } catch (e) {
    msg.textContent = '';
    toast(`Save failed: ${e.message}`, true);
  }
}

function initForms() {
  $('#kwForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.currentTarget.elements;
    saveConfig(
      e.currentTarget,
      Object.fromEntries(
        ['keywords', 'negativeKeywords', 'subreddits', 'competitors'].map((k) => [k, fromLines(f[k].value)]),
      ),
    );
  });
}

// ---------- pages ----------
let initialised = false;
function initOnce() {
  if (initialised) return;
  initialised = true;
  state.layout = recall('layout') === 'cards' ? 'cards' : 'list';
  const ms = $('#minScore');
  ms.addEventListener('input', () => {
    $('#minScoreOut').textContent = ms.value;
  });
  ms.addEventListener('change', () => loadLeads());
  for (const id of ['fCommunity', 'fKeyword', 'fStatus', 'drafted', 'fComments'])
    $(`#${id}`).addEventListener('change', () => loadLeads());
  let searchTimer;
  $('#inboxSearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadLeads(), 250);
  });
  for (const b of $$('#page-inbox .tab'))
    b.addEventListener('click', () => {
      state.tab = b.dataset.tab;
      renderTabs();
      loadLeads();
    });
  for (const b of $$('#page-inbox [data-layout]'))
    b.addEventListener('click', () => {
      state.layout = b.dataset.layout;
      remember('layout', state.layout);
      renderTabs();
    });
  $('#fetchBtn').addEventListener('click', () => startJob('fetch'));
  $('#scoreBtn').addEventListener('click', () => startJob('score'));
  $('#jobClose').addEventListener('click', () => {
    $('#job').hidden = true;
  });
  document.addEventListener('keydown', onKey);
  initForms();
  initAddForm();
  api('/api/jobs')
    .then((d) => {
      if (d?.running) watchJob(d.running);
    })
    .catch(() => {});
}

const NO_PRODUCTS = 'No Products yet. Create one with: node bin/leads.mjs init <slug> <url>';

// Overview links pass status / minScore / drafted (and tab) in the route params.
export async function renderInbox(view, params = {}) {
  initOnce();
  if (!app.products.length) {
    view.append(emptyMsg(NO_PRODUCTS));
    return null;
  }
  if ('status' in params || 'minScore' in params || 'drafted' in params || 'tab' in params) {
    state.tab = ['all', 'today', 'best', 'archived'].includes(params.tab) ? params.tab : 'all';
    const st = params.status === 'all' ? 'new,pending,replied,rejected,archived' : params.status || '';
    $('#fStatus').value = [...$('#fStatus').options].some((o) => o.value === st) ? st : '';
    $('#minScore').value = /^\d+$/.test(params.minScore || '') ? params.minScore : '0';
    $('#minScoreOut').textContent = $('#minScore').value;
    $('#drafted').value = params.drafted === '1' ? '1' : params.drafted === '0' ? '0' : '';
  }
  const slug = activeSlug();
  $('#page-inbox .product-note').textContent = app.product
    ? `Showing ${productName(app.product)}. Fetch and Score run for this Product.`
    : `Showing every Product. Fetch and Score run for ${productName(slug)}; pick a Product in the sidebar to change that.`;
  fillAddProducts();
  renderTabs();
  await loadLeads();
  return 'page-inbox';
}

// Reload so edits made on the Product profile page (competitors) aren't overwritten.
export async function renderKeywords(view) {
  initOnce();
  if (!(await useProduct(activeSlug(), { reload: true }))) {
    view.append(emptyMsg(NO_PRODUCTS));
    return null;
  }
  $('#page-keywords .product-note').textContent = `Product: ${state.cfg.name || state.slug}`;
  return 'page-keywords';
}

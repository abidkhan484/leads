// Lead inbox (temporary): the original single-Product Feed, plus the legacy Keywords and
// Product profile forms. Ticket 08 replaces the inbox; later tickets replace the forms.
import {
  $,
  $$,
  STATUS_LABEL,
  api,
  productPath,
  activeSlug,
  toast,
  relAge,
  band,
  safeRedditUrl,
  emptyMsg,
} from '../core.js';

const state = { slug: null, cfg: null, posts: [], sel: -1, jobTimer: null };
const P = (s = state.slug) => productPath(s);

// Load the Product's config when it changes (or when forced).
async function useProduct(slug, { reload = false } = {}) {
  if (!slug) return false;
  if (slug === state.slug && state.cfg && !reload) return true;
  state.slug = slug;
  state.posts = [];
  state.sel = -1;
  state.cfg = await api(P());
  fillForms();
  return true;
}

function productNote(sectionId) {
  const note = $(`#${sectionId} .product-note`);
  if (note) note.textContent = state.cfg ? `Product: ${state.cfg.name || state.slug}` : '';
}

// ---------- feed ----------
function filterQuery() {
  const q = new URLSearchParams();
  const min = Number($('#minScore').value);
  if (min > 0) q.set('minScore', String(min));
  q.set('status', $('#status').value);
  if ($('#subreddit').value) q.set('subreddit', $('#subreddit').value);
  if ($('#age').value !== '0') q.set('sinceDays', $('#age').value);
  if ($('#drafted').value) q.set('drafted', $('#drafted').value);
  q.set('sort', 'score');
  return q;
}

async function loadPosts({ keepSel = false } = {}) {
  if (!state.slug) return;
  const prevId = state.posts[state.sel]?.id;
  try {
    const data = await api(`${P()}/posts?${filterQuery()}`);
    state.posts = data.posts;
    renderCounts(data.counts);
    renderSubreddits(data.subreddits);
    const idx = keepSel && prevId ? state.posts.findIndex((p) => p.id === prevId) : -1;
    state.sel = idx >= 0 ? idx : state.posts.length ? 0 : -1;
    renderFeed();
  } catch (e) {
    toast(`Could not load posts: ${e.message}`, true);
  }
}

function renderCounts(counts) {
  const el = $('#counts');
  el.replaceChildren();
  for (const s of ['new', 'pending', 'replied', 'rejected', 'archived']) {
    const b = document.createElement('button');
    b.className = `count c-${s}`;
    b.type = 'button';
    b.title = `Show ${STATUS_LABEL[s]}`;
    const n = document.createElement('strong');
    n.textContent = String(counts?.[s] ?? 0);
    const l = document.createElement('span');
    l.textContent = STATUS_LABEL[s];
    b.append(n, l);
    b.addEventListener('click', () => {
      $('#status').value = s;
      loadPosts();
    });
    el.append(b);
  }
  const t = document.createElement('span');
  t.className = 'count total muted';
  t.textContent = `${counts?.total ?? 0} total`;
  el.append(t);
}

function renderSubreddits(list) {
  const sel = $('#subreddit');
  const cur = sel.value;
  sel.replaceChildren(new Option('All', ''));
  for (const s of list || []) sel.append(new Option(`r/${s}`, s));
  sel.value = (list || []).includes(cur) ? cur : '';
}

function renderFeed() {
  const feed = $('#feed');
  feed.replaceChildren();
  if (!state.posts.length) {
    feed.append(emptyMsg('No posts match these filters.'));
    return;
  }
  const frag = document.createDocumentFragment();
  state.posts.forEach((p, i) => frag.append(buildCard(p, i)));
  feed.append(frag);
  markSelected(false);
}

function buildCard(post, index) {
  const card = $('#cardTpl').content.firstElementChild.cloneNode(true);
  card.dataset.id = post.id;
  const score = post.intent?.score;
  const badge = $('.badge', card);
  badge.textContent = score == null ? '–' : String(score);
  badge.classList.add(`b-${band(score)}`);
  badge.title =
    score == null ? 'Not scored yet' : `Intent score${post.intent?.category ? ` · ${post.intent.category}` : ''}`;
  $('.sub', card).textContent = post.subreddit ? `r/${post.subreddit}` : '';
  const age = $('.age', card);
  age.textContent = post.createdUtc ? relAge(post.createdUtc) : 'date unknown';
  if (post.createdUtc) age.title = new Date(post.createdUtc * 1000).toLocaleString();
  else if (post.fetchedAt) age.title = `First seen ${new Date(post.fetchedAt).toLocaleString()}`;
  const snip = $('.snippet-badge', card);
  snip.hidden = !isSnippetOnly(post);
  const src = $('.source', card);
  src.textContent = post.source === 'manual' ? 'added by hand' : post.source === 'websearch' ? 'web search' : '';
  const pill = $('.status-pill', card);
  pill.textContent = STATUS_LABEL[post.status] || post.status || '';
  pill.classList.add(`s-${post.status}`);
  $('.title', card).textContent = post.title || '(no title)';

  const kw = $('.kw', card);
  for (const k of post.matchedKeywords || []) {
    const c = document.createElement('span');
    c.className = 'chip';
    c.textContent = k;
    kw.append(c);
  }
  if (!kw.childElementCount) kw.remove();

  const reason = $('.reason', card);
  if (post.intent?.reason) reason.textContent = post.intent.reason;
  else reason.remove();

  // Post text: snippet / fetched body, replaceable by pasting the full thread text.
  const bodyTa = $('.body-edit', card);
  bodyTa.value = post.body || '';
  $('.body-summary', card).textContent = isSnippetOnly(post)
    ? 'Post text (search snippet only: paste the full post here)'
    : post.body
      ? 'Post text'
      : 'Post text (empty: paste it here)';
  $('.save-body', card).addEventListener('click', () => saveBody(post, bodyTa, card));

  const draft = $('.draft', card);
  draft.value = post.draft?.text || '';
  $('.edited', card).hidden = !post.draft?.edited;
  draft.addEventListener('blur', () => saveDraft(post, draft, card));

  $('.copy', card).addEventListener('click', () => copyText(draft.value));
  $('.regen', card).addEventListener('click', (e) => regenerate(post, card, e.currentTarget));

  const open = $('.open', card);
  const href = safeRedditUrl(post.url);
  if (href) open.href = href;
  else open.remove();

  for (const b of $$('.st', card)) {
    b.classList.toggle('active', b.dataset.status === post.status);
    b.addEventListener('click', () => setStatus(post, b.dataset.status === post.status ? 'new' : b.dataset.status));
  }

  const notes = $('.notes', card);
  notes.value = post.notes || '';
  notes.addEventListener('blur', async () => {
    if (notes.value === (post.notes || '')) return;
    try {
      Object.assign(
        post,
        await api(`${P()}/posts/${encodeURIComponent(post.id)}`, { method: 'PATCH', body: { notes: notes.value } }),
      );
      toast('Notes saved');
    } catch (e) {
      toast(`Save failed: ${e.message}`, true);
    }
  });

  card.addEventListener('focusin', () => {
    if (state.sel !== index) {
      state.sel = index;
      markSelected(false);
    }
  });
  card.addEventListener('click', () => {
    if (state.sel !== index) {
      state.sel = index;
      markSelected(false);
    }
  });
  return card;
}

function isSnippetOnly(post) {
  return post.source === 'websearch' && !post.bodyEdited;
}

async function saveBody(post, ta, card) {
  if (ta.value === (post.body || '') && post.bodyEdited) {
    toast('No changes');
    return;
  }
  try {
    Object.assign(
      post,
      await api(`${P()}/posts/${encodeURIComponent(post.id)}`, { method: 'PATCH', body: { body: ta.value } }),
    );
    $('.snippet-badge', card).hidden = !isSnippetOnly(post);
    $('.body-summary', card).textContent = 'Post text';
    toast('Post text saved; regenerate the draft to use it');
  } catch (e) {
    toast(`Save failed: ${e.message}`, true);
  }
}

async function saveDraft(post, ta, card) {
  if (ta.value === (post.draft?.text || '')) return;
  try {
    Object.assign(
      post,
      await api(`${P()}/posts/${encodeURIComponent(post.id)}`, {
        method: 'PATCH',
        body: { draft: { text: ta.value } },
      }),
    );
    $('.edited', card).hidden = !post.draft?.edited;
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
    toast('Copied');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('Copied');
    } catch {
      toast('Copy failed', true);
    }
    ta.remove();
  }
}

async function regenerate(post, card, btn) {
  // Confirm whenever the user's text would be lost: an edited saved draft, or unsaved
  // changes in the textarea (blur-save may still be in flight).
  const current = $('.draft', card).value;
  const unsaved = current !== (post.draft?.text || '');
  if ((post.draft?.edited || unsaved) && current.trim() && !confirm('Replace your draft text with a new one?')) return;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Generating…';
  try {
    Object.assign(post, await api(`${P()}/posts/${encodeURIComponent(post.id)}/draft`, { method: 'POST', body: {} }));
    $('.draft', card).value = post.draft?.text || '';
    $('.edited', card).hidden = !post.draft?.edited;
    toast('Draft regenerated');
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function setStatus(post, status) {
  try {
    Object.assign(
      post,
      await api(`${P()}/posts/${encodeURIComponent(post.id)}`, { method: 'PATCH', body: { status } }),
    );
    toast(`Marked ${STATUS_LABEL[status].toLowerCase()}`);
    const keepIdx = state.sel;
    await loadPosts({ keepSel: true });
    // If the post left the current filter, stay at the same position (= next post).
    if (!state.posts.some((p) => p.id === post.id) && state.posts.length) {
      state.sel = Math.min(keepIdx, state.posts.length - 1);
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
  if ($('#page-inbox').hidden || !state.posts.length) return;
  const post = state.posts[state.sel];
  switch (e.key) {
    case 'j':
      state.sel = Math.min(state.sel + 1, state.posts.length - 1);
      markSelected(true);
      break;
    case 'k':
      state.sel = Math.max(state.sel - 1, 0);
      markSelected(true);
      break;
    case 'r':
      if (post) setStatus(post, 'replied');
      break;
    case 'x':
      if (post) setStatus(post, 'rejected');
      break;
    default:
      return;
  }
  e.preventDefault();
}

// ---------- jobs ----------
async function startJob(step) {
  try {
    const job = await api(`${P()}/${step}`, { method: 'POST', body: {} });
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
      if (j.slug === state.slug) loadPosts({ keepSel: true });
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

// ---------- add post by hand ----------
function initAddForm() {
  const form = $('#addForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = form.elements;
    const body = { url: el.url.value.trim() };
    if (el.text.value.trim()) body.text = el.text.value;
    try {
      const post = await api(`${P()}/posts`, { method: 'POST', body });
      toast(`Added ${post.title ? `"${post.title.slice(0, 60)}"` : post.id}`);
      form.reset();
      form.closest('details').open = false;
      await loadPosts({ keepSel: true });
    } catch (err) {
      toast(`Add failed: ${err.message}`, true);
    }
  });
}

// ---------- forms ----------
const lines = (v) => (v || []).join('\n');
const fromLines = (s) =>
  s
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);

function fillForms() {
  const c = state.cfg;
  const kw = $('#kwForm');
  for (const k of ['keywords', 'negativeKeywords', 'subreddits', 'competitors']) kw.elements[k].value = lines(c[k]);
  const f = $('#settingsForm');
  f.elements.name.value = c.name || '';
  f.elements.url.value = c.url || '';
  f.elements.description.value = c.description || '';
  f.elements.maxAgeDays.value = c.maxAgeDays ?? 7;
  f.elements.minScoreForDraft.value = c.minScoreForDraft ?? 70;
  const rs = c.replyStyle || {};
  f.elements['rs.tone'].value = rs.tone || '';
  f.elements['rs.formality'].value = rs.formality || '';
  f.elements['rs.maxChars'].value = rs.maxChars ?? 400;
  f.elements['rs.mentionProduct'].value = rs.mentionProduct || 'when-relevant';
  f.elements['rs.cta'].value = rs.cta || 'none';
  f.elements['rs.disclose'].checked = rs.disclose !== false;
  f.elements['rs.emojis'].checked = !!rs.emojis;
}

async function saveConfig(form, patch) {
  const msg = $('.save-msg', form);
  msg.textContent = 'Saving…';
  try {
    state.cfg = await api(P(), { method: 'PUT', body: patch });
    fillForms();
    msg.textContent = 'Saved';
    setTimeout(() => {
      msg.textContent = '';
    }, 2000);
    loadPosts({ keepSel: true });
  } catch (e) {
    msg.textContent = '';
    toast(`Save failed: ${e.message}`, true);
  }
}

function initForms() {
  $('#kwForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const el = e.currentTarget.elements;
    saveConfig(
      e.currentTarget,
      Object.fromEntries(
        ['keywords', 'negativeKeywords', 'subreddits', 'competitors'].map((k) => [k, fromLines(el[k].value)]),
      ),
    );
  });
  $('#settingsForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const el = e.currentTarget.elements;
    saveConfig(e.currentTarget, {
      name: el.name.value.trim(),
      url: el.url.value.trim(),
      description: el.description.value.trim(),
      maxAgeDays: Number(el.maxAgeDays.value),
      minScoreForDraft: Number(el.minScoreForDraft.value),
      replyStyle: {
        tone: el['rs.tone'].value.trim() || 'helpful',
        formality: el['rs.formality'].value.trim() || 'casual',
        maxChars: Number(el['rs.maxChars'].value),
        mentionProduct: el['rs.mentionProduct'].value,
        cta: el['rs.cta'].value,
        disclose: el['rs.disclose'].checked,
        emojis: el['rs.emojis'].checked,
      },
    });
  });
}

// ---------- pages ----------
let initialised = false;
function initOnce() {
  if (initialised) return;
  initialised = true;
  const ms = $('#minScore');
  ms.addEventListener('input', () => {
    $('#minScoreOut').textContent = ms.value;
  });
  ms.addEventListener('change', () => loadPosts());
  for (const id of ['status', 'subreddit', 'age', 'drafted']) $(`#${id}`).addEventListener('change', () => loadPosts());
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

async function legacyPage(view, sectionId) {
  initOnce();
  if (!(await useProduct(activeSlug()))) {
    view.append(emptyMsg(NO_PRODUCTS));
    return null;
  }
  productNote(sectionId);
  return sectionId;
}

// Overview links pass status / minScore / drafted in the route params.
export async function renderInbox(view, params) {
  const section = await legacyPage(view, 'page-inbox');
  if (!section) return null;
  if (params.status) {
    const known = [...$('#status').options].some((o) => o.value === params.status);
    $('#status').value = known ? params.status : 'all';
    $('#minScore').value = params.minScore || '0';
    $('#minScoreOut').textContent = $('#minScore').value;
    $('#drafted').value = params.drafted === '1' ? '1' : '';
  }
  await loadPosts();
  return section;
}

export const renderKeywords = (view) => legacyPage(view, 'page-keywords');
export const renderProfile = (view) => legacyPage(view, 'page-profile');

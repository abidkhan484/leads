// reddit-leads dashboard. Vanilla JS, no dependencies.
// All Reddit-derived text is untrusted: it is only ever assigned via textContent / value.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const STATUS_LABEL = { new: 'New', pending: 'Pending', replied: 'Replied', rejected: 'Rejected', archived: 'Archived' };
const state = { slug: null, cfg: null, posts: [], sel: -1, jobTimer: null };

// ---------- API ----------
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}
const P = (s = state.slug) => `/api/projects/${encodeURIComponent(s)}`;

// ---------- UI helpers ----------
let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(
    () => {
      t.hidden = true;
    },
    isError ? 5000 : 2200,
  );
}

function relAge(utc) {
  if (!utc) return '';
  const s = Math.max(0, Date.now() / 1000 - utc);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function band(score) {
  if (score == null) return 'none';
  if (score >= 80) return 'hi';
  if (score >= 60) return 'mid';
  return 'lo';
}

function safeRedditUrl(u) {
  try {
    const url = new URL(u);
    if (
      url.protocol === 'https:' &&
      (url.hostname === 'reddit.com' || url.hostname.endsWith('.reddit.com') || url.hostname === 'redd.it')
    )
      return url.href;
  } catch {
    /* invalid */
  }
  return null;
}

// ---------- tabs ----------
function showTab(name) {
  for (const b of $$('.tabs [data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const p of $$('.tab-panel')) p.hidden = p.id !== `tab-${name}`;
}

// ---------- projects ----------
async function loadProjects() {
  const { projects } = await api('/api/projects');
  const sel = $('#project');
  sel.replaceChildren();
  if (!projects.length) {
    $('#feed').replaceChildren(emptyMsg('No projects yet. Create one with: node bin/leads.mjs init <slug> <url>'));
    return;
  }
  for (const p of projects) {
    const o = document.createElement('option');
    o.value = p.slug;
    o.textContent = p.name || p.slug;
    sel.append(o);
  }
  let saved = null;
  try {
    saved = localStorage.getItem('leads.project');
  } catch {
    /* storage unavailable */
  }
  const pick = projects.some((p) => p.slug === saved) ? saved : projects[0].slug;
  sel.value = pick;
  await selectProject(pick);
}

async function selectProject(slug) {
  state.slug = slug;
  try {
    localStorage.setItem('leads.project', slug);
  } catch {
    /* ignore */
  }
  state.cfg = await api(P());
  fillForms();
  await loadPosts();
}

// ---------- feed ----------
function filterQuery() {
  const q = new URLSearchParams();
  const min = Number($('#minScore').value);
  if (min > 0) q.set('minScore', String(min));
  q.set('status', $('#status').value);
  if ($('#subreddit').value) q.set('subreddit', $('#subreddit').value);
  if ($('#age').value !== '0') q.set('sinceDays', $('#age').value);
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

function emptyMsg(text) {
  const p = document.createElement('p');
  p.className = 'empty muted';
  p.textContent = text;
  return p;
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
  if ($('#tab-feed').hidden || !state.posts.length) return;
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

// ---------- boot ----------
function init() {
  for (const b of $$('.tabs [data-tab]')) b.addEventListener('click', () => showTab(b.dataset.tab));
  $('#project').addEventListener('change', (e) =>
    selectProject(e.target.value).catch((err) => toast(err.message, true)),
  );
  const ms = $('#minScore');
  ms.addEventListener('input', () => {
    $('#minScoreOut').textContent = ms.value;
  });
  ms.addEventListener('change', () => loadPosts());
  for (const id of ['status', 'subreddit', 'age']) $(`#${id}`).addEventListener('change', () => loadPosts());
  $('#fetchBtn').addEventListener('click', () => startJob('fetch'));
  $('#scoreBtn').addEventListener('click', () => startJob('score'));
  $('#jobClose').addEventListener('click', () => {
    $('#job').hidden = true;
  });
  document.addEventListener('keydown', onKey);
  initForms();
  initAddForm();
  loadProjects()
    .then(() => api('/api/jobs'))
    .then((d) => {
      if (d?.running) watchJob(d.running);
    })
    .catch((e) => toast(e.message, true));
}

init();

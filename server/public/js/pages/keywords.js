// Keywords: per-Product keywords {phrase, enabled, origin} with add/edit/delete/toggle,
// negative keywords, editable search queries (intentQueries), local suggestions mined from
// saved Leads, "Ask Claude" suggestions (a job), a targeting preview and a "try on Reddit"
// link per keyword. Edits are a draft until Save.
import { api, el, emptyMsg, activeSlug, productName, productPath, safeRedditUrl, toast } from '../core.js';

const lines = (v) => (v || []).join('\n');
const fromLines = (s) =>
  s
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

export async function renderKeywords(view) {
  const slug = activeSlug();
  if (!slug) {
    view.append(emptyMsg('Add a Product first to manage keywords.'));
    return;
  }
  const base = productPath(slug);
  const cfg = await api(base);
  const draft = {
    keywords: (cfg.keywords || []).map((k) => ({ ...k })),
    suggestions: cfg.keywordSuggestions || null,
  };
  let links = {};
  let previewTimer;

  // ---------- keyword list ----------
  const list = el('ul', { class: 'kw-list' });
  const addInput = el('input', { type: 'text', placeholder: 'new keyword phrase', maxlength: '200' });
  const addForm = el(
    'form',
    {
      class: 'kw-add',
      onsubmit: (e) => {
        e.preventDefault();
        addKeyword(addInput.value, 'manual');
        addInput.value = '';
      },
    },
    addInput,
    el('button', { class: 'btn', type: 'submit', text: 'Add' }),
  );

  function addKeyword(phrase, origin) {
    phrase = String(phrase || '').trim();
    if (!phrase) return false;
    if (draft.keywords.some((k) => same(k.phrase, phrase))) {
      toast(`"${phrase}" is already a keyword`, true);
      return false;
    }
    draft.keywords.push({ phrase, enabled: true, origin });
    changed();
    return true;
  }

  function renderList() {
    list.replaceChildren(
      ...draft.keywords.map((k, i) => {
        const href = safeRedditUrl(links[k.phrase] || '');
        return el(
          'li',
          { class: `kw-row${k.enabled ? '' : ' off'}` },
          el('input', {
            type: 'checkbox',
            title: k.enabled ? 'Used by Discovery (click to disable)' : 'Disabled (click to enable)',
            'aria-label': `Use "${k.phrase}"`,
            ...(k.enabled ? { checked: '' } : {}),
            onchange: (e) => {
              k.enabled = e.target.checked;
              changed();
            },
          }),
          el('input', {
            type: 'text',
            class: 'kw-phrase',
            value: k.phrase,
            maxlength: '200',
            'aria-label': 'Keyword phrase',
            onchange: (e) => {
              const v = e.target.value.trim();
              if (!v || draft.keywords.some((o, j) => j !== i && same(o.phrase, v))) {
                e.target.value = k.phrase;
                return;
              }
              k.phrase = v;
              changed();
            },
          }),
          el('span', { class: `chip origin-${k.origin}`, text: k.origin }),
          href
            ? el('a', { class: 'btn-link', href, target: '_blank', rel: 'noopener noreferrer', text: 'Try on Reddit' })
            : null,
          el('button', {
            class: 'btn-link',
            type: 'button',
            text: 'Delete',
            onclick: () => {
              draft.keywords.splice(i, 1);
              changed();
            },
          }),
        );
      }),
    );
    if (!draft.keywords.length) list.append(el('li', { class: 'muted', text: 'No keywords yet.' }));
  }

  // ---------- negative keywords + search queries ----------
  const negs = el('textarea', { rows: '6', spellcheck: 'false', oninput: () => schedulePreview() });
  negs.value = lines(cfg.negativeKeywords);
  const intents = el('textarea', { rows: '6', spellcheck: 'false' });
  intents.value = lines((cfg.intentQueries || []).map((q) => (typeof q === 'object' ? q.query : q)));

  // ---------- preview ----------
  const preview = el('div', { class: 'kw-preview', 'aria-live': 'polite' });
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(loadPreview, 300);
  }
  async function loadPreview() {
    try {
      const r = await api(`${base}/keywords/preview`, {
        method: 'POST',
        body: { keywords: draft.keywords, negativeKeywords: fromLines(negs.value) },
      });
      links = r.links || {};
      renderList();
      preview.replaceChildren(
        el('p', {
          text: `${r.count} saved Lead${r.count === 1 ? '' : 's'} (not rejected) match these keywords and exclusions.`,
        }),
        el(
          'ul',
          {},
          ...r.leads.map((l) => {
            const href = safeRedditUrl(l.url);
            return el(
              'li',
              {},
              href
                ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: l.title || l.id })
                : el('span', { text: l.title || l.id }),
              el('span', { class: 'muted', text: ` r/${l.subreddit}` }),
            );
          }),
        ),
      );
    } catch (e) {
      preview.replaceChildren(el('p', { class: 'muted', text: `Preview failed: ${e.message}` }));
    }
  }

  function changed() {
    renderList();
    renderClaude();
    schedulePreview();
  }

  // ---------- suggestions ----------
  const local = el('div', { class: 'kw-suggest' });
  async function loadSuggestions() {
    try {
      const r = await api(`${base}/keywords/suggestions`);
      draft.suggestions = r.claude;
      renderClaude();
      local.replaceChildren(
        r.local.length
          ? el(
              'ul',
              { class: 'kw-list' },
              ...r.local.map((s) =>
                el(
                  'li',
                  { class: 'kw-row' },
                  el('span', { class: 'kw-phrase', text: s.phrase }),
                  el('details', {}, el('summary', { text: `${s.leads.length} Leads` }), evidence(s.leads)),
                  el('button', {
                    class: 'btn-link',
                    type: 'button',
                    text: 'Add',
                    onclick: (e) => {
                      if (addKeyword(s.phrase, 'suggested')) e.target.closest('li').remove();
                    },
                  }),
                ),
              ),
            )
          : el('p', {
              class: 'muted',
              text: 'No suggestions yet: they come from phrases repeated across saved Leads.',
            }),
      );
    } catch (e) {
      local.replaceChildren(el('p', { class: 'muted', text: `Suggestions failed: ${e.message}` }));
    }
  }
  const evidence = (leads) =>
    el(
      'ul',
      {},
      ...leads.slice(0, 5).map((l) => {
        const href = safeRedditUrl(l.url);
        return el(
          'li',
          {},
          href
            ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: l.title || l.id })
            : el('span', { text: l.title || l.id }),
        );
      }),
    );

  const claude = el('div', { class: 'kw-suggest' });
  const jobMsg = el('span', { class: 'muted', 'aria-live': 'polite' });
  const askBtn = el('button', { class: 'btn', type: 'button', text: 'Ask Claude', onclick: () => askClaude() });
  function renderClaude() {
    const s = draft.suggestions;
    if (!s || (!s.keywords?.length && !s.intentQueries?.length)) {
      claude.replaceChildren(el('p', { class: 'muted', text: 'Ask Claude for more keywords and search queries.' }));
      return;
    }
    const kws = (s.keywords || []).filter((k) => !draft.keywords.some((o) => same(o.phrase, k.phrase)));
    const qs = (s.intentQueries || []).filter((q) => !fromLines(intents.value).some((o) => same(o, q.query)));
    claude.replaceChildren(
      el('p', { class: 'muted', text: 'Suggested by Claude. Add the ones you want, then Save.' }),
      el(
        'ul',
        { class: 'kw-list' },
        ...kws.map((k) =>
          el(
            'li',
            { class: 'kw-row' },
            el('span', { class: 'kw-phrase', text: k.phrase }),
            el('span', { class: 'chip origin-suggested', text: 'keyword' }),
            el('button', {
              class: 'btn-link',
              type: 'button',
              text: 'Add',
              onclick: () => addKeyword(k.phrase, 'suggested'),
            }),
          ),
        ),
        ...qs.map((q) =>
          el(
            'li',
            { class: 'kw-row' },
            el('span', { class: 'kw-phrase', text: q.query }),
            el('span', { class: 'chip origin-suggested', text: 'search query' }),
            el('button', {
              class: 'btn-link',
              type: 'button',
              text: 'Add',
              onclick: () => {
                intents.value = [...fromLines(intents.value), q.query].join('\n');
                renderClaude();
              },
            }),
          ),
        ),
      ),
    );
  }

  async function askClaude() {
    let job;
    try {
      job = await api(`${base}/suggest`, { method: 'POST', body: {} });
    } catch (e) {
      toast(e.message, true);
      return;
    }
    askBtn.disabled = true;
    jobMsg.textContent = 'Asking Claude…';
    const poll = async () => {
      try {
        const j = await api(`/api/jobs/${encodeURIComponent(job.id)}`);
        if (j.status === 'running') {
          setTimeout(poll, 1500);
          return;
        }
        askBtn.disabled = false;
        jobMsg.textContent = j.status === 'done' ? '' : `Failed (exit ${j.exitCode})`;
        if (j.status !== 'done') toast(`Ask Claude failed: ${(j.log || '').trim().split('\n').pop()}`, true);
        await loadSuggestions();
      } catch (e) {
        askBtn.disabled = false;
        jobMsg.textContent = `Failed: ${e.message}`;
      }
    };
    setTimeout(poll, 1000);
  }

  // ---------- save ----------
  const saveMsg = el('span', { class: 'save-msg', 'aria-live': 'polite' });
  async function save() {
    saveMsg.textContent = 'Saving…';
    const s = draft.suggestions;
    const body = {
      keywords: draft.keywords,
      negativeKeywords: fromLines(negs.value),
      intentQueries: fromLines(intents.value),
    };
    if (s)
      body.keywordSuggestions = {
        keywords: (s.keywords || []).filter((k) => !draft.keywords.some((o) => same(o.phrase, k.phrase))),
        intentQueries: (s.intentQueries || []).filter((q) => !body.intentQueries.some((o) => same(o, q.query))),
        ...(s.generatedAt ? { generatedAt: s.generatedAt } : {}),
      };
    try {
      const next = await api(base, { method: 'PUT', body });
      draft.keywords = next.keywords.map((k) => ({ ...k }));
      draft.suggestions = next.keywordSuggestions || null;
      changed();
      saveMsg.textContent = 'Saved';
      setTimeout(() => {
        saveMsg.textContent = '';
      }, 2000);
    } catch (e) {
      saveMsg.textContent = '';
      toast(`Save failed: ${e.message}`, true);
    }
  }

  const section = (title, note, ...body) =>
    el(
      'section',
      { class: 'panel' },
      el('h2', { text: title }),
      note ? el('p', { class: 'muted', text: note }) : null,
      ...body,
    );

  view.append(
    el('p', { class: 'product-note muted', text: `Product: ${productName(slug)}. Changes apply to the next Run.` }),
    section(
      'Keywords',
      'Disabled keywords are kept but not used by Discovery. Origin: seed (brand analysis), suggested, manual.',
      list,
      addForm,
    ),
    section('Negative keywords', 'One per line. Threads containing any of these are skipped.', negs),
    section(
      'Search queries',
      'One per line. When set, Discovery runs these queries instead of building them from keywords.',
      intents,
    ),
    el(
      'div',
      { class: 'form-foot' },
      el('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: save }),
      saveMsg,
    ),
    section('Targeting preview', 'Saved Leads matching the keywords and exclusions above (before saving).', preview),
    section(
      'Suggestions from your Leads',
      'Phrases repeated across saved Leads. Free, nothing is sent anywhere.',
      local,
    ),
    section('Ask Claude', null, el('p', {}, askBtn, ' ', jobMsg), claude),
  );
  renderList();
  renderClaude();
  await Promise.all([loadPreview(), loadSuggestions()]);
}

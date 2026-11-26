// Targeting: Product profile and Writing style (per Product). Settings: Workspace-wide
// preferences, per-Product thresholds, configuration status and Workspace export.
import { api, el, emptyMsg, productPath, activeSlug, productName, toast } from '../core.js';

const NO_PRODUCTS = 'No Products yet. Create one with: node bin/leads.mjs init <slug> <url>';
const lines = (a) => (a || []).join('\n');
const fromLines = (s) =>
  s
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);

const field = (label, input) => el('label', {}, label, input);
const check = (label, input) => el('label', { class: 'check' }, input, ` ${label}`);
function select(name, options, value) {
  const s = el('select', { name });
  for (const [v, t] of options) s.append(el('option', { value: v, text: t }));
  s.value = value;
  return s;
}
function input(name, value, props = {}) {
  const i = el('input', { name, ...props });
  if (props.type === 'checkbox') i.checked = Boolean(value);
  else i.value = value ?? '';
  return i;
}

// A form with a Save button; onSave(elements) returns the promise of the save.
function panelForm(title, children, onSave) {
  const msg = el('span', { class: 'save-msg', 'aria-live': 'polite' });
  const form = el(
    'form',
    { class: 'panel-form' },
    el('h2', { text: title }),
    ...children,
    el('div', { class: 'form-foot' }, el('button', { class: 'btn primary', type: 'submit', text: 'Save' }), msg),
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.textContent = 'Saving…';
    try {
      await onSave(form.elements);
      msg.textContent = 'Saved';
      setTimeout(() => {
        msg.textContent = '';
      }, 2000);
    } catch (err) {
      msg.textContent = '';
      toast(`Save failed: ${err.message}`, true);
    }
  });
  return form;
}

async function loadProduct(view) {
  const slug = activeSlug();
  if (!slug) {
    view.append(emptyMsg(NO_PRODUCTS));
    return null;
  }
  view.append(el('p', { class: 'product-note muted', text: `Product: ${productName(slug)}` }));
  return { slug, cfg: await api(productPath(slug)) };
}

const putProduct = (slug, patch) => api(productPath(slug), { method: 'PUT', body: patch });

export async function renderProfile(view) {
  const p = await loadProduct(view);
  if (!p) return;
  const { slug, cfg } = p;
  view.append(
    panelForm(
      'Product',
      [
        el(
          'div',
          { class: 'grid2' },
          field('Name', input('name', cfg.name, { type: 'text', maxlength: '200' })),
          field('URL', input('url', cfg.url, { type: 'url', maxlength: '2000' })),
        ),
        field('Description', el('textarea', { name: 'description', rows: '4', maxlength: '5000' })),
        check(
          'Verified: the description only lists capabilities I have confirmed. Unverified drafts make no capability claims.',
          input('verified', cfg.verified !== false, { type: 'checkbox' }),
        ),
        field('Competitors (one per line)', el('textarea', { name: 'competitors', rows: '4' })),
      ],
      (f) =>
        putProduct(slug, {
          name: f.name.value.trim(),
          url: f.url.value.trim(),
          description: f.description.value.trim(),
          verified: f.verified.checked,
          competitors: fromLines(f.competitors.value),
        }),
    ),
  );
  view.querySelector('[name=description]').value = cfg.description || '';
  view.querySelector('[name=competitors]').value = lines(cfg.competitors);
}

export async function renderStyle(view) {
  const p = await loadProduct(view);
  if (!p) return;
  const { slug } = p;
  const rs = p.cfg.replyStyle || {};
  view.append(
    panelForm(
      'Writing style',
      [
        el(
          'div',
          { class: 'grid2' },
          field('Tone', input('tone', rs.tone, { type: 'text', maxlength: '100', placeholder: 'helpful' })),
          field(
            'Formality',
            input('formality', rs.formality, { type: 'text', maxlength: '100', placeholder: 'casual' }),
          ),
          field('Max characters', input('maxChars', rs.maxChars ?? 400, { type: 'number', min: '50', max: '10000' })),
          field(
            'Mention product',
            select(
              'mentionProduct',
              [
                ['never', 'Never'],
                ['when-relevant', 'When relevant'],
                ['always', 'Always'],
              ],
              rs.mentionProduct || 'when-relevant',
            ),
          ),
          field(
            'Call to action',
            select(
              'cta',
              [
                ['none', 'None'],
                ['soft', 'Soft'],
              ],
              rs.cta || 'none',
            ),
          ),
        ),
        check(
          'Disclose affiliation when the product is named',
          input('disclose', rs.disclose !== false, { type: 'checkbox' }),
        ),
        check('Allow emojis', input('emojis', rs.emojis, { type: 'checkbox' })),
      ],
      (f) =>
        putProduct(slug, {
          replyStyle: {
            tone: f.tone.value.trim() || 'helpful',
            formality: f.formality.value.trim() || 'casual',
            maxChars: Number(f.maxChars.value),
            mentionProduct: f.mentionProduct.value,
            cta: f.cta.value,
            disclose: f.disclose.checked,
            emojis: f.emojis.checked,
          },
        }),
    ),
  );
}

const STATUS_LABELS = {
  REDDIT_SESSION: 'Reddit session cookie',
  BRAVE_API_KEY: 'Brave Search API key',
  GOOGLE_CSE_KEY: 'Google CSE key',
  GOOGLE_CSE_ID: 'Google CSE ID',
};

export async function renderSettings(view) {
  const [s, status] = await Promise.all([api('/api/workspace/settings'), api('/api/workspace/config-status')]);
  const w = s.workspace;
  const num = (name, v, min, max) => input(name, v, { type: 'number', min: String(min), max: String(max) });

  view.append(
    panelForm(
      'Workspace',
      [
        el(
          'div',
          { class: 'grid2' },
          field('High-intent threshold (0–100)', num('highIntentThreshold', w.highIntentThreshold, 0, 100)),
          field('Keep data for (days, 7–90)', num('retentionDays', w.retentionDays, 7, 90)),
          field('Daily Run time', input('dailyTime', w.dailyTime, { type: 'time', required: '' })),
          field('Timezone', input('timezone', w.timezone, { type: 'text', maxlength: '64', required: '' })),
        ),
        check('Paused: the scheduled daily Run is skipped', input('paused', w.paused, { type: 'checkbox' })),
      ],
      (f) =>
        api('/api/workspace/settings', {
          method: 'PUT',
          body: {
            workspace: {
              highIntentThreshold: Number(f.highIntentThreshold.value),
              retentionDays: Number(f.retentionDays.value),
              dailyTime: f.dailyTime.value,
              timezone: f.timezone.value.trim(),
              paused: f.paused.checked,
            },
          },
        }),
    ),
  );

  if (s.products.length) {
    const rows = s.products.map((p) =>
      el(
        'div',
        { class: 'grid2' },
        field(`${p.name}: min score for draft`, num(`${p.slug}.minScoreForDraft`, p.minScoreForDraft, 0, 100)),
        field(`${p.name}: max thread age (days)`, num(`${p.slug}.maxAgeDays`, p.maxAgeDays, 1, 365)),
      ),
    );
    view.append(
      panelForm('Per-Product thresholds', rows, (f) => {
        const products = {};
        for (const p of s.products)
          products[p.slug] = {
            minScoreForDraft: Number(f[`${p.slug}.minScoreForDraft`].value),
            maxAgeDays: Number(f[`${p.slug}.maxAgeDays`].value),
          };
        return api('/api/workspace/settings', { method: 'PUT', body: { products } });
      }),
    );
  }

  view.append(
    el(
      'section',
      { class: 'panel-form' },
      el('h2', { text: 'Configuration status' }),
      el('p', { class: 'muted', text: 'Set in .env. Only whether each one is set is shown, never its value.' }),
      el(
        'ul',
        {},
        ...Object.entries(STATUS_LABELS).map(([k, label]) =>
          el('li', {}, el('code', { text: k }), ` ${label}: `, el('strong', { text: status[k] ? 'set' : 'not set' })),
        ),
      ),
    ),
    el(
      'section',
      { class: 'panel-form' },
      el('h2', { text: 'Workspace export' }),
      el('p', { class: 'muted', text: 'Download every Product config, Lead and Activity entry as JSON. No secrets.' }),
      el('a', { class: 'btn', href: '/api/workspace/export', download: '', text: 'Download JSON' }),
    ),
  );
}

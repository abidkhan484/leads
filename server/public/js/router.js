// Hash router: #/<page>?product=<slug>&<page params>.
// Each page registers { title, group, render(container, params) }. A page either fills the
// shared #view container, or returns a static section id to show instead (legacy pages).
import { $, $$, state } from './core.js';

const pages = new Map();
let current = null;

export function registerPage(name, page) {
  pages.set(name, page);
}

export function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs = ''] = raw.split('?');
  const params = Object.fromEntries(new URLSearchParams(qs));
  return { name: pages.has(path) ? path : 'overview', params };
}

// Build a link, keeping the Product filter unless params override it.
export function href(name, params = {}) {
  const q = new URLSearchParams();
  const product = 'product' in params ? params.product : state.product;
  if (product) q.set('product', product);
  for (const [k, v] of Object.entries(params)) if (k !== 'product' && v != null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return `#/${name}${s ? `?${s}` : ''}`;
}

export function go(name, params) {
  location.hash = href(name, params);
}

export async function renderRoute() {
  const { name, params } = parseHash();
  const known = state.products.some((p) => p.slug === params.product);
  state.product = known ? params.product : null;
  const page = pages.get(name);
  current = name;
  for (const a of $$('[data-nav]')) {
    a.setAttribute('aria-current', a.dataset.nav === name ? 'page' : 'false');
    a.href = href(a.dataset.nav, {});
  }
  for (const a of $$('[data-product]'))
    a.setAttribute('aria-current', String((a.dataset.product || null) === state.product));
  $('#pageTitle').textContent = page.title;
  document.title = `${page.title} · Reddit Leads`;
  const view = $('#view');
  view.replaceChildren();
  const result = await page.render(view, params);
  const sectionId = typeof result === 'string' ? result : null;
  view.hidden = Boolean(sectionId);
  for (const s of $$('.static-page')) s.hidden = s.id !== sectionId;
  document.body.classList.remove('nav-open');
}

export const currentPage = () => current;

export function startRouter() {
  window.addEventListener('hashchange', () => renderRoute());
  return renderRoute();
}

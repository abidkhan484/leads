// Shared state, API helpers and small DOM utilities for every page.
// All Reddit-derived text is untrusted: only ever assign it via textContent / value.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const STATUS_LABEL = {
  new: 'New',
  pending: 'Pending',
  replied: 'Replied',
  rejected: 'Rejected',
  archived: 'Archived',
};

// Workspace-wide state. Pages read it; only core.js and the router write `products`/`product`.
export const state = {
  products: [], // [{ slug, name }]
  product: null, // selected Product slug, or null for "All products"
};

export async function api(path, { method = 'GET', body } = {}) {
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

export const productPath = (slug) => `/api/projects/${encodeURIComponent(slug)}`;

export async function loadProducts() {
  const { projects } = await api('/api/projects');
  state.products = projects;
  return projects;
}

export const productName = (slug) => state.products.find((p) => p.slug === slug)?.name || slug;

// Pages that still work on one Product at a time use the filter, else the first Product.
export const activeSlug = () => state.product || state.products[0]?.slug || null;

// ---------- UI helpers ----------
let toastTimer;
export function toast(msg, isError = false) {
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

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  node.append(...children.filter((c) => c != null));
  return node;
}

export function relAge(utc) {
  if (!utc) return '';
  const s = Math.max(0, Date.now() / 1000 - utc);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function band(score) {
  if (score == null) return 'none';
  if (score >= 80) return 'hi';
  if (score >= 60) return 'mid';
  return 'lo';
}

export function safeRedditUrl(u) {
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

export function emptyMsg(text) {
  return el('p', { class: 'empty muted', text });
}

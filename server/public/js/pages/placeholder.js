// Placeholder for pages that later tickets build.
import { el } from '../core.js';

export function placeholder(text) {
  return (view) => {
    view.append(el('section', { class: 'panel placeholder' }, el('p', { class: 'muted', text })));
  };
}

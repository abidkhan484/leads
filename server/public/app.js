// reddit-leads Workspace. Vanilla JS modules, no dependencies.
// To add a page: write js/pages/<name>.js exporting a render(view, params) function,
// register it below, and add a sidebar link with data-nav="<name>" in index.html.
import { $, el, state, loadProducts, toast } from './js/core.js';
import { registerPage, startRouter, href } from './js/router.js';
import { renderOverview } from './js/pages/overview.js';
import { renderInbox, renderKeywords } from './js/pages/inbox.js';
import { renderProfile, renderStyle, renderSettings } from './js/pages/settings.js';
import { renderCommunities } from './js/pages/communities.js';
import { placeholder } from './js/pages/placeholder.js';
import { renderActivity } from './js/pages/activity.js';
import { initRunBar } from './js/runbar.js';
import { initBell } from './js/bell.js';

registerPage('overview', { title: 'Overview', render: renderOverview });
registerPage('inbox', { title: 'Lead inbox', render: renderInbox });
registerPage('replies', { title: 'Reply queue', render: placeholder('The Reply queue is coming soon.') });
registerPage('mentions', { title: 'Mentions', render: placeholder('Competitor mentions are coming soon.') });
registerPage('activity', { title: 'Activity', render: renderActivity });
registerPage('communities', { title: 'Communities', render: renderCommunities });
registerPage('keywords', { title: 'Keywords', render: renderKeywords });
registerPage('profile', { title: 'Product profile', render: renderProfile });
registerPage('style', { title: 'Writing style', render: renderStyle });
registerPage('settings', { title: 'Settings', render: renderSettings });

function renderProductNav() {
  const list = $('#productNav');
  const item = (slug, name) =>
    el(
      'li',
      {},
      el('a', {
        'data-product': slug,
        text: name,
        onclick: (e) => {
          e.preventDefault();
          const page = location.hash.replace(/^#\/?/, '').split('?')[0] || 'overview';
          location.hash = href(page, { product: slug || null });
        },
        href: '#',
      }),
    );
  list.replaceChildren(item('', 'All products'), ...state.products.map((p) => item(p.slug, p.name || p.slug)));
}

async function init() {
  $('#navToggle').addEventListener('click', () => document.body.classList.toggle('nav-open'));
  try {
    await loadProducts();
  } catch (e) {
    toast(e.message, true);
  }
  renderProductNav();
  initRunBar();
  initBell();
  await startRouter().catch((e) => toast(e.message, true));
}

init();

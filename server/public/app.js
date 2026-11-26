// reddit-leads Workspace. Vanilla JS modules, no dependencies.
// To add a page: write js/pages/<name>.js exporting a render(view, params) function,
// register it below, and add a sidebar link with data-nav="<name>" in index.html.
import { $, el, state, loadProducts, toast } from './js/core.js';
import { registerPage, startRouter, href } from './js/router.js';
import { renderOverview } from './js/pages/overview.js';
import { renderInbox, renderKeywords, renderProfile } from './js/pages/inbox.js';
import { placeholder } from './js/pages/placeholder.js';

registerPage('overview', { title: 'Overview', render: renderOverview });
registerPage('inbox', { title: 'Lead inbox', render: renderInbox });
registerPage('replies', { title: 'Reply queue', render: placeholder('The Reply queue is coming soon.') });
registerPage('mentions', { title: 'Mentions', render: placeholder('Competitor mentions are coming soon.') });
registerPage('activity', { title: 'Activity', render: placeholder('The Run history is coming soon.') });
registerPage('communities', {
  title: 'Communities',
  render: placeholder('Community fit is coming soon. Edit watched Communities on the Keywords page for now.'),
});
registerPage('keywords', { title: 'Keywords', render: renderKeywords });
registerPage('profile', { title: 'Product profile', render: renderProfile });
registerPage('style', {
  title: 'Writing style',
  render: placeholder('A Writing style page is coming soon. Reply style is on the Product profile page for now.'),
});
registerPage('settings', { title: 'Settings', render: placeholder('Workspace settings are coming soon.') });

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
  await startRouter().catch((e) => toast(e.message, true));
}

init();

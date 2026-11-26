// Reddit search adapter: www.reddit.com search.json (scoped to the query's Community, or
// site-wide), sort=new, last month, following `after` until the listing ends. Uses the
// user's REDDIT_SESSION cookie through Retrieval's paced client (3 s apart, same block
// detection: 401/403/429, a challenge page or a login redirect -> SourceBlockedError).
// The cookie is read from env only and never logged. Named `redditsearch` so it does not
// clash with the OAuth `--source reddit` path.
import { createRetriever } from '../retrieval.mjs';
import { SUB_RE } from '../reddit.mjs';
import { SourceBlockedError } from './common.mjs';

const WWW = 'https://www.reddit.com';
export const MAX_PAGES = 50; // safety stop only; t=month listings end well before this

export function searchUrl({ text, community }, after = null) {
  const q = encodeURIComponent(text ?? '');
  const base = community ? `${WWW}/r/${community}/search.json?q=${q}&restrict_sr=1` : `${WWW}/search.json?q=${q}`;
  return `${base}&sort=new&t=month&limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`;
}

// Listing JSON -> [{url, title, snippet, postedDate}] (unvalidated; Discovery validates).
export function mapListing(json) {
  const out = [];
  for (const ch of json?.data?.children ?? []) {
    const p = ch?.data;
    if (!p || typeof p.permalink !== 'string' || !p.permalink.startsWith('/')) continue;
    out.push({
      url: WWW + p.permalink,
      title: String(p.title ?? ''),
      snippet: String(p.selftext ?? '').slice(0, 500),
      postedDate: Number.isFinite(p.created_utc) ? new Date(p.created_utc * 1000).toISOString() : undefined,
    });
  }
  return out;
}

export const redditsearch = {
  name: 'redditsearch',
  direct: true,
  batchSize: 1,
  minIntervalMs: 3000,
  configured: (env = {}) => (env.REDDIT_SESSION ? true : 'REDDIT_SESSION not set'),
  async search([query], { fetch, clock, env = {} }) {
    const community = query.community ? String(query.community).replace(/^r\//i, '') : null;
    if (community && !SUB_RE.test(community)) throw new Error(`invalid community ${community}`);
    const client = createRetriever({ fetch, clock, session: env.REDDIT_SESSION });
    const where = community ? `r/${community} search` : 'search';
    const results = [];
    let after = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      let json;
      try {
        json = await client.getUrl(searchUrl({ text: query.text, community }, after), where);
      } catch (e) {
        if (e?.blocked) throw new SourceBlockedError(e.message);
        throw e;
      }
      const items = mapListing(json);
      results.push(...items);
      after = json?.data?.after;
      if (!after || !items.length) break;
    }
    return results;
  },
};

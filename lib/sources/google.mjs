// Google Programmable Search (Custom Search JSON API) adapter: GOOGLE_CSE_KEY + GOOGLE_CSE_ID.
// Pages through `start` (10 results per page, up to 10 pages) to collect every result.
// The key is read only from the injected env and is stripped from any URL in an error.
import { USER_AGENT, SourceBlockedError, stripTags } from './common.mjs';

export const ENDPOINT = 'https://www.googleapis.com/customsearch/v1';
export const MAX_PAGES = 10;
const PAGE_SIZE = 10;

// Remove key=... from any text (URLs in error messages) and any literal key value.
export function redact(text, key) {
  let s = String(text ?? '').replace(/([?&]key=)[^&\s]*/gi, '$1REDACTED');
  if (key) s = s.split(key).join('REDACTED');
  return s;
}

export function parseResults(json) {
  const list = json?.items;
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r && typeof r.link === 'string')
    .map((r) => ({ url: r.link, title: stripTags(r.title), snippet: stripTags(r.snippet).slice(0, 2000) }));
}

function missing(env) {
  const m = ['GOOGLE_CSE_KEY', 'GOOGLE_CSE_ID'].filter((k) => !env[k]);
  return m.length ? `${m.join(' and ')} not set` : true;
}

export const google = {
  name: 'google',
  direct: true,
  batchSize: 1,
  minIntervalMs: 1000,
  configured: (env = {}) => missing(env),
  async search([query], { fetch, env = {} }) {
    const key = env.GOOGLE_CSE_KEY;
    const out = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ key, cx: env.GOOGLE_CSE_ID, q: query.q });
      if (page) params.set('start', String(page * PAGE_SIZE + 1));
      const url = `${ENDPOINT}?${params}`;
      let res;
      try {
        res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT } });
      } catch (e) {
        // eslint-disable-next-line preserve-caught-error -- the original error may contain the key
        throw new Error(redact(`google request failed: ${e?.message}`, key));
      }
      const { status } = res;
      if (status === 403 || status === 429) throw new SourceBlockedError(`HTTP ${status}`);
      // Google answers 400 when `start` runs past the available results: keep what we have.
      if (status === 400 && page) break;
      if (status !== 200) throw new Error(redact(`google HTTP ${status} for ${url}`, key));
      let json;
      try {
        json = JSON.parse(await res.text());
      } catch {
        throw new Error('google returned invalid JSON');
      }
      const items = parseResults(json);
      out.push(...items);
      if (items.length < PAGE_SIZE || !json?.queries?.nextPage) break;
    }
    return out;
  },
};

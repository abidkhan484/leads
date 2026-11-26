// Brave Search API adapter (BRAVE_API_KEY). One GET per query; results from web.results[].
// The key is read only from the injected env, sent only in a header, never logged.
import { USER_AGENT, SourceBlockedError, stripTags } from './common.mjs';

export const ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

export function parseResults(json) {
  const list = json?.web?.results;
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r && typeof r.url === 'string')
    .map((r) => {
      const out = { url: r.url, title: stripTags(r.title), snippet: stripTags(r.description).slice(0, 2000) };
      const posted = r.page_age || r.age;
      if (typeof posted === 'string' && posted) out.postedDate = posted;
      return out;
    });
}

export const brave = {
  name: 'brave',
  direct: true,
  batchSize: 1,
  minIntervalMs: 1100,
  configured: (env = {}) => (env.BRAVE_API_KEY ? true : 'BRAVE_API_KEY not set'),
  async search([query], { fetch, env = {} }) {
    let res;
    try {
      res = await fetch(`${ENDPOINT}?q=${encodeURIComponent(query.q)}`, {
        headers: { 'X-Subscription-Token': env.BRAVE_API_KEY, Accept: 'application/json', 'User-Agent': USER_AGENT },
      });
    } catch (e) {
      // eslint-disable-next-line preserve-caught-error -- the original error may contain the key
      throw new Error(`brave request failed: ${String(e?.message).split(env.BRAVE_API_KEY).join('REDACTED')}`);
    }
    const { status } = res;
    if (status === 401 || status === 403 || status === 429) throw new SourceBlockedError(`HTTP ${status}`);
    if (status !== 200) throw new Error(`brave HTTP ${status}`);
    let json;
    try {
      json = JSON.parse(await res.text());
    } catch {
      throw new Error('brave returned invalid JSON');
    }
    return parseResults(json);
  },
};

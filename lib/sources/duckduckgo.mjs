// DuckDuckGo HTML search adapter. No key. One GET per query to the HTML endpoint, paced by
// Discovery (minIntervalMs). Result links are parsed in code; a 403/429, a 202 anomaly
// page or a challenge page with no results means "blocked" (SourceBlockedError).
import { USER_AGENT, SourceBlockedError, decodeEntities, stripTags } from './common.mjs';

export const ENDPOINT = 'https://html.duckduckgo.com/html/';

const CHALLENGE_RE = /anomaly-modal|anomaly\.js|challenge-form|id="challenge|bots use duckduckgo too|unusual traffic/i;
const RESULT_A_RE = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>[\s\S]*?<\/a>/gi;
const SNIPPET_RE = /<(a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/\1>/i;

// A result href: a direct URL, or a DuckDuckGo redirect (//duckduckgo.com/l/?uddg=<encoded>).
export function resultUrl(href) {
  const h = decodeEntities(href).trim();
  if (!h) return null;
  let u;
  try {
    u = new URL(h, 'https://duckduckgo.com');
  } catch {
    return null;
  }
  if (/(^|\.)duckduckgo\.com$/i.test(u.hostname)) return u.searchParams.get('uddg') || null;
  return u.href;
}

// HTML page -> [{url, title, snippet}] (unvalidated; Discovery validates every URL).
export function parseResults(html) {
  const s = String(html ?? '');
  const anchors = [...s.matchAll(RESULT_A_RE)];
  const out = [];
  for (const [i, m] of anchors.entries()) {
    const href = m[0].match(/\bhref="([^"]*)"/i)?.[1];
    const url = href ? resultUrl(href) : null;
    if (!url) continue;
    const end = i + 1 < anchors.length ? anchors[i + 1].index : s.length;
    const rest = s.slice(m.index + m[0].length, end);
    out.push({ url, title: stripTags(m[0]), snippet: stripTags(rest.match(SNIPPET_RE)?.[2] ?? '').slice(0, 2000) });
  }
  return out;
}

export const duckduckgo = {
  name: 'duckduckgo',
  direct: true,
  batchSize: 1,
  minIntervalMs: 2000,
  configured: () => true,
  async search([query], { fetch }) {
    const res = await fetch(`${ENDPOINT}?q=${encodeURIComponent(query.q)}`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
    });
    const { status } = res;
    if (status === 403 || status === 429) throw new SourceBlockedError(`HTTP ${status}`);
    const html = await res.text();
    const results = status === 200 || status === 202 ? parseResults(html) : [];
    if (!results.length && CHALLENGE_RE.test(html)) throw new SourceBlockedError(`challenge page (HTTP ${status})`);
    if (status === 202 && !results.length) throw new SourceBlockedError('HTTP 202 anomaly page');
    if (status !== 200 && status !== 202) throw new Error(`duckduckgo HTTP ${status}`);
    return results;
  },
};

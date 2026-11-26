// Keywords of a Product: {phrase, enabled, origin: seed|suggested|manual}.
// Old configs hold plain strings; they read as enabled manual keywords (normalizeKeywords)
// and are written back as objects on the next save. Pure functions, no I/O.
import { normText } from './reddit.mjs';
import { monitoredSubreddits, cleanCommunity, COMMUNITY_RE } from './communities.mjs';

export const ORIGINS = ['seed', 'suggested', 'manual'];

// string | {phrase, enabled?, origin?} -> {phrase, enabled, origin} | null
export function normalizeKeyword(k, origin = 'manual') {
  const obj = k && typeof k === 'object' ? k : { phrase: k };
  const phrase = String(obj.phrase ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!phrase) return null;
  return {
    phrase,
    enabled: obj.enabled !== false,
    origin: ORIGINS.includes(obj.origin) ? obj.origin : origin,
  };
}

// Normalised, case-insensitive dedupe (first wins).
export function normalizeKeywords(list, origin = 'manual') {
  const seen = new Set();
  const out = [];
  for (const k of Array.isArray(list) ? list : []) {
    const n = normalizeKeyword(k, origin);
    if (!n || seen.has(n.phrase.toLowerCase())) continue;
    seen.add(n.phrase.toLowerCase());
    out.push(n);
  }
  return out;
}

// Phrases of the keywords; disabled ones are left out unless all is set.
export const keywordPhrases = (list, { all = false } = {}) =>
  normalizeKeywords(list)
    .filter((k) => all || k.enabled)
    .map((k) => k.phrase);

const padded = (s) => ` ${normText(s)} `;
const hasWholePhrase = (pad, phrase) => {
  const p = normText(phrase);
  return Boolean(p) && pad.includes(` ${p} `);
};
const leadText = (p) => `${p.title ?? ''}\n${p.body ?? ''}`;
const usable = (posts) => Object.values(posts || {}).filter((p) => p && p.status !== 'rejected');
const leadRef = (p) => ({ id: p.id, title: p.title ?? '', subreddit: p.subreddit ?? '', url: p.url ?? '' });

// Targeting preview: saved Leads (not rejected) whose normalised title + body contain an
// enabled keyword as a whole phrase and no negative keyword. -> {count, leads: first 3}
export function previewTargeting({ keywords = [], negativeKeywords = [] } = {}, posts = {}) {
  const kws = keywordPhrases(keywords);
  const negs = (negativeKeywords || []).map(String).filter((s) => s.trim());
  const hits = usable(posts)
    .filter((p) => {
      const t = padded(leadText(p));
      return kws.some((k) => hasWholePhrase(t, k)) && !negs.some((n) => hasWholePhrase(t, n));
    })
    .sort((a, b) => (b.createdUtc ?? 0) - (a.createdUtc ?? 0));
  return { count: hits.length, leads: hits.slice(0, 3).map(leadRef) };
}

export const STOPWORDS = new Set(
  `a about above after again all also am an and any are as at be because been before being below between both
but by can could did do does doing down during each few for from further had has have having he her here hers
him his how i if in into is it its itself just me more most my no nor not now of off on once only or other our
ours out over own same she should so some such than that the their them then there these they this those
through to too under until up very was we were what when where which while who whom why will with would you
your yours im ive dont cant get got any anyone anybody someone something really thanks please`.split(/\s+/),
);

// Words that tie a phrase to the Product: words of its keywords and name (no stopwords).
function productWords(cfg) {
  const words = new Set();
  for (const s of [...keywordPhrases(cfg.keywords, { all: true }), cfg.name || ''])
    for (const w of normText(s).split(' ')) if (w.length > 2 && !STOPWORDS.has(w)) words.add(w);
  return words;
}

// Local keyword suggestions mined from saved Leads (not rejected): 2-3 word phrases from
// titles and bodies that contain a product word, with no stopword at either edge, not
// already a keyword and not containing a negative keyword. Ranked by how many Leads use
// them; each carries its evidence Leads. Costs nothing.
export function localSuggestions(cfg, posts, { limit = 15, minLeads = 2 } = {}) {
  const pw = productWords(cfg);
  if (!pw.size) return [];
  const known = new Set(keywordPhrases(cfg.keywords, { all: true }).map((k) => normText(k)));
  const negs = (cfg.negativeKeywords || []).map((n) => normText(n)).filter(Boolean);
  const found = new Map(); // phrase -> Map(id -> lead)
  for (const p of usable(posts)) {
    const words = normText(leadText(p)).split(' ').filter(Boolean);
    for (let n = 2; n <= 3; n++) {
      for (let i = 0; i + n <= words.length; i++) {
        const g = words.slice(i, i + n);
        if (STOPWORDS.has(g[0]) || STOPWORDS.has(g[n - 1])) continue;
        if (!g.some((w) => pw.has(w))) continue;
        const phrase = g.join(' ');
        if (known.has(phrase) || negs.some((x) => ` ${phrase} `.includes(` ${x} `))) continue;
        if (!found.has(phrase)) found.set(phrase, new Map());
        found.get(phrase).set(p.id, p);
      }
    }
  }
  return [...found]
    .filter(([, leads]) => leads.size >= minLeads)
    .map(([phrase, leads]) => ({ phrase, origin: 'suggested', leads: [...leads.values()].map(leadRef) }))
    .sort((a, b) => b.leads.length - a.leads.length || b.phrase.split(' ').length - a.phrase.split(' ').length)
    .slice(0, limit);
}

// "Try on Reddit": a Reddit search for one keyword, limited to the monitored Communities,
// minus the negative keywords. Names and phrases are cleaned (no quotes, valid names only).
export function redditSearchUrl(phrase, cfg = {}) {
  const clean = (s) =>
    String(s ?? '')
      .replace(/["()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const subs = monitoredSubreddits(cfg)
    .map(cleanCommunity)
    .filter((s) => COMMUNITY_RE.test(s));
  const negs = (cfg.negativeKeywords || []).map(clean).filter(Boolean);
  const parts = [`"${clean(phrase)}"`];
  if (subs.length) parts.push(`(${subs.map((s) => `subreddit:${s}`).join(' OR ')})`);
  for (const n of negs) parts.push(`-"${n}"`);
  return `https://www.reddit.com/search/?q=${encodeURIComponent(parts.join(' '))}&sort=new`;
}

// Lead inbox: cross-Product listing with tabs, search and chips. Zero dependencies.
//   parseInboxQuery(searchParams)  -> clean query, or throws (err.status = 400)
//   listInbox(products, query, { threshold, now }) -> { leads, communities, keywords, mentions }
// view: inbox (default), replies (Reply queue: drafted, not replied/rejected/archived) or
// mentions (Leads with a competitor or mentions[]; `mention` filters by name, any case).
// `mentions` lists every name found on Leads in the view, before the name filter.
// products: [{ slug, name, posts: { id: post } }]. Every Lead carries product/productName.
// Replied, rejected and archived Leads are never "open": Today and Best show open Leads only.

export const TABS = ['all', 'today', 'best', 'archived'];
export const VIEWS = ['inbox', 'replies', 'mentions'];
export const STATUSES = ['new', 'pending', 'replied', 'rejected', 'archived'];
const OPEN = new Set(['new', 'pending']);
const DAY_MS = 86_400_000;

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const intParam = (q, name, max) => {
  const v = q.get(name);
  if (v == null || v === '') return null;
  if (!/^\d{1,7}$/.test(v) || Number(v) > max) throw bad(`invalid ${name}`);
  return Number(v);
};

export function parseInboxQuery(q) {
  const view = q.get('view') || 'inbox';
  if (!VIEWS.includes(view)) throw bad('invalid view');
  const tab = q.get('tab') || 'all';
  if (!TABS.includes(tab)) throw bad('invalid tab');
  const statuses = (q.get('status') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of statuses) if (!STATUSES.includes(s)) throw bad(`invalid status: ${s}`);
  const drafted = q.get('drafted');
  if (drafted && !/^[01]$/.test(drafted)) throw bad('invalid drafted');
  const text = (name) => {
    const v = (q.get(name) || '').trim();
    if (v.length > 200) throw bad(`invalid ${name}`);
    return v.toLowerCase();
  };
  return {
    view,
    mention: text('mention'),
    tab,
    search: text('q'),
    community: text('community'),
    keyword: text('keyword'),
    statuses,
    drafted: drafted ? drafted === '1' : null,
    minComments: intParam(q, 'minComments', 1e7),
    minScore: intParam(q, 'minScore', 100),
    minRedditScore: intParam(q, 'minRedditScore', 1e7),
  };
}

// When the Lead was first found: discoveredAt if recorded, else the fetch time.
export const discoveredMs = (p) => Date.parse(p.discoveredAt || p.fetchedAt || '') || 0;
const fitScore = (p) => p.intent?.score ?? null;

// Names a Lead mentions: its competitor (when a name) plus mentions[], trimmed, de-duplicated.
export function mentionNames(p) {
  const raw = [
    typeof p.competitor === 'string' ? p.competitor : null,
    ...(Array.isArray(p.mentions) ? p.mentions : []),
  ];
  const seen = new Map();
  for (const n of raw) {
    const s = typeof n === 'string' ? n.trim() : '';
    if (s && !seen.has(s.toLowerCase())) seen.set(s.toLowerCase(), s);
  }
  return [...seen.values()];
}
const isMention = (p) => Boolean(p.competitor) || mentionNames(p).length > 0;

export function listInbox(products, query, { threshold, now = Date.now() }) {
  const communities = new Set();
  const keywords = new Set();
  const mentions = new Map();
  const leads = [];
  for (const { slug, name, posts } of products) {
    for (const p of Object.values(posts || {})) {
      if (p.subreddit) communities.add(p.subreddit);
      for (const k of p.matchedKeywords || []) keywords.add(k);
      if (!matches(p, query, threshold, now)) continue;
      const names = mentionNames(p);
      if (query.view === 'mentions') {
        for (const n of names) if (!mentions.has(n.toLowerCase())) mentions.set(n.toLowerCase(), n);
        if (query.mention && !names.some((n) => n.toLowerCase() === query.mention)) continue;
      }
      leads.push({ ...p, product: slug, productName: name || slug });
    }
  }
  leads.sort(
    (a, b) =>
      (fitScore(b) ?? -1) - (fitScore(a) ?? -1) ||
      (b.createdUtc ?? 0) - (a.createdUtc ?? 0) ||
      discoveredMs(b) - discoveredMs(a),
  );
  const sorted = (s) => [...s].sort((a, b) => a.localeCompare(b));
  return {
    leads,
    communities: sorted(communities),
    keywords: sorted(keywords),
    mentions: sorted(mentions.values()),
  };
}

function matches(p, q, threshold, now) {
  const status = STATUSES.includes(p.status) ? p.status : 'new';
  if (q.view === 'replies' && (!p.draft?.text || !OPEN.has(status))) return false;
  if (q.view === 'mentions' && !isMention(p)) return false;
  if (q.tab === 'archived' && status !== 'archived') return false;
  if (q.tab === 'all' && status === 'archived' && !q.statuses.includes('archived')) return false;
  if ((q.tab === 'today' || q.tab === 'best') && !OPEN.has(status)) return false;
  if (q.tab === 'today' && now - discoveredMs(p) > DAY_MS) return false;
  if (q.tab === 'best' && (fitScore(p) ?? -1) < threshold) return false;
  if (q.statuses.length && !q.statuses.includes(status)) return false;
  if (q.search) {
    const hay = [p.title, p.body, p.subreddit, p.author].map((s) => String(s || '').toLowerCase());
    if (!hay.some((s) => s.includes(q.search))) return false;
  }
  if (q.community && String(p.subreddit || '').toLowerCase() !== q.community) return false;
  if (q.keyword && !(p.matchedKeywords || []).some((k) => String(k).toLowerCase() === q.keyword)) return false;
  if (q.drafted !== null && Boolean(p.draft?.text) !== q.drafted) return false;
  if (q.minComments !== null && (p.numComments ?? 0) < q.minComments) return false;
  if (q.minScore !== null && (fitScore(p) ?? -1) < q.minScore) return false;
  if (q.minRedditScore !== null && (p.redditScore ?? 0) < q.minRedditScore) return false;
  return true;
}

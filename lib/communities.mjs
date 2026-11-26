// Communities (watched subreddits) per Product: monitoring, fit status and activity series.
// Pure functions; no I/O. A Product config keeps `subreddits: string[]` and an optional
// `unmonitored: string[]` of names that Discovery must skip.

export const QUALIFIED_SCORE = 70;
export const PROMISING_MIN = 2;
export const SERIES_DAYS = 30;
export const COMMUNITY_RE = /^[A-Za-z0-9_]{2,21}$/;

export const cleanCommunity = (s) =>
  String(s ?? '')
    .trim()
    .replace(/^\/?r\//i, '')
    .replace(/\/+$/, '');

// A Community entry may be a string or {name|subreddit, monitoring}.
const entryName = (c) => (c && typeof c === 'object' ? (c.name ?? c.subreddit) : c);
const key = (s) => cleanCommunity(entryName(s)).toLowerCase();

// -> the Product's Communities that Discovery should search (names as written, minus "r/").
// Skips names listed in cfg.unmonitored and entries set to {monitoring: false}.
export function monitoredSubreddits(cfg) {
  const off = new Set((cfg?.unmonitored || []).map(key));
  return (cfg?.subreddits || [])
    .filter((c) => !(c && typeof c === 'object' && c.monitoring === false))
    .map((c) => cleanCommunity(entryName(c)))
    .filter((s) => s && !off.has(s.toLowerCase()));
}

export const isQualified = (lead) => (lead?.intent?.score ?? -1) >= QUALIFIED_SCORE;

// 'promising' (>= 2 Leads at 70+), 'exploring' (no Leads), else 'review'.
export function fitStatus(leads) {
  if (!leads.length) return 'exploring';
  return leads.filter(isQualified).length >= PROMISING_MIN ? 'promising' : 'review';
}

const leadTime = (l) => Date.parse(l.fetchedAt || '') || (l.createdUtc ? l.createdUtc * 1000 : 0);

// -> [{ date: 'YYYY-MM-DD', count }] for the last 30 UTC days (today last), by discovery date.
export function dailySeries(leads, now = Date.now()) {
  const DAY = 86400000;
  const today = Math.floor(now / DAY);
  const counts = new Array(SERIES_DAYS).fill(0);
  for (const l of leads) {
    const t = leadTime(l);
    if (!t) continue;
    const i = SERIES_DAYS - 1 - (today - Math.floor(t / DAY));
    if (i >= 0 && i < SERIES_DAYS) counts[i]++;
  }
  return counts.map((count, i) => ({
    date: new Date((today - (SERIES_DAYS - 1 - i)) * DAY).toISOString().slice(0, 10),
    count,
  }));
}

// -> [{ name, monitored, status, leads, qualified, series, redditUrl }] in config order.
export function summarizeCommunities(cfg, posts, now = Date.now()) {
  const off = new Set((cfg.unmonitored || []).map(key));
  const bySub = new Map();
  for (const p of posts) {
    const k = key(p.subreddit);
    if (!bySub.has(k)) bySub.set(k, []);
    bySub.get(k).push(p);
  }
  return (cfg.subreddits || [])
    .map((c) => cleanCommunity(entryName(c)))
    .map((name) => {
      const leads = bySub.get(name.toLowerCase()) || [];
      return {
        name,
        monitored: !off.has(name.toLowerCase()),
        status: fitStatus(leads),
        leads: leads.length,
        qualified: leads.filter(isQualified).length,
        series: dailySeries(leads, now),
        redditUrl: `https://www.reddit.com/r/${encodeURIComponent(name)}/`,
      };
    });
}

export function communityLeads(posts, name) {
  return posts.filter((p) => key(p.subreddit) === key(name));
}

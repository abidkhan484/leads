#!/usr/bin/env node
// reddit-leads CLI. Read-only on Reddit; drafts are for the user to post by hand.
import { writeFileSync, mkdirSync, existsSync, readFileSync, renameSync, statSync, realpathSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as store from '../lib/store.mjs';
import * as reddit from '../lib/reddit.mjs';
import * as ai from '../lib/ai.mjs';
import * as discover from '../lib/discover.mjs';
import * as exporter from '../lib/export.mjs';

const USAGE = `reddit-leads: find Reddit posts with buying intent for your product (read-only).

Usage: node bin/leads.mjs <command> [args]

Commands:
  init <slug> <url>                 create config/projects/<slug>.json, then run analyze
  analyze <slug>                    brand analysis of the product URL; merges suggested
                                    keywords/subreddits/competitors into the config
  fetch <slug> [--source websearch|reddit] [--max-queries N] [--export FILE [--no-store]]
                                    find + prefilter Reddit posts into data/<slug>/posts.json.
                                    Source: Reddit OAuth API when REDDIT_CLIENT_ID/SECRET are
                                    set, otherwise web search via claude -p (WebSearch only;
                                    4 queries per claude call, default cap 16 queries).
                                    --export also writes a portable file (source defaults to
                                    reddit); --no-store skips the local store.
                                    Stops the whole run on HTTP 403 or a block page.
  probe [--sub NAME]                ONE anonymous GET to r/NAME/new.json (default shopify):
                                    is Reddit reachable from this network? Exit 0 if yes
  import-export <file> [--project <slug>]
                                    merge a fetch --export file into the local store
                                    (never touches scores, drafts, status or notes)
  import <slug> <url|file> [--text "..."|--text-file F] [--title "..."]
                                    add Reddit thread URL(s) by hand (file: one URL per line);
                                    optional pasted post text for a single URL
  score <slug> [--limit N]          score unscored posts 0-100 for buying intent (default 100)
  draft <slug> [--min N] [--limit N]
                                    draft replies for posts scoring >= N
                                    (default: minScoreForDraft; limit default 10)
  subreddits <slug>                 subreddit stats -> data/<slug>/subreddits.json
  daily [<slug>|--all] [--source ..] fetch -> score -> draft -> data/<slug>/digests/YYYY-MM-DD.md
  help                              this message

Never posts, comments, votes or DMs. Optional Reddit OAuth via REDDIT_CLIENT_ID /
REDDIT_CLIENT_SECRET (load with: node --env-file-if-exists=.env bin/leads.mjs ...).
Models: LEADS_SCORE_MODEL (default haiku), LEADS_DRAFT_MODEL (default sonnet),
LEADS_SEARCH_MODEL (default haiku). claude binary: LEADS_CLAUDE_BIN, else PATH, else
~/.local/bin/claude.`;

// Flags each command understands; anything else gets a warning (and is ignored).
const KNOWN_FLAGS = {
  fetch: ['source', 'max-queries', 'export', 'no-store'],
  probe: ['sub'],
  'import-export': ['project'],
  score: ['limit'],
  draft: ['min', 'limit'],
  daily: ['all', 'source', 'max-queries'],
  import: ['text', 'text-file', 'title'],
};

class UsageError extends Error {}

function parseArgs(argv) {
  const pos = [],
    flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all' || a === '--help' || a === '-h' || a === '--no-store') flags[a.replace(/^-+/, '')] = true;
    else if (a.startsWith('--')) {
      const [k, v] = a.includes('=') ? a.slice(2).split('=', 2) : [a.slice(2), argv[++i]];
      if (v === undefined) throw new UsageError(`missing value for --${k}`);
      flags[k] = v;
    } else pos.push(a);
  }
  return { pos, flags };
}

function intFlag(flags, name, def) {
  if (flags[name] === undefined) return def;
  const n = Number(flags[name]);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a non-negative integer`);
  return n;
}

function needSlug(pos, cmd) {
  if (!pos[0]) throw new UsageError(`${cmd}: missing <slug>`);
  return pos[0];
}

// ---------------------------------------------------------------------------
// HTML -> text for brand analysis
// ---------------------------------------------------------------------------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export function htmlToText(html, cap = 15000) {
  let s = String(html || '');
  const title = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
  const metas = [...s.matchAll(/<meta\s[^>]*(?:name|property)=["'](?:description|og:description|og:title)["'][^>]*>/gi)]
    .map((m) => m[0].match(/content=["']([^"']*)["']/i)?.[1])
    .filter(Boolean);
  s = s
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|section|article|tr|br)\s*>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const decode = (t) =>
    t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try {
          return String.fromCodePoint(code);
        } catch {
          return ' ';
        }
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
  const body = decode(s)
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  const head = [decode(title).trim(), ...metas.map(decode)].filter(Boolean).join('\n');
  return (head ? `${head}\n\n${body}` : body).slice(0, cap);
}

async function fetchPage(url) {
  if (!/^https?:\/\//i.test(url || ''))
    throw new Error(`project url must start with http(s)://, got: ${url || '(empty)'}`);
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; reddit-leads/0.1; personal research tool)',
      Accept: 'text/html,*/*',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`fetching ${url} failed: HTTP ${res.status}`);
  return res.text();
}

// Union keeping user entries first, case-insensitive dedupe. Returns {merged, added}.
export function mergeList(existing = [], suggested = []) {
  const seen = new Set(existing.map((x) => String(x).toLowerCase()));
  const added = [];
  for (const s of suggested) {
    const k = String(s).toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      added.push(s);
    }
  }
  return { merged: [...existing, ...added], added };
}

export function mergeAnalysis(cfg, a) {
  const next = { ...cfg };
  const changes = [];
  if (!String(cfg.description || '').trim() && a.description) {
    next.description = a.description;
    changes.push(`description: set`);
  } else if (a.description && a.description !== cfg.description) {
    changes.push(`description: kept yours (suggestion: ${a.description})`);
  }
  for (const f of ['keywords', 'subreddits', 'competitors', 'negativeKeywords']) {
    const { merged, added } = mergeList(cfg[f] || [], a[f] || []);
    next[f] = merged;
    if (added.length) changes.push(`${f}: + ${added.join(', ')}`);
  }
  return { cfg: next, changes };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
async function cmdAnalyze(slug, io) {
  const cfg = store.loadProject(slug);
  io.log(`Fetching ${cfg.url} ...`);
  const text = htmlToText(await fetchPage(cfg.url));
  if (text.length < 50) io.log('warning: very little text on the page (JS-rendered site?); analysis may be weak');
  io.log(`Analysing brand (${text.length} chars) with claude ...`);
  const a = await ai.analyzeBrand(cfg, text, { log: io.err });
  const { cfg: next, changes } = mergeAnalysis(cfg, a);
  store.saveProject(next);
  io.log(
    changes.length
      ? `Updated config/projects/${slug}.json:\n  ${changes.join('\n  ')}`
      : 'No changes: config already covers the suggestions.',
  );
  return next;
}

async function cmdInit(slug, url, io) {
  if (!slug || !url) throw new UsageError('init: usage: init <slug> <url>');
  if (store.listProjects().includes(slug))
    throw new Error(`project ${slug} already exists; use "analyze ${slug}" to refresh it`);
  const cfg = store.defaultProject(slug, url);
  try {
    cfg.name = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    throw new Error(`invalid url: ${url}`);
  }
  store.saveProject(cfg);
  io.log(`Created config/projects/${slug}.json`);
  return cmdAnalyze(slug, io);
}

// OAuth API when app credentials are configured, else web search; --source overrides.
export function pickSource(flags = {}, env = process.env) {
  if (flags.source !== undefined) {
    if (!['websearch', 'reddit'].includes(flags.source)) throw new UsageError('--source must be websearch or reddit');
    return flags.source;
  }
  return env.REDDIT_CLIENT_ID && env.REDDIT_CLIENT_SECRET ? 'reddit' : 'websearch';
}

const BLOCKED_HELP =
  'Reddit is refusing this network. Do not retry from here (no proxies, no other headers):\n' +
  '  run "node bin/leads.mjs probe" on another network, see docs/REMOTE-FETCH.md.';

// Atomic write (temp file + rename) so a half-written export is never left behind.
function writeFileAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

async function cmdFetch(slug, flags, io) {
  const cfg = store.loadProject(slug);
  const exportFile = flags.export === undefined ? null : resolve(String(flags.export));
  if (flags['no-store'] && !exportFile) throw new UsageError('--no-store needs --export <file>');
  const source = pickSource(exportFile && flags.source === undefined ? { source: 'reddit' } : flags);
  const started = Date.now();
  let r;
  if (source === 'reddit') {
    io.log(`Fetching Reddit for ${slug} (${cfg.subreddits.length} subreddits, ${cfg.keywords.length} keywords) ...`);
    try {
      r = await reddit.fetchForProject(cfg, { client: io.client, log: io.log });
    } catch (e) {
      if (e.blocked) throw new Error(`${e.message}\n${BLOCKED_HELP}`, { cause: e });
      throw e;
    }
  } else {
    const maxQueries = intFlag(flags, 'max-queries', discover.DEFAULT_MAX_QUERIES);
    io.log(
      `Searching the web for Reddit threads for ${slug} (${cfg.subreddits.length} subreddits, ${cfg.keywords.length} keywords; claude -p + WebSearch) ...`,
    );
    r = await discover.discoverForProject(cfg, { log: io.log, maxQueries });
  }
  const { added, updated } = flags['no-store'] ? { added: 0, updated: 0 } : store.upsertFetched(slug, r.posts);
  const secs = Math.round((Date.now() - started) / 1000);
  io.log(
    flags['no-store']
      ? `Seen ${r.seen} posts, ${r.posts.length} passed the prefilter (${source}, ${secs}s; local store not touched).`
      : `Seen ${r.seen} posts, ${r.posts.length} passed the prefilter: ${added} new, ${updated} updated (${source}, ${secs}s).`,
  );
  const what = source === 'reddit' ? 'Reddit request' : 'web search call';
  if (r.errors.length) io.err(`${r.errors.length} ${what}(s) failed:\n  ${r.errors.join('\n  ')}`);
  if (source === 'reddit' && r.errors.some((e) => /HTTP 403/.test(e)) && !process.env.REDDIT_CLIENT_ID) {
    io.err(
      'hint: Reddit blocks unauthenticated JSON requests (HTTP 403). Use the default web search\n' +
        '  source (--source websearch), or set REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET in .env and run with\n' +
        '  node --env-file-if-exists=.env bin/leads.mjs ...',
    );
  }
  if (r.requests && r.errors.length === r.requests) throw new Error(`all ${r.requests} ${what}s failed`);
  if (exportFile) {
    writeFileAtomic(exportFile, JSON.stringify(exporter.buildExport(slug, r.posts), null, 2) + '\n');
    io.log(`Exported ${r.posts.length} post(s) to ${exportFile}`);
    io.log(`Next, on the machine with the dashboard: node bin/leads.mjs import-export <file>`);
  }
  return { ...r, added, updated, source, exportFile };
}

// probe: exactly one anonymous GET. Returns the exit code (0 reachable, 1 not).
async function cmdProbe(flags, io) {
  const sub = flags.sub ?? 'shopify';
  io.log(`Probing Reddit with one anonymous request (User-Agent: ${reddit.USER_AGENT}) ...`);
  const r = await reddit.probe({ sub, fetch: io.fetch });
  const rl = r.rateLimit;
  io.log(`URL:         ${r.url}`);
  io.log(`HTTP status: ${r.status ?? '(no response)'}`);
  io.log(`Rate limit:  remaining=${rl.remaining ?? '-'} used=${rl.used ?? '-'} reset=${rl.reset ?? '-'}s`);
  io.log(`Posts:       ${r.posts ?? '-'}`);
  if (r.detail) io.log(`Detail:      ${r.detail}`);
  io.log(`Verdict:     ${r.verdict}`);
  if (!r.reachable && r.status === 403) io.log('Stop here: do not retry or work around it. See docs/REMOTE-FETCH.md.');
  return r.reachable ? 0 : 1;
}

// import-export <file> [--project slug]: validate, then merge via upsertFetched.
async function cmdImportExport(file, flags, io) {
  if (!file) throw new UsageError('import-export: usage: import-export <file.json> [--project <slug>]');
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`import-export: no such file: ${path}`);
  if (statSync(path).size > exporter.MAX_FILE_BYTES)
    throw new Error(`import-export: ${path} is larger than ${exporter.MAX_FILE_BYTES} bytes`);
  let obj;
  try {
    obj = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`import-export: ${path} is not valid JSON (${e.message})`, { cause: e });
  }
  const data = exporter.validateExport(obj);
  const slug = flags.project ?? data.project;
  store.loadProject(slug); // the project must exist here (for score/draft afterwards)
  if (slug !== data.project) io.log(`Note: file was exported for "${data.project}", importing into "${slug}".`);
  const { added, updated } = store.upsertFetched(slug, data.posts);
  io.log(
    `Imported ${data.posts.length} post(s) from ${data.host || 'unknown host'} (exported ${data.exportedAt}): ${added} added, ${updated} updated.`,
  );
  io.log(`Next: node bin/leads.mjs score ${slug} && node bin/leads.mjs draft ${slug} (or use the dashboard).`);
  return { added, updated };
}

// import <slug> <url|file>: manual Reddit thread URLs (source "manual"); never contacts Reddit.
async function cmdImport(slug, target, flags, io) {
  if (!target)
    throw new UsageError('import: usage: import <slug> <url|file> [--text "..."|--text-file F] [--title "..."]');
  const cfg = store.loadProject(slug);
  let urls;
  if (/^(https?:\/\/|(www\.|old\.)?reddit\.com\/)/i.test(target)) urls = [target];
  else if (existsSync(target)) {
    urls = readFileSync(target, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => l.split(/\s+/)[0]);
  } else throw new Error(`import: ${target} is neither a URL nor a readable file`);
  if (flags.text !== undefined && flags['text-file'] !== undefined)
    throw new UsageError('import: use --text or --text-file, not both');
  const text = flags['text-file'] !== undefined ? readFileSync(flags['text-file'], 'utf8') : flags.text;
  if ((text !== undefined || flags.title !== undefined) && urls.length !== 1)
    throw new UsageError('import: --text/--text-file/--title need exactly one URL');
  const existingPosts = store.loadPosts(slug).posts;
  const posts = [],
    bad = [];
  for (const u of urls) {
    try {
      const id = discover.normalizeRedditUrl(u)?.id;
      posts.push(
        discover.manualPost(u, { text, title: flags.title, cfg, existing: id ? existingPosts[id] : undefined }),
      );
    } catch (e) {
      bad.push(e.message);
    }
  }
  if (bad.length) io.err(`${bad.length} line(s) skipped:\n  ${bad.join('\n  ')}`);
  if (!posts.length) throw new Error('import: no valid Reddit thread URLs');
  const { added, updated } = store.upsertFetched(slug, posts);
  io.log(
    `Imported ${posts.length} thread(s): ${added} new, ${updated} updated.${text === undefined ? ' Paste the post text in the dashboard (or use --text) so scoring and drafts see the full post.' : ''}`,
  );
  return { added, updated };
}

async function cmdScore(slug, flags, io) {
  const cfg = store.loadProject(slug);
  const limit = intFlag(flags, 'limit', 100);
  const todo = store
    .queryPosts(slug, { scored: false, sort: 'new' })
    .filter((p) => p.status !== 'rejected' && p.status !== 'archived')
    .slice(0, limit);
  if (!todo.length) {
    io.log('Nothing to score.');
    return [];
  }
  io.log(`Scoring ${todo.length} post(s) in batches of ${ai.BATCH_SIZE} ...`);
  const scoredAt = () => new Date().toISOString();
  const res = await ai.scorePosts(cfg, todo, {
    log: io.err,
    onBatch: (batch) => {
      // one locked read-modify-write per batch (dashboard edits made meanwhile are kept)
      store.updatePosts(slug, (s) => {
        const at = scoredAt();
        for (const r of batch)
          if (s.posts[r.id])
            s.posts[r.id].intent = { score: r.score, category: r.category, reason: r.reason, scoredAt: at };
      });
      io.log(`  scored ${batch.length}`);
    },
  });
  const hot = res.filter((r) => r.score >= cfg.minScoreForDraft).length;
  io.log(`Scored ${res.length}/${todo.length}; ${hot} at or above ${cfg.minScoreForDraft}.`);
  return res;
}

async function cmdDraft(slug, flags, io) {
  const cfg = store.loadProject(slug);
  const min = intFlag(flags, 'min', cfg.minScoreForDraft);
  const limit = intFlag(flags, 'limit', 10);
  const todo = store
    .queryPosts(slug, { minScore: min, hasDraft: false, sort: 'score' })
    .filter((p) => p.status === 'new' || p.status === 'pending')
    .slice(0, limit);
  if (!todo.length) {
    io.log(`No undrafted posts scoring >= ${min}.`);
    return 0;
  }
  io.log(`Drafting ${todo.length} repl${todo.length === 1 ? 'y' : 'ies'} ...`);
  let n = 0;
  for (const p of todo) {
    try {
      const { text } = await ai.draftReply(cfg, p, { log: io.err });
      // Locked write; never overwrite a draft the user typed in the dashboard meanwhile.
      const wrote = store.updatePosts(slug, (s) => {
        const cur = s.posts[p.id];
        if (!cur || cur.draft) return false;
        cur.draft = { text, generatedAt: new Date().toISOString(), edited: false };
        return true;
      });
      if (!wrote) {
        io.log(`  skipped ${p.id}: a draft was added meanwhile`);
        continue;
      }
      n++;
      io.log(`  [${p.intent.score}] ${String(p.title ?? '').slice(0, 70)}`);
    } catch (e) {
      io.err(`  draft failed for ${p.id}: ${e.message}`);
    }
  }
  io.log(`Drafted ${n}/${todo.length}.`);
  return n;
}

async function cmdSubreddits(slug, io) {
  const cfg = store.loadProject(slug);
  if (!cfg.subreddits.length) throw new Error(`project ${slug} has no subreddits`);
  io.log(`Analysing ${cfg.subreddits.length} subreddit(s) ...`);
  const r = await reddit.analyzeSubreddits(cfg, { client: io.client, log: io.log });
  mkdirSync(store.dataDir(slug), { recursive: true });
  writeFileSync(join(store.dataDir(slug), 'subreddits.json'), JSON.stringify(r, null, 2) + '\n');
  const fmt = (v) => (v == null ? '-' : typeof v === 'number' ? v.toLocaleString('en-US') : String(v));
  const rows = [
    ['subreddit', 'subscribers', 'active', 'posts/day', 'avg comments', 'nsfw'],
    ...r.subreddits.map((s) =>
      s.error
        ? [`r/${s.subreddit}`, `error: ${s.error}`, '', '', '', '']
        : [
            `r/${s.subreddit}`,
            fmt(s.subscribers),
            fmt(s.activeUsers),
            fmt(s.postsPerDay),
            fmt(s.avgComments),
            s.over18 ? 'yes' : 'no',
          ],
    ),
  ];
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const row of rows) io.log(row.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join('  '));
  io.log(`Saved data/${slug}/subreddits.json`);
  return r;
}

export function renderDigest(cfg, posts, { date, stats = {} } = {}) {
  const lines = [`# ${cfg.name}: Reddit leads ${date}`, ''];
  if (Object.keys(stats).length)
    lines.push(
      Object.entries(stats)
        .map(([k, v]) => `${k}: ${v}`)
        .join(' · '),
      '',
    );
  if (!posts.length) lines.push('_No scored leads yet._');
  for (const [i, p] of posts.entries()) {
    const age = p.createdUtc
      ? `${Math.max(0, Math.round((Date.now() / 1000 - p.createdUtc) / 3600))}h ago`
      : 'date unknown';
    lines.push(
      `## ${i + 1}. [${p.intent.score}] ${String(p.title ?? '')
        .replace(/\s+/g, ' ')
        .trim()}`,
      '',
    );
    const meta = [
      `r/${p.subreddit}`,
      p.intent.category,
      age,
      p.numComments != null ? `${p.numComments} comments` : null,
      p.source === 'websearch' && !p.bodyEdited ? 'snippet only' : null,
      `status: ${p.status}`,
    ];
    lines.push(meta.filter(Boolean).join(' · '));
    lines.push(`Link: ${p.url}`);
    if (p.matchedKeywords?.length) lines.push(`Keywords: ${p.matchedKeywords.join(', ')}`);
    lines.push('', `**Why:** ${p.intent.reason || '-'}`, '');
    if (p.draft?.text)
      lines.push(
        '**Draft reply** (review, then post by hand):',
        '',
        ...p.draft.text.split('\n').map((l) => `> ${l}`),
        '',
      );
    else lines.push('_No draft (below draft threshold or not drafted yet)._', '');
  }
  return lines.join('\n') + '\n';
}

// YYYY-MM-DD in the machine's local time zone (digest file names).
export function localDate(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function dailyOne(slug, flags, io) {
  const cfg = store.loadProject(slug);
  io.log(`== ${slug} ==`);
  const f = await cmdFetch(slug, flags, io);
  const scored = await cmdScore(slug, {}, io);
  const drafted = await cmdDraft(slug, {}, io);
  const top = store
    .queryPosts(slug, { scored: true, minScore: 40, sinceDays: cfg.maxAgeDays, sort: 'score' })
    .filter((p) => p.status === 'new' || p.status === 'pending')
    .slice(0, 20);
  const date = localDate();
  const dir = join(store.dataDir(slug), 'digests');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${date}.md`);
  writeFileSync(
    file,
    renderDigest(cfg, top, { date, stats: { 'new posts': f.added, scored: scored.length, drafted } }),
  );
  io.log(`Digest: ${file}`);
  return file;
}

async function cmdDaily(pos, flags, io) {
  const slugs = flags.all ? store.listProjects() : [needSlug(pos, 'daily')];
  if (!slugs.length) throw new Error('no projects; run "init <slug> <url>" first');
  const failed = [];
  for (const slug of slugs) {
    try {
      await dailyOne(slug, flags, io);
    } catch (e) {
      if (slugs.length === 1) throw e;
      failed.push(slug);
      io.err(`daily ${slug} failed: ${e.message}`);
    }
  }
  if (failed.length) throw new Error(`daily failed for: ${failed.join(', ')}`);
}

export async function main(argv = process.argv.slice(2), io = {}) {
  io = { log: console.log, err: console.error, client: undefined, fetch: undefined, ...io };
  const { pos, flags } = parseArgs(argv);
  const cmd = pos.shift();
  if (!cmd || cmd === 'help' || flags.help) {
    io.log(USAGE);
    return 0;
  }
  for (const f of Object.keys(flags)) {
    if (!(KNOWN_FLAGS[cmd] || []).includes(f)) io.err(`warning: unknown option --${f} for "${cmd}" (ignored)`);
  }
  switch (cmd) {
    case 'init':
      await cmdInit(pos[0], pos[1], io);
      break;
    case 'analyze':
      await cmdAnalyze(needSlug(pos, cmd), io);
      break;
    case 'fetch':
      await cmdFetch(needSlug(pos, cmd), flags, io);
      break;
    case 'import':
      await cmdImport(needSlug(pos, cmd), pos[1], flags, io);
      break;
    case 'score':
      await cmdScore(needSlug(pos, cmd), flags, io);
      break;
    case 'draft':
      await cmdDraft(needSlug(pos, cmd), flags, io);
      break;
    case 'subreddits':
      await cmdSubreddits(needSlug(pos, cmd), io);
      break;
    case 'daily':
      await cmdDaily(pos, flags, io);
      break;
    case 'probe':
      return cmdProbe(flags, io);
    case 'import-export':
      await cmdImportExport(pos[0], flags, io);
      break;
    default:
      throw new UsageError(`unknown command: ${cmd}`);
  }
  return 0;
}

// Entry-point check that also holds on Windows (drive-letter case) and through symlinks.
function isMain() {
  try {
    return realpathSync(resolve(process.argv[1] || '')) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`error: ${e.message}`);
      if (e instanceof UsageError) console.error('\nRun "node bin/leads.mjs help" for usage.');
      process.exitCode = e instanceof UsageError ? 2 : 1;
    },
  );
}

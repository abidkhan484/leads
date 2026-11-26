// Run pipeline: one entry point for a full Run (Discovery -> scoring -> drafting -> digest)
// for one Product or all of them. Used by the CLI `daily` command (and later the dashboard).
//
// Dependencies are injected (real ones by default): `fetch`, the Claude runner, a clock
// ({now, sleep}) and a CPU temperature reader. Progress is kept in a per-Product Run state
// file so an interrupted Run resumes without redoing finished steps. One Run at a time
// across processes (Run lock file). Each Run appends one Activity entry per Product.
//
// Adding a step: write `async function xStep(ctx, st)` and add it to STEPS in order. `st`
// is that step's own slot in the state file (persist progress with ctx.save()); its return
// value is merged into the Activity counts.
import { writeFileSync, mkdirSync, existsSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import * as store from './store.mjs';
import * as reddit from './reddit.mjs';
import * as ai from './ai.mjs';
import * as discover from './discover.mjs';
import { retrievalStep } from './retrieval.mjs';
import { tryLock, lockOwner } from './lock.mjs';
import { loadWorkspaceSettings } from './settings.mjs';
import { cpuTempC, waitForCool, SOFT_LIMIT_C } from './temp.mjs';

export const STATE_VERSION = 1;

export const BLOCKED_HELP =
  'Reddit is refusing this network. Do not retry from here (no proxies, no other headers):\n' +
  '  run "node bin/leads.mjs probe" on another network, see docs/REMOTE-FETCH.md.';

export class RunInProgressError extends Error {
  constructor(pid) {
    super(`a Run is already in progress${pid ? ` (pid ${pid})` : ''}; wait for it to finish`);
    this.name = 'RunInProgressError';
    this.pid = pid;
  }
}

export const runLockPath = () => process.env.LEADS_RUN_LOCK || join(store.ROOT, 'data', '.run.lock');
export const runStatePath = (slug) => join(store.dataDir(slug), 'run-state.json');

export const realClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

// ---------------------------------------------------------------------------
// Run state file
// ---------------------------------------------------------------------------
export function loadRunState(slug) {
  const p = runStatePath(slug);
  if (!existsSync(p)) return null;
  try {
    const s = JSON.parse(readFileSync(p, 'utf8'));
    return s?.version === STATE_VERSION && s.steps ? s : null;
  } catch {
    return null; // torn/corrupt: start over
  }
}

function saveRunState(slug, state) {
  const p = runStatePath(slug);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, p);
}

function clearRunState(slug) {
  try {
    unlinkSync(runStatePath(slug));
  } catch {
    /* already gone */
  }
}

// Every Product name (this one first), for mentions detected during scoring.
function productNames(cfg) {
  const names = [cfg.name];
  for (const slug of store.listProjects()) {
    try {
      names.push(store.loadProject(slug).name);
    } catch {
      /* unreadable Product config: skip */
    }
  }
  return names.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------
async function discoveryStep(ctx, st) {
  const { slug, cfg, opts, log, err } = ctx;
  if (opts.source === 'reddit') return redditDiscovery(ctx);
  const names = discover.resolveSources(opts.source);
  log(`Discovery for ${slug} (sources: ${names.join(', ')}) ...`);
  // Per-query progress lives in `st` (saved after every query), so a resumed Run skips
  // the queries it already finished. Leads are stored as each query's results arrive.
  st.added ||= 0;
  st.updated ||= 0;
  const r = await discover.discover(cfg, {
    sources: names,
    fetch: ctx.fetch,
    ask: ctx.ask,
    clock: ctx.clock,
    log,
    maxQueries: opts.maxQueries,
    state: st,
    save: ctx.save,
    onPosts: (posts) => {
      const { added, updated } = store.upsertFetched(slug, posts);
      st.added += added;
      st.updated += updated;
    },
  });
  log(`Seen ${r.seen} threads: ${st.added} new, ${st.updated} updated (${names.join(', ')}).`);
  if (r.errors.length) err(`${r.errors.length} search problem(s):\n  ${r.errors.join('\n  ')}`);
  ctx.errors.push(...r.errors);
  if (r.requests && r.failed === r.requests) throw new Error(`all ${r.requests} search requests failed`);
  return { seen: r.seen, added: st.added, updated: st.updated, requests: r.requests, sources: r.sources };
}

// Legacy OAuth Reddit API path (`--source reddit`, needs REDDIT_CLIENT_ID/SECRET).
async function redditDiscovery(ctx) {
  const { slug, cfg, opts, log, err } = ctx;
  log(`Fetching Reddit for ${slug} (${cfg.subreddits.length} subreddits, ${cfg.keywords.length} keywords) ...`);
  const client =
    opts.client || reddit.createClient({ fetch: ctx.fetch, sleep: ctx.clock.sleep, now: ctx.clock.now, log });
  let r;
  try {
    r = await reddit.fetchForProject(cfg, { client, log });
  } catch (e) {
    if (e.blocked) throw new Error(`${e.message}\n${BLOCKED_HELP}`, { cause: e });
    throw e;
  }
  const { added, updated } = store.upsertFetched(slug, r.posts);
  log(`Seen ${r.seen} posts, ${r.posts.length} passed the prefilter: ${added} new, ${updated} updated (reddit).`);
  if (r.errors.length) err(`${r.errors.length} Reddit request(s) failed:\n  ${r.errors.join('\n  ')}`);
  ctx.errors.push(...r.errors);
  if (r.requests && r.errors.length === r.requests) throw new Error(`all ${r.requests} Reddit requests failed`);
  return { seen: r.seen, added, updated, requests: r.requests || 0 };
}

// Scores every unscored, open Lead in batches; each batch is stored and recorded before the next.
// `limit` is opt-in (CLI --limit). Stores intent {score, category, reason}, fit, summary,
// competitor and mentions. Old Leads scored before fit existed keep working (fit is optional).
export async function scorePending(
  slug,
  cfg,
  { limit = Infinity, log = () => {}, err = log, aiOpts = {}, now, onBatch } = {},
) {
  const todo = store
    .queryPosts(slug, { scored: false, sort: 'new' })
    .filter((p) => p.status !== 'rejected' && p.status !== 'archived')
    .slice(0, limit);
  if (!todo.length) {
    log('Nothing to score.');
    return [];
  }
  log(`Scoring ${todo.length} post(s) in batches of ${ai.BATCH_SIZE} ...`);
  const res = await ai.scorePosts(cfg, todo, {
    log: err,
    ...aiOpts,
    now,
    products: productNames(cfg),
    onBatch: (batch) => {
      // one locked read-modify-write per batch (dashboard edits made meanwhile are kept)
      store.updatePosts(slug, (s) => {
        const at = new Date().toISOString();
        for (const r of batch)
          if (s.posts[r.id])
            Object.assign(s.posts[r.id], {
              intent: { score: r.score, category: r.category, reason: r.reason, scoredAt: at },
              fit: r.fit,
              summary: r.summary,
              competitor: r.competitor,
              mentions: r.mentions,
            });
      });
      log(`  scored ${batch.length}`);
      if (onBatch) onBatch(batch);
    },
  });
  const hot = res.filter((r) => r.score >= cfg.minScoreForDraft).length;
  log(`Scored ${res.length}/${todo.length}; ${hot} at or above ${cfg.minScoreForDraft}.`);
  return res;
}

async function scoringStep(ctx, st) {
  st.scoredIds ||= [];
  const res = await scorePending(ctx.slug, ctx.cfg, {
    log: ctx.log,
    err: ctx.err,
    aiOpts: ctx.aiOpts,
    now: ctx.clock.now(),
    onBatch: (batch) => {
      st.scoredIds.push(...batch.map((r) => r.id));
      ctx.counts.scored = (ctx.counts.scored || 0) + batch.length;
      ctx.save();
    },
  });
  return { scored: res.length };
}

// Drafts replies for every open Lead at or above `min` (`limit` is opt-in, CLI --limit).
// Per-Lead failures are logged, not thrown.
export async function draftPending(
  slug,
  cfg,
  { min = cfg.minScoreForDraft, limit = Infinity, log = () => {}, err = log, aiOpts = {}, onDraft } = {},
) {
  const todo = store
    .queryPosts(slug, { minScore: min, hasDraft: false, sort: 'score' })
    .filter((p) => p.status === 'new' || p.status === 'pending')
    .slice(0, limit);
  const errors = [];
  if (!todo.length) {
    log(`No undrafted posts scoring >= ${min}.`);
    return { drafted: 0, errors };
  }
  log(`Drafting ${todo.length} repl${todo.length === 1 ? 'y' : 'ies'} ...`);
  let n = 0;
  for (const p of todo) {
    try {
      const { text } = await ai.draftReply(cfg, p, { log: err, ...aiOpts });
      // Locked write; never overwrite a draft the user typed in the dashboard meanwhile.
      const wrote = store.updatePosts(slug, (s) => {
        const cur = s.posts[p.id];
        if (!cur || cur.draft) return false;
        cur.draft = { text, generatedAt: new Date().toISOString(), edited: false };
        return true;
      });
      if (!wrote) {
        log(`  skipped ${p.id}: a draft was added meanwhile`);
        continue;
      }
      n++;
      if (onDraft) onDraft(p.id);
      log(`  [${p.intent.score}] ${String(p.title ?? '').slice(0, 70)}`);
    } catch (e) {
      errors.push(`draft ${p.id}: ${e.message}`);
      err(`  draft failed for ${p.id}: ${e.message}`);
    }
  }
  log(`Drafted ${n}/${todo.length}.`);
  return { drafted: n, errors };
}

async function draftingStep(ctx, st) {
  st.draftedIds ||= [];
  const { drafted, errors } = await draftPending(ctx.slug, ctx.cfg, {
    log: ctx.log,
    err: ctx.err,
    aiOpts: ctx.aiOpts,
    onDraft: (id) => {
      st.draftedIds.push(id);
      ctx.save();
    },
  });
  ctx.errors.push(...errors);
  return { drafted };
}

// Notifies each Lead scored in this Run at or above the high-intent threshold, once ever.
async function notificationsStep(ctx) {
  const ids = ctx.state.steps.scoring?.scoredIds || [];
  const added = store.notifyLeads(ctx.slug, ids, {
    threshold: loadWorkspaceSettings().highIntentThreshold,
    now: ctx.clock.now(),
  });
  if (added.length) ctx.log(`Notified ${added.length} high-intent Lead(s).`);
  return { notified: added.length };
}

async function digestStep(ctx) {
  const { slug, cfg } = ctx;
  const top = store
    .queryPosts(slug, { scored: true, minScore: 40, sinceDays: cfg.maxAgeDays, sort: 'score' })
    .filter((p) => p.status === 'new' || p.status === 'pending')
    .slice(0, 20);
  const date = localDate(new Date(ctx.clock.now()));
  const dir = join(store.dataDir(slug), 'digests');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${date}.md`);
  const c = ctx.counts;
  writeFileSync(
    file,
    renderDigest(cfg, top, {
      date,
      stats: { 'new posts': c.added ?? 0, scored: c.scored ?? 0, drafted: c.drafted ?? 0 },
    }),
  );
  ctx.log(`Digest: ${file}`);
  ctx.digest = file;
  return {};
}

export const STEPS = [
  { name: 'discovery', run: discoveryStep },
  { name: 'retrieval', run: retrievalStep },
  { name: 'scoring', run: scoringStep },
  { name: 'drafting', run: draftingStep },
  { name: 'notifications', run: notificationsStep },
  { name: 'digest', run: digestStep },
];

// ---------------------------------------------------------------------------
// Run entry point
// ---------------------------------------------------------------------------
// run({products, trigger, source, maxQueries, client, fetch, claude, clock, temp, tempLimit, log, err})
//   products: a slug, an array of slugs, or 'all'
//   trigger:  'manual' | 'daily' (recorded in Activity)
// -> [{slug, ok, runId, activity, digest, error?}]
// Throws RunInProgressError when another Run holds the lock. With a single slug, that
// Product's failure is rethrown (after its Activity entry is written); with several, failures
// are reported in the result and the other Products still run.
export async function run({
  products,
  trigger = 'manual',
  source = 'direct',
  maxQueries,
  client,
  fetch = globalThis.fetch,
  claude,
  clock = realClock,
  temp = cpuTempC,
  tempLimit = SOFT_LIMIT_C,
  log = console.log,
  err = console.error,
} = {}) {
  const single = typeof products === 'string' && products !== 'all';
  const slugs = products === 'all' ? store.listProjects() : single ? [products] : [...(products || [])];
  if (!slugs.length) throw new Error('no projects; run "init <slug> <url>" first');
  for (const slug of slugs) store.loadProject(slug); // fail fast on unknown Products
  const settings = loadWorkspaceSettings();
  const prune = (slug) => {
    const cutoff = clock.now() - settings.retentionDays * 86_400_000;
    try {
      store.pruneOlderThan(slug, cutoff);
    } catch (e) {
      err(`retention ${slug}: ${e.message}`);
    }
  };

  // A scheduled Run respects `paused`: log the skip and stop. Manual Runs ignore it.
  if (trigger === 'daily' && settings.paused) {
    const at = new Date(clock.now()).toISOString();
    log('Paused: skipping the scheduled Run.');
    return slugs.map((slug) => {
      const activity = store.appendActivity(slug, {
        product: slug,
        trigger,
        startedAt: at,
        endedAt: at,
        status: 'skipped',
        reason: 'paused',
        message: 'skipped: paused',
      });
      prune(slug);
      return { slug, ok: true, skipped: true, activity };
    });
  }

  const release = tryLock(runLockPath());
  if (!release) throw new RunInProgressError(lockOwner(runLockPath()));
  try {
    // Every Claude call: wait while hot (injected reader + clock), then the injected runner.
    const cool = () => waitForCool({ limit: tempLimit, log: err, read: temp, sleep: clock.sleep });
    const aiOpts = { cool, runner: (req) => (claude || ai.getRunner())(req) };
    const ask = (prompt, o) => ai.askJson(prompt, { ...o, ...aiOpts });
    const deps = { fetch, clock, aiOpts, ask, log, err, opts: { source, maxQueries, client } };
    const results = [];
    for (const slug of slugs) {
      const r = await runProduct(slug, trigger, deps);
      results.push(r);
      prune(slug);
      if (r.error && single) throw r.error;
      if (r.error) err(`daily ${slug} failed: ${r.error.message}`);
    }
    return results;
  } finally {
    release();
  }
}

async function runProduct(slug, trigger, deps) {
  const { clock, log } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const startedAt = iso();
  log(`== ${slug} ==`);
  const prev = loadRunState(slug);
  const state = prev || {
    version: STATE_VERSION,
    runId: `${startedAt.replace(/[-:.]/g, '')}-${slug}`,
    trigger,
    source: deps.opts.source,
    startedAt,
    updatedAt: startedAt,
    steps: {},
  };
  if (prev) log(`Resuming interrupted Run ${prev.runId} ...`);
  const ctx = {
    ...deps,
    slug,
    cfg: store.loadProject(slug),
    state,
    counts: {},
    errors: [],
    digest: null,
    save: () => {
      state.updatedAt = iso();
      saveRunState(slug, state);
    },
  };
  // A resumed Run keeps the source it started with, so finished queries are not mixed.
  ctx.opts = { ...deps.opts, source: state.source || deps.opts.source };
  let error = null;
  for (const step of STEPS) {
    const st = (state.steps[step.name] ||= { status: 'pending' });
    if (st.status === 'done') continue;
    st.status = 'running';
    ctx.save();
    try {
      Object.assign(ctx.counts, await step.run(ctx, st));
      st.status = 'done';
      st.at = iso();
      ctx.save();
    } catch (e) {
      st.status = 'failed';
      st.error = e.message;
      ctx.save();
      ctx.errors.push(`${step.name}: ${e.message}`);
      error = e;
      break;
    }
  }
  if (!error) clearRunState(slug);
  const activity = store.appendActivity(slug, {
    runId: state.runId,
    product: slug,
    trigger,
    source: ctx.opts.source,
    startedAt,
    endedAt: iso(),
    status: error ? 'failed' : 'ok',
    resumed: Boolean(prev),
    steps: Object.fromEntries(Object.entries(state.steps).map(([k, v]) => [k, v.status])),
    counts: { seen: 0, added: 0, updated: 0, scored: 0, drafted: 0, ...ctx.counts },
    errors: ctx.errors,
  });
  return { slug, ok: !error, runId: state.runId, activity, digest: ctx.digest, ...(error ? { error } : {}) };
}

// ---------------------------------------------------------------------------
// Digest
// ---------------------------------------------------------------------------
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

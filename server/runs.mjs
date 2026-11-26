// Run routes for the dashboard: start a Run ("Retrieve now"), report its progress, list Activity.
//   POST /api/runs            {product?: slug}  -> 202 {started, status}; 409/400 with a reason
//   GET  /api/runs/status                       -> {running, product, step, counts, ...}
//   GET  /api/runs?product=<slug>&limit=N       -> {runs: [...Activity entries, newest first]}
// The Run executes in-process through lib/run.mjs `run()` (injectable as `runFn` for tests),
// with trigger 'manual'. Refused while any Run holds the Run lock, when the CPU is at or
// above the soft temperature limit, or when the Workspace is paused.
import { existsSync } from 'node:fs';
import { listProjects, loadProject, listActivity } from '../lib/store.mjs';
import { loadWorkspaceSettings } from '../lib/settings.mjs';
import { cpuTempC, SOFT_LIMIT_C } from '../lib/temp.mjs';
import { lockOwner } from '../lib/lock.mjs';
import { runLockPath, loadRunState, RunInProgressError } from '../lib/run.mjs';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LOG_LINES = 20;

const defaultRunFn = async (opts) => (await import('../lib/run.mjs')).run(opts);

function refuse(status, message, reason) {
  return Object.assign(new Error(message), { status, reason });
}

function pidAlive(pid) {
  if (!pid) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Progress of one Product's Run from its run-state.json.
function productProgress(slug) {
  const st = loadRunState(slug);
  if (!st) return null;
  const steps = Object.fromEntries(Object.entries(st.steps).map(([k, v]) => [k, v.status]));
  const step = Object.keys(steps).find((k) => steps[k] === 'running') || null;
  return {
    product: slug,
    runId: st.runId,
    startedAt: st.startedAt,
    updatedAt: st.updatedAt,
    step,
    steps,
    counts: {
      scored: st.steps.scoring?.scoredIds?.length || 0,
      drafted: st.steps.drafting?.draftedIds?.length || 0,
    },
  };
}

export function createRunControl({
  runFn = defaultRunFn,
  readTemp = cpuTempC,
  tempLimit = SOFT_LIMIT_C,
  loadSettings = loadWorkspaceSettings,
} = {}) {
  let current = null; // the Run this server started: {products, startedAt, log, results, promise}
  let last = null; // the previous one, finished

  function externalHolder() {
    const pid = existsSync(runLockPath()) ? lockOwner(runLockPath()) : null;
    return pid && pid !== process.pid && pidAlive(pid) ? pid : null;
  }

  function status() {
    const pid = current ? process.pid : externalHolder();
    const running = Boolean(current || pid);
    const slugs = current ? current.slugs : listProjects();
    const progress = running
      ? slugs
          .map(productProgress)
          .filter(Boolean)
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      : [];
    const now = progress[0] || null;
    return {
      running,
      external: running && !current,
      pid: pid || null,
      products: current ? current.slugs : null,
      product: now?.product || null,
      step: now?.step || null,
      steps: now?.steps || null,
      startedAt: current?.startedAt || now?.startedAt || null,
      counts: now?.counts || null,
      log: current ? current.log.slice(-LOG_LINES) : [],
      last: current ? null : last,
    };
  }

  function start(body) {
    if (body != null && (typeof body !== 'object' || Array.isArray(body)))
      throw refuse(400, 'body must be a JSON object', 'invalid');
    const product = body?.product ?? null;
    if (product !== null && product !== 'all') {
      if (typeof product !== 'string' || !SLUG_RE.test(product)) throw refuse(400, 'invalid product', 'invalid');
      try {
        loadProject(product);
      } catch {
        throw refuse(404, `no such product: ${product}`, 'invalid');
      }
    }
    const slugs = product && product !== 'all' ? [product] : listProjects();
    if (!slugs.length) throw refuse(400, 'there are no products yet', 'invalid');
    if (current) throw refuse(409, 'a Run is already going; wait for it to finish', 'running');
    const pid = externalHolder();
    if (pid) throw refuse(409, `a Run is already going in another process (pid ${pid})`, 'running');
    if (loadSettings().paused) throw refuse(409, 'Runs are paused in Settings; resume them to start one', 'paused');
    const t = readTemp();
    if (t != null && t >= tempLimit)
      throw refuse(409, `the CPU is at ${t.toFixed(1)} °C (limit ${tempLimit} °C); try again once it cools`, 'hot');

    const run = { slugs, startedAt: new Date().toISOString(), log: [] };
    const push = (line) => {
      run.log.push(String(line));
      if (run.log.length > LOG_LINES * 5) run.log.splice(0, run.log.length - LOG_LINES);
    };
    current = run;
    run.promise = (async () => {
      let outcome;
      try {
        const results = await runFn({
          products: product && product !== 'all' ? product : 'all',
          trigger: 'manual',
          log: push,
          err: push,
        });
        const failed = (results || []).filter((r) => !r.ok).length;
        outcome = { status: failed ? 'failed' : 'ok', error: null };
      } catch (e) {
        const busy = e instanceof RunInProgressError || e?.name === 'RunInProgressError';
        outcome = { status: busy ? 'refused' : 'failed', error: e?.message || String(e) };
      }
      last = { products: slugs, startedAt: run.startedAt, endedAt: new Date().toISOString(), ...outcome };
      if (current === run) current = null;
    })();
    return status();
  }

  function activity(product, limit = 100) {
    const slugs = product ? [product] : listProjects();
    const runs = [];
    for (const slug of slugs) for (const a of listActivity(slug)) runs.push({ product: slug, ...a });
    runs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    return runs.slice(0, limit);
  }

  // Resolves when the Run started by this server (if any) has finished. For tests and shutdown.
  const idle = () => (current ? current.promise : Promise.resolve());

  return { start, status, activity, idle };
}

// Route handler. Returns true when it handled the request.
export async function handleRunRoutes(ctl, req, res, parts, url, { sendJson, readJsonBody }) {
  if (parts[1] !== 'runs') return false;
  const m = req.method;
  const fail = (status, message, reason) => sendJson(res, status, { error: message, ...(reason ? { reason } : {}) });
  try {
    if (parts.length === 3 && parts[2] === 'status') {
      if (m !== 'GET') return (fail(405, 'method not allowed'), true);
      sendJson(res, 200, ctl.status());
      return true;
    }
    if (parts.length !== 2) return (fail(404, 'not found'), true);
    if (m === 'GET') {
      const product = url.searchParams.get('product') || null;
      if (product && !SLUG_RE.test(product)) return (fail(400, 'invalid product'), true);
      const raw = url.searchParams.get('limit');
      const limit = raw ? Number(raw) : 100;
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return (fail(400, 'invalid limit'), true);
      sendJson(res, 200, { runs: ctl.activity(product, limit) });
      return true;
    }
    if (m === 'POST') {
      const body = await readJsonBody(req);
      sendJson(res, 202, ctl.start(body));
      return true;
    }
    return (fail(405, 'method not allowed'), true);
  } catch (e) {
    if (!e.reason && !e.status) throw e;
    fail(e.status || 400, e.message, e.reason);
    return true;
  }
}

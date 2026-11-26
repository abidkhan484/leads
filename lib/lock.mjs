// Cross-process exclusive lock files (zero deps). A lock is a file created with
// O_EXCL ('wx') containing the owner's pid. It is considered stale (and removed)
// when it is older than `staleMs` or its owner pid no longer exists.
import { openSync, writeSync, closeSync, unlinkSync, statSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(SLEEP_BUF, 0, 0, ms);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // unknown owner: rely on age only
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// One attempt. Returns true when acquired; removes a stale lock and returns false (caller retries).
function tryAcquire(path, staleMs, retried = false) {
  try {
    const fd = openSync(path, 'wx');
    try {
      writeSync(fd, String(process.pid));
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (e) {
    if (e.code === 'ENOENT' && !retried) {
      mkdirSync(dirname(path), { recursive: true });
      return tryAcquire(path, staleMs, true);
    }
    if (e.code !== 'EEXIST') throw e;
  }
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const pid = Number(readFileSync(path, 'utf8').trim());
    if (age > staleMs || !pidAlive(pid)) unlinkSync(path);
  } catch {
    /* lock vanished between calls: just retry */
  }
  return false;
}

function release(path) {
  try {
    if (Number(readFileSync(path, 'utf8').trim()) === process.pid) unlinkSync(path);
  } catch {
    /* already gone */
  }
}

// Synchronous lock for short critical sections (store read-modify-write).
export function withLockSync(path, fn, { staleMs = 10_000, retryMs = 20, timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquire(path, staleMs)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for lock ${path}`);
    sleepSync(retryMs);
  }
  try {
    return fn();
  } finally {
    release(path);
  }
}

// Async lock for long sections (one claude call at a time across processes).
export async function withLock(path, fn, { staleMs = 10_000, retryMs = 250, timeoutMs = 30 * 60_000, onWait } = {}) {
  const deadline = Date.now() + timeoutMs;
  let warned = false;
  while (!tryAcquire(path, staleMs)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for lock ${path}`);
    if (!warned && onWait) {
      warned = true;
      onWait();
    }
    await sleep(retryMs);
  }
  try {
    return await fn();
  } finally {
    release(path);
  }
}

// Non-blocking lock for long-lived exclusive work (one Run at a time across processes).
// Returns a release function, or null when another live process holds the lock.
export function tryLock(path, { staleMs = 12 * 3600_000 } = {}) {
  if (!tryAcquire(path, staleMs) && !tryAcquire(path, staleMs)) return null; // 2nd try after stale removal
  return () => release(path);
}

// Pid of the current holder of a lock file, or null.
export function lockOwner(path) {
  try {
    return Number(readFileSync(path, 'utf8').trim()) || null;
  } catch {
    return null;
  }
}

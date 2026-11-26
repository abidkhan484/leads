// Daily timer: paused skip, retention pruning, systemd unit rendering. No systemctl, no network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = mkdtempSync(join(tmpdir(), 'leads-schedule-test-'));
process.env.LEADS_ROOT = ROOT;
process.env.LEADS_RUN_LOCK = join(ROOT, 'data', '.run.lock');
process.env.LEADS_SYSTEMD_DIR = join(ROOT, 'systemd');
after(() => rmSync(ROOT, { recursive: true, force: true }));

const store = await import('../lib/store.mjs');
const { run } = await import('../lib/run.mjs');
const { saveWorkspaceSettings } = await import('../lib/settings.mjs');
const { renderTimer, renderService, schedule } = await import('../lib/schedule.mjs');

const quiet = { log: () => {}, err: () => {} };
const NOW = Date.UTC(2026, 10, 26, 3, 0, 0);
const clock = { now: () => NOW, sleep: async () => {} };
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();

function makeProduct(slug) {
  store.saveProject({ ...store.defaultProject(slug, 'https://example.com'), name: 'Demo', keywords: ['x'] });
}

test('a scheduled Run while paused logs "skipped: paused" and does nothing else', async () => {
  makeProduct('pa');
  saveWorkspaceSettings({ paused: true });
  const boom = () => {
    throw new Error('must not be called');
  };
  const res = await run({ products: 'all', trigger: 'daily', fetch: boom, claude: boom, clock, ...quiet });
  assert.equal(res[0].skipped, true);
  const a = store.listActivity('pa').at(-1);
  assert.equal(a.status, 'skipped');
  assert.equal(a.message, 'skipped: paused');
  assert.equal(store.loadPosts('pa').posts && Object.keys(store.loadPosts('pa').posts).length, 0);
  saveWorkspaceSettings({ paused: false });
});

test('the CLI daily without --trigger is manual and ignores paused', async () => {
  const { main } = await import('../bin/leads.mjs');
  saveWorkspaceSettings({ paused: true });
  const before = store.listActivity('pa').length;
  // Manual Run goes past the pause check; it fails in Discovery (no claude) but logs a real Run.
  await main(['daily', 'pa', '--source', 'reddit'], {
    ...quiet,
    fetch: async () => {
      throw new Error('offline');
    },
  }).catch(() => {});
  const added = store.listActivity('pa').slice(before);
  assert.equal(added.length, 1);
  assert.equal(added[0].trigger, 'manual');
  assert.notEqual(added[0].status, 'skipped');
  saveWorkspaceSettings({ paused: false });
});

test('retention drops Activity and notifications older than retentionDays at the end of a Run', async () => {
  makeProduct('rt');
  saveWorkspaceSettings({ retentionDays: 7, paused: true });
  const dir = store.dataDir('rt');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'activity.jsonl'),
    [
      { runId: 'old', endedAt: daysAgo(10) },
      { runId: 'new', endedAt: daysAgo(2) },
    ]
      .map((e) => JSON.stringify(e) + '\n')
      .join(''),
  );
  const notif = join(dir, 'notifications.jsonl');
  writeFileSync(
    notif,
    [
      { id: 'n1', at: daysAgo(30) },
      { id: 'n2', at: daysAgo(1) },
    ]
      .map((e) => JSON.stringify(e) + '\n')
      .join(''),
  );
  await run({ products: 'rt', trigger: 'daily', clock, ...quiet });
  const ids = store.listActivity('rt').map((e) => e.runId ?? e.status);
  assert.deepEqual(ids, ['new', 'skipped']);
  const kept = readFileSync(notif, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l).id);
  assert.deepEqual(kept, ['n2']);
  saveWorkspaceSettings({ retentionDays: 30, paused: false });
});

test('the timer renders from dailyTime and timezone; Persistent is on', () => {
  const t = renderTimer({ dailyTime: '07:30', timezone: 'Europe/Berlin' });
  assert.match(t, /^OnCalendar=\*-\*-\* 07:30:00 Europe\/Berlin$/m);
  assert.match(t, /^Persistent=true$/m);
  assert.match(renderTimer(), /^OnCalendar=\*-\*-\* 09:00:00 Asia\/Dhaka$/m);
  const s = renderService({ root: '/srv/leads', node: '/usr/bin/node' });
  assert.match(s, /^Type=oneshot$/m);
  assert.match(s, /^WorkingDirectory=\/srv\/leads$/m);
  assert.match(
    s,
    /^ExecStart=\/usr\/bin\/node --env-file-if-exists=\.env bin\/leads\.mjs daily --all --trigger daily$/m,
  );
});

test('schedule install writes units from settings and only prints systemctl without --apply', () => {
  saveWorkspaceSettings({ dailyTime: '06:15', timezone: 'Asia/Tokyo' });
  const out = [];
  const exec = () => {
    throw new Error('systemctl must not run');
  };
  const cmds = schedule('install', { log: (m) => out.push(m), exec });
  const timer = readFileSync(join(ROOT, 'systemd', 'reddit-leads.timer'), 'utf8');
  assert.match(timer, /^OnCalendar=\*-\*-\* 06:15:00 Asia\/Tokyo$/m);
  assert.ok(existsSync(join(ROOT, 'systemd', 'reddit-leads.service')));
  assert.deepEqual(cmds[1], ['enable', '--now', 'reddit-leads.timer']);
  assert.match(out.join('\n'), /systemctl --user enable --now reddit-leads\.timer/);
  assert.match(out.join('\n'), /loginctl enable-linger/);

  const ran = [];
  schedule('remove', { apply: true, log: () => {}, exec: (c) => ran.push(c.join(' ')) });
  assert.deepEqual(ran, ['disable --now reddit-leads.timer', 'daemon-reload']);
  assert.ok(!existsSync(join(ROOT, 'systemd', 'reddit-leads.timer')));
});

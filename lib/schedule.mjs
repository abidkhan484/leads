// Daily timer: renders the systemd user units (service + timer) from the workspace
// settings (dailyTime, timezone) and installs/removes them under ~/.config/systemd/user.
// systemctl commands are only printed unless `apply` is set.
import { writeFileSync, mkdirSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { ROOT } from './store.mjs';
import { loadWorkspaceSettings } from './settings.mjs';

export const SERVICE = 'reddit-leads.service';
export const TIMER = 'reddit-leads.timer';

export const unitDir = () => process.env.LEADS_SYSTEMD_DIR || join(homedir(), '.config', 'systemd', 'user');

export function renderService({ root = ROOT, node = process.execPath } = {}) {
  return `[Unit]
Description=reddit-leads daily Run (all Products)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${root}
ExecStart=${node} --env-file-if-exists=.env bin/leads.mjs daily --all --trigger daily
Nice=10
`;
}

export function renderTimer({ dailyTime = '09:00', timezone = 'Asia/Dhaka' } = {}) {
  return `[Unit]
Description=reddit-leads daily Run at ${dailyTime} ${timezone}

[Timer]
OnCalendar=*-*-* ${dailyTime}:00 ${timezone}
Persistent=true
Unit=${SERVICE}

[Install]
WantedBy=timers.target
`;
}

const systemctl = (args, log) => {
  log(`$ systemctl --user ${args.join(' ')}`);
  return execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8' });
};

// action: 'install' | 'status' | 'remove'. Returns the systemctl argument lists.
// `exec` is injectable so tests never touch systemctl.
export function schedule(action, { apply = false, log = console.log, exec = systemctl } = {}) {
  const dir = unitDir();
  const paths = { service: join(dir, SERVICE), timer: join(dir, TIMER) };
  let cmds;
  if (action === 'install') {
    const s = loadWorkspaceSettings();
    mkdirSync(dir, { recursive: true });
    writeFileSync(paths.service, renderService());
    writeFileSync(paths.timer, renderTimer(s));
    log(`Wrote ${paths.service}\nWrote ${paths.timer} (daily at ${s.dailyTime} ${s.timezone})`);
    cmds = [['daemon-reload'], ['enable', '--now', TIMER]];
  } else if (action === 'remove') {
    cmds = [['disable', '--now', TIMER], ['daemon-reload']];
  } else if (action === 'status') {
    for (const p of Object.values(paths)) log(`${p}: ${existsSync(p) ? 'present' : 'missing'}`);
    if (existsSync(paths.timer)) log(readFileSync(paths.timer, 'utf8').match(/^OnCalendar=.*$/m)?.[0] || '');
    cmds = [
      ['list-timers', TIMER],
      ['status', TIMER, '--no-pager'],
    ];
  } else throw new Error(`schedule: expected install|status|remove, got ${action || 'nothing'}`);

  if (apply) {
    for (const c of cmds) {
      try {
        const out = exec(c, log);
        if (out) log(String(out).trimEnd());
      } catch (e) {
        if (action !== 'status') throw e; // `status` exits non-zero when inactive
        log(e.stdout?.toString().trimEnd() || e.message);
      }
    }
    if (action === 'remove') {
      for (const p of Object.values(paths)) if (existsSync(p)) unlinkSync(p);
      log('Removed the unit files.');
    }
  } else {
    log('Run these (or pass --apply):');
    for (const c of cmds) log(`  systemctl --user ${c.join(' ')}`);
    if (action === 'remove') log(`then delete ${paths.service} and ${paths.timer} (--apply does this)`);
  }
  if (action === 'install') log('On a Raspberry Pi / headless box also run once: loginctl enable-linger "$USER"');
  return cmds;
}

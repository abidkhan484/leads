# Daily timer (systemd user units)

The daily Run (all Products) runs from a systemd **user** timer at `dailyTime` in
`timezone` (workspace settings; default 09:00 Asia/Dhaka). `Persistent=true` means a Run
missed while the machine was off starts at the next boot.

## Install

```bash
node bin/leads.mjs schedule install            # writes the units, prints systemctl commands
node bin/leads.mjs schedule install --apply    # ...and runs them
node bin/leads.mjs schedule status [--apply]   # files present? OnCalendar; timer state with --apply
node bin/leads.mjs schedule remove [--apply]   # disable timer, delete units
```

`install` renders `reddit-leads.service` and `reddit-leads.timer` into
`~/.config/systemd/user/` (examples in `deploy/systemd/`). Without `--apply` it prints:

```bash
systemctl --user daemon-reload
systemctl --user enable --now reddit-leads.timer
```

After changing `dailyTime` or `timezone`, run `schedule install` again.

The service runs, from the repo directory:

```bash
node --env-file-if-exists=.env bin/leads.mjs daily --all --trigger daily
```

`--trigger daily` marks it as the scheduled Run: while `paused` is set it only appends a
`skipped: paused` Activity entry and exits 0. A hand-run `daily` (trigger `manual`) ignores
`paused`.

## Raspberry Pi / headless

User timers only run while the user has a session. Keep them running after logout and at
boot with:

```bash
loginctl enable-linger "$USER"
```

The service runs at `Nice=10`; the Run itself waits while the CPU is hot (see CLAUDE.md).

## Check by hand

```bash
systemctl --user list-timers reddit-leads.timer
systemctl --user start reddit-leads.service      # one Run now
journalctl --user -u reddit-leads.service -n 50
```

## Retention

At the end of every Run, Activity entries and notifications (`data/<slug>/notifications.jsonl`,
if present) older than `retentionDays` are deleted, under the store lock.

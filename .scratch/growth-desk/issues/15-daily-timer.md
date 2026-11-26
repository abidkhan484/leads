# 15: Daily timer

**What to build:** systemd user service + timer (Persistent=true) running the all-Products Run at the configured time (default 09:00 Asia/Dhaka), with install steps in docs. paused makes the scheduled Run log a skip and exit. Retention drops Activity and notifications older than retentionDays.

**Blocked by:** 01, 14

**Status:** ready-for-agent

- [ ] paused skip tested
- [ ] Retention pruning tested
- [ ] Unit files and docs present (timer checked by hand)

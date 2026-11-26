# 01: Run pipeline seam

**What to build:** One Run entry point (one Product or all) doing the existing Discovery → scoring → drafting with injected fetch, Claude runner, clock and temperature reader (real ones by default). Adds a cross-process Run lock, a per-Product Run state file so an interrupted Run resumes without repeating work, waiting while CPU ≥ 75 °C between Claude calls, and an append-only Activity entry per Run (start/end, trigger, counts, errors). CLI `daily <slug>` and `daily --all` call it. Behaviour is otherwise unchanged; no caps beyond existing ones are added.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] Run tested through the new seam with fake fetch/claude/clock/temp (node --test, no network)
- [ ] Second concurrent Run is refused with a clear message
- [ ] Interrupted Run resumes; completed steps are not redone
- [ ] Waits while temp ≥ 75 °C (fake temp reader)
- [ ] Activity entry written per Run under the store lock
- [ ] lib/store.mjs signatures unchanged; existing tests pass

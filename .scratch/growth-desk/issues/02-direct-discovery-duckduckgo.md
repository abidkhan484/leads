# 02: Direct Discovery with DuckDuckGo

**What to build:** A common search source adapter shape (query + Community scope → candidates {url,title,snippet,postedDate?}; reports not-configured or blocked). DuckDuckGo HTML adapter as the default source, using each Product's saved intentQueries (falling back to queries built from enabled keywords). Results from all sources merged by thread id with `sources[]` recorded; URLs validated with the existing Reddit normalizer. Claude WebSearch kept as an adapter used only with `--source claude`. No caps on results. Write the ADR (direct multi-source Discovery, session-cookie Retrieval, Claude only for planning/scoring/drafting) and update CLAUDE.md and SPEC.md for Discovery.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Fake DuckDuckGo HTML yields stored Leads with source recorded
- [ ] Off-site / non-thread URLs rejected
- [ ] Blocked source recorded in Activity, Run continues
- [ ] Duplicate thread from two sources stored once with both sources
- [ ] Default Run makes no Claude call for Discovery
- [ ] ADR and docs updated

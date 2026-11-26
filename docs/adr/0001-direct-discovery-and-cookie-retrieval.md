# 0001: Direct multi-source Discovery, session-cookie Retrieval, Claude only for planning, scoring and drafting

Status: accepted (2026-11-26)

## Context

Discovery (finding candidate Reddit thread URLs) went through `claude -p` with the WebSearch tool. Every Lead was a short search snippet with an unreliable date, each Run spent Claude usage on searching, and a cap of 16 queries per fetch left most keywords and Communities unsearched. Reddit blocks unauthenticated JSON and RSS from this machine, refuses headless browsers, and no longer issues new API keys. The tool runs on a Raspberry Pi, so heavy processes are costly.

## Decision

- **Discovery is direct search with plain `fetch`.** Each search source is an adapter with one shape (queries with a Community scope in, `{url, title, snippet, postedDate?}` candidates out; it reports "not configured" or "blocked"). Every Run queries every configured direct source for every query of every Product, with no caps, and merges the results by thread id, recording every source that found a thread. DuckDuckGo's HTML endpoint is the default source because it needs no key. Keyed sources (Brave Search, Google Programmable Search) join when their keys are set.
- **Sources are used honestly.** A generic, truthful User-Agent, polite pacing (at least 2 s between DuckDuckGo queries) and no evasion. A 403/429, anomaly or challenge page marks the source blocked for the rest of the Run; Activity records it and the other sources continue.
- **All URL validation stays in code** (`normalizeRedditUrl`): only `/r/<sub>/comments/<id>` threads on reddit.com are accepted. Search results are untrusted data.
- **Retrieval (full thread text and comments) uses the user's own Reddit session cookie** with plain `fetch`, read from the environment and never logged. It stops on 401/403, a challenge page or a login redirect, and Activity records the reason.
- **Claude is used only for planning (keywords and `intentQueries` at Product setup or on request), scoring and drafting.** Daily Runs make no Claude call for Discovery. Claude WebSearch stays as an opt-in adapter (`--source claude`).

## Alternatives considered

- **Claude WebSearch (status quo).** Works without keys, but uses Claude for every search, returns only snippets, makes up or loses dates, is slow (one `claude -p` per four queries) and needed a cap to stay affordable. Kept as an opt-in source only.
- **Headless Playwright against Reddit or search engines.** Reddit blocks headless browsers from this network, and a browser is heavy on the Pi's CPU, memory and temperature budget. Rejected.
- **The Reddit API (OAuth).** Reddit no longer issues new API keys. The existing OAuth client stays for anyone who already has credentials (`--source reddit`), but it cannot be the default.
- **Scraping Google's results page.** Against Google's terms of service and quickly challenged. Rejected; Google is only used through its official Programmable Search API when a key is set.

## Consequences

- Discovery works out of the box with no key and no Claude usage; coverage grows by adding adapters (`lib/sources/*.mjs`, registered in `lib/discover.mjs`).
- DuckDuckGo may block us at any time. That is reported, not worked around; the Run continues with other sources and the remote-fetch path (`docs/REMOTE-FETCH.md`) remains.
- With no caps, a Run makes many requests (queries × sources) and takes longer, because of pacing. Per-query progress is saved in the Run state, so an interrupted Discovery resumes without repeating finished queries.
- Leads still start as snippets; full text depends on Retrieval and a valid session cookie.

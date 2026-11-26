# 04: Retrieval with Reddit session cookie

**What to build:** After Discovery, each Lead not yet fully retrieved has its thread .json read from www.reddit.com with REDDIT_SESSION, a generic honest user agent, ≥ 3 s between requests and x-ratelimit honoured. Fills body, author, created, score, comment count, removed/stickied, and up to 20 top comments (2 levels) into `comments[]`, setting `retrieval {status: full|snippet|blocked|pending, at, error?}`. 401/403/challenge/login redirect stops Retrieval for the Run, keeps snippets, records the reason in Activity, and those Leads are retried next Run. Never overwrites Status, notes, draft or pasted body. Strictly read-only; no password login. No cookie → Leads stay snippet-only.

**Blocked by:** 01

**Status:** done

- [x] Canned thread JSON fills post, comments, metadata
- [x] ≥ 3 s pacing verified with fake clock
- [x] 403 / challenge stops Retrieval, snippets kept, retried next Run
- [x] User fields never overwritten
- [x] Cookie never logged

# 06: Four-part Fit score

**What to build:** Scoring returns relevance /40, buying intent /30, freshness /20, evidence /10 (stored as `fit`), with intent.score = their sum, plus the existing category and reason and a new one-line `summary`. Freshness computed in code from the verified date where possible. Uses full post and comments when Retrieval got them (Reddit text delimited as untrusted). Detects `competitor` (first matched competitor) and `mentions[]` (Products or competitors named) in code. Drafts only at or above minScoreForDraft.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Mocked Claude output stored as fit + summary; score = sum
- [ ] Out-of-range or malformed parts are clamped/rejected
- [ ] Competitor and mentions detected on whole words
- [ ] Existing scored Leads still load and display

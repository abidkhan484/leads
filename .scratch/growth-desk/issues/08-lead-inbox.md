# 08: Lead inbox

**What to build:** Cross-Product Lead listing API and page: tabs All / Today / Best / Archived, search (title, text, subreddit, author), chips (Community, keyword, Status, comments, score), Drafted filter, List/Cards switch. Rows show subreddit, title, Fit score, Product, age (or 'date unknown'), snippet-only notice, competitor badge, matched keywords. 'Show details' opens in place: Fit breakdown and reason, post text and comments, paste-thread box, draft editor with regenerate, notes, a 'reviewed thread and rules' tick (stored as reviewedAt) required before Copy reply, Open thread, Status buttons. Keys j/k/r/x and the manual add form kept.

**Blocked by:** 06, 07

**Status:** ready-for-agent

- [ ] Listing API tested for each tab, search, chip and Drafted filter
- [ ] Review tick stored; Copy disabled until ticked (manual check)
- [ ] Replied/rejected Leads never reappear as new

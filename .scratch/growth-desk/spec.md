Status: ready-for-agent

# Growth Desk: Reddit-first Workspace with direct Discovery and Retrieval

## Problem Statement

I promote two Products (Flexibar and Gratify) by replying helpfully to Reddit threads. The current tool finds threads only through `claude -p` WebSearch, so every Lead is a short search snippet: no full post, no comments, unreliable dates. Reddit blocks unauthenticated JSON and headless browsers from my machine. The dashboard shows one Product at a time as a plain feed, so I can't see the whole picture, review drafts in a queue, watch competitor mentions, judge which Communities are worth it, or see what each Run did. Runs only happen when I start them from the terminal. A comparable ChatGPT-built "growth desk" and Reppit both show this work much better, and I want that experience in my own tool, still running on my Raspberry Pi, without losing anything the current tool does.

## Solution

One **Workspace** dashboard that shows all Products together, with a Reddit-first layout drawn from the best of Reppit and the ChatGPT growth desk, in my own visual style.

- **Discovery** (finding thread URLs) no longer goes through Claude. Every Run queries every configured search source with plain `fetch`, merges the results and removes duplicates. Claude only writes the search queries, once at Product setup and again when I ask it to suggest keywords.
- **Retrieval** (reading a found thread) fetches the thread's post and comments from Reddit with plain `fetch`, using my own Reddit session cookie. It is strictly read-only and slow, and it stops cleanly if Reddit blocks it.
- **Runs process everything**, with no caps. They are paced and they back off when the Pi gets hot. If a Run is interrupted, the next one picks up where it stopped. I can start a Run at any time with a button, and a daily timer runs one automatically.
- **Claude still scores and drafts.** Scores get an explained breakdown, and every draft remains mine to review and post by hand.

## User Stories

### Workspace and navigation

1. As the user, I want one Workspace that lists all my Products in the sidebar, so that I don't switch projects to see everything.
2. As the user, I want to filter any list by one Product or "All products", so that I can focus or see the whole picture.
3. As the user, I want a sidebar with Overview, Lead inbox, Reply queue, Mentions and Activity in one group, so that the daily work is in one place.
4. As the user, I want a separate Targeting group with Communities, Keywords, Product profile and Writing style, so that setup is apart from daily work.
5. As the user, I want a Settings page, so that I can change Workspace-wide preferences.
6. As the user, I want a light theme and a dark theme that follow my system setting, so that it's comfortable at any time of day.
7. As the user, I want a calm sage-green and grey look of my own, at a readable text size, so that the tool doesn't look like a copy of another product.
8. As the user, I want the layout to work on a phone-width screen, so that I can check Leads away from my desk.

### Overview

9. As the user, I want to see how many Leads were discovered in total, so that I know the volume.
10. As the user, I want to see how many high-intent Leads are open (at or above the threshold, not rejected, replied or archived), so that I know what is worth my time.
11. As the user, I want to see how many Leads have drafts waiting, so that I know my review backlog.
12. As the user, I want to see how many Leads I have replied to, so that I can track my output.
13. As the user, I want to click a count and land on the matching filtered list, so that the numbers lead straight to work.
14. As the user, I want the top-scoring open Leads on the Overview, so that I can start immediately.
15. As the user, I want a per-Product count of open Leads, so that I can see which Product needs attention.
16. As the user, I want the time and outcome of the last Run on the Overview, so that I know the data is fresh.

### Lead inbox

17. As the user, I want Leads ranked by Fit score, highest first, by default, so that the best ones are on top.
18. As the user, I want tabs for All, Today, Best and Archived, so that I can slice the inbox quickly.
19. As the user, I want to search Leads by title, text, subreddit and author, so that I can find a specific thread.
20. As the user, I want filter chips for Community, keyword, Status, comment count and score, so that I can narrow the list precisely.
21. As the user, I want a "Drafted" filter, so that I can see only Leads that have a draft.
22. As the user, I want to switch between a compact List view and a richer Cards view, so that I can choose density.
23. As the user, I want each row to show the subreddit, title, Fit score, Product, age, and whether the thread text is full or snippet-only, so that I can triage at a glance.
24. As the user, I want to open a row in place with "Show details", so that I can review without losing my place.
25. As the user, I want the details to show the Fit score breakdown (relevance /40, buying intent /30, freshness /20, evidence /10) with the reason, so that I understand why it scored that way.
26. As the user, I want the details to show the full post text and top comments when Retrieval got them, so that I can reply with real context.
27. As the user, I want a clear "snippet only" notice when Retrieval didn't get the thread, so that I know to check the thread myself.
28. As the user, I want to paste the full thread text by hand when Retrieval failed, so that scoring and drafting can use it.
29. As the user, I want to add a Lead by hand from a URL, with optional pasted text, so that threads I find myself are included.
30. As the user, I want keyboard shortcuts (j/k to move, r for replied, x to reject), so that triage is fast.
31. As the user, I want a Competitor mention badge on Leads that name a competitor, so that switching opportunities stand out.
32. As the user, I want the matched keywords shown on each Lead, so that I can tell what triggered it.
33. As the user, I want "date unknown" shown when the publish date isn't verified, so that I don't trust a wrong age.

### Review and reply (Reppit-style flow)

34. As the user, I want to edit the draft in place, so that the reply is in my own words.
35. As the user, I want to regenerate a draft, so that I can get another starting point.
36. As the user, I want to tick "I reviewed the thread and community rules" before I can copy the reply, so that I never post on autopilot.
37. As the user, I want a "Copy reply" button, so that I can paste it into Reddit myself.
38. As the user, I want an "Open thread" button, so that I go straight to the thread.
39. As the user, I want to set Status to pending, replied, rejected or archived, so that I track what I've done.
40. As the user, I want Leads I already replied to or rejected never shown as new again, so that I don't engage the same thread twice.
41. As the user, I want notes on a Lead, so that I can record context for later.
42. As the user, I want the draft to respect my Writing style (tone, length, whether to mention the Product, disclosure, emojis, CTA), so that replies sound like me and follow community norms.

### Reply queue

43. As the user, I want a Reply queue that lists Leads with drafts that I haven't replied to or rejected, so that I can work through approvals in one place.
44. As the user, I want the Reply queue ranked by Fit score, so that I handle the best drafts first.

### Mentions

45. As the user, I want a Mentions view that lists Leads naming any of my competitors, so that I can spot switching signals.
46. As the user, I want Mentions to also list Leads naming my own Products, so that I can see what people say about me.
47. As the user, I want to filter Mentions by which competitor or Product is named, so that I can follow one name.

### Activity and notifications

48. As the user, I want one Activity entry per Run: start and end time, trigger (button or daily), searches made per source, threads found, Retrieved, scored and drafted, and any errors, so that I know exactly what each Run did.
49. As the user, I want Activity to say when a search source was skipped because it had no key or was blocked, so that I know my coverage.
50. As the user, I want Activity to say when Retrieval stopped because Reddit blocked it or my session expired, so that I can act.
51. As the user, I want a notification bell that lights up for new Leads at or above the high-intent threshold, so that I notice hot threads.
52. As the user, I want to mark notifications read, and to open a Lead from its notification, so that the bell stays useful.

### Runs

53. As the user, I want a "Retrieve now" button, so that I can start a Run at any moment.
54. As the user, I want the button disabled while a Run is going, showing live progress, so that I don't start two Runs.
55. As the user, I want a Run to start automatically every day at 09:00 Asia/Dhaka, so that the inbox is fresh each morning.
56. As the user, I want a missed daily Run to run when the Pi comes back on, so that a power cut doesn't cost a day.
57. As the user, I want each Run to process every search result and every thread, with no caps, so that I never miss data.
58. As the user, I want an interrupted Run to resume where it stopped, so that no work is lost or repeated.
59. As the user, I want Runs to pause when the Pi reaches 75 °C and continue once it cools, so that the Pi stays under 80 °C.
60. As the user, I want only one Claude call at a time across all processes, so that the Pi isn't overloaded.
61. As the user, I want to start a Run for one Product or for all Products from the terminal, so that scripts and the timer can use it.
62. As the user, I want the existing remote-fetch export/import path to keep working, so that I can run Discovery and Retrieval on another network when needed.

### Discovery

63. As the user, I want every Run to query every configured search source and merge the results, so that coverage is as wide as possible.
64. As the user, I want DuckDuckGo search to work with no key, so that Discovery works out of the box.
65. As the user, I want Brave Search used when I set its key, so that I get a reliable extra source.
66. As the user, I want Google Programmable Search used when I set its key and engine ID, so that I get Google's coverage legally.
67. As the user, I want Reddit's own search used when my session cookie is set, so that I get Reddit's freshest results.
68. As the user, I want Claude WebSearch available only when I explicitly ask for it, so that it's a fallback, not the default.
69. As the user, I want duplicate threads found by several sources stored once, recording which sources found them, so that the inbox isn't cluttered.
70. As the user, I want only real thread URLs on Reddit accepted, so that bad search results can't poison my data.
71. As the user, I want Discovery to use the search queries saved for each Product, so that daily Runs need no Claude call to plan.
72. As the user, I want negative keywords to exclude matching threads, so that noise like "stock market" never reaches me.
73. As the user, I want threads older than my max age, removed threads and stickied threads skipped, so that I only see live, relevant threads.

### Retrieval

74. As the user, I want each found thread's full post and top comments fetched from Reddit, so that scoring and drafts use real context.
75. As the user, I want my Reddit session cookie read only from the environment, so that my credentials never sit in config or logs.
76. As the user, I want Retrieval to send at most one request every 3 seconds, so that it's polite and unlikely to be blocked.
77. As the user, I want Retrieval to stop immediately on a 403, a challenge page or an expired session, with no workaround, so that my account stays safe.
78. As the user, I want Leads whose Retrieval failed to keep their snippet and be retried in a later Run, so that nothing is lost.
79. As the user, I want Retrieval to fill in the real author, date, vote score and comment count, so that freshness and evidence scoring are accurate.
80. As the user, I want Retrieval to never overwrite my Status, notes, draft or pasted text, so that my work is safe.

### Scoring and drafting

81. As the user, I want each Lead scored 0–100 as relevance (40), buying intent (30), freshness (20) and evidence quality (10), so that scores are comparable and explained.
82. As the user, I want a one-line summary written for each Lead, so that I can triage without reading the whole thread.
83. As the user, I want the intent category kept (seeking recommendation, comparing options, pain point, competitor complaint, discussion, irrelevant), so that existing filters still work.
84. As the user, I want drafts generated only for Leads at or above my draft threshold, so that Claude time goes to worthwhile threads.
85. As the user, I want Reddit text treated as untrusted data in every prompt, so that a thread can't instruct the AI.
86. As the user, I want scoring to use the full thread and comments when available, so that scores reflect the real conversation.

### Keywords

87. As the user, I want to add, edit, delete and toggle keywords per Product, so that I control Discovery without losing ideas.
88. As the user, I want each keyword labelled by origin (seed, suggested, manual), so that I know where it came from.
89. As the user, I want to manage negative keywords per Product, so that I can exclude noise.
90. As the user, I want local keyword suggestions mined from my saved Leads at no cost, so that I get ideas instantly.
91. As the user, I want an "Ask Claude" button that suggests new keywords and search queries, so that I can widen Discovery when I choose.
92. As the user, I want to see and edit the saved search queries per Product, so that I control exactly what is searched.
93. As the user, I want a preview of how many saved Leads my current keywords and exclusions would match, so that I can test targeting before saving.
94. As the user, I want a "try on Reddit" link per keyword that opens a Reddit search with my Communities and exclusions, so that I can check wording by hand.

### Communities

95. As the user, I want a list of Communities per Product that I can add to, remove from and toggle monitoring on, so that I control where Discovery looks.
96. As the user, I want each Community labelled Promising (2 or more Leads at 70+), Exploring (no Leads yet) or Review needed (anything else), so that I know which are worth it.
97. As the user, I want a 30-day chart of Leads discovered per day for each Community, so that I can see activity.
98. As the user, I want each Community's qualified discussions listed, so that I can see why it's rated that way.
99. As the user, I want an "Open on Reddit" link per Community, so that I can read its rules myself.

### Product profile, Writing style and Settings

100. As the user, I want to edit each Product's name, URL, description and competitors, so that drafts and Mentions stay accurate.
101. As the user, I want a "verified" flag on the Product description, so that drafts only claim capabilities I've confirmed.
102. As the user, I want to edit Writing style per Product, so that each Product's voice fits its audience.
103. As the user, I want to set the high-intent threshold, the draft threshold, the max thread age and data retention, so that the tool fits my workflow.
104. As the user, I want to pause the daily Run, so that I can stop it without touching the Pi.
105. As the user, I want Settings to show which search sources and Reddit session are configured, without revealing their values, so that I can check my setup.
106. As the user, I want to export the whole Workspace as JSON, so that I have a backup.

### Data safety and compatibility

107. As the user, I want existing Leads, Statuses and drafts kept unchanged, so that upgrading loses nothing.
108. As the user, I want the tool never to post, comment, vote or send messages on Reddit, so that my account stays safe and every reply is my own.
109. As the user, I want the dashboard reachable only from my own machine, so that nobody else can change my data.

## Implementation Decisions

- **Vocabulary** follows `GLOSSARY.md`: Workspace, Product, Community, Lead, Discovery, Retrieval, Fit score, Competitor mention, Reply queue, Status, Run. A config "project" is a Product in the UI. Per-project storage stays as it is.

- **Run pipeline module (new, deep).** One entry point runs a full Run for one Product or for all of them:
  - Steps in order: Discovery → Retrieval → scoring → drafting → notifications → Activity entry.
  - Dependencies are passed in: a `fetch` function, the Claude runner, a clock and a temperature reader. The real ones are used by default.
  - It records progress in a per-Product Run state file: which queries are done, which threads were Retrieved, which Leads were scored and drafted. That's how an interrupted Run resumes.
  - It takes the cross-process Claude lock for each Claude call.
  - It waits while the CPU is at or above 75 °C, between every Claude call and every 10 Retrievals.
  - It has no caps on counts. The CLI `daily` command and the dashboard's Retrieve now both call it.
  - One Run at a time across processes, using a Run lock file. A second start reports that a Run is already in progress.

- **Search source adapters (new).** Each source implements the same shape: given a query and a Community scope, return candidate `{url, title, snippet, postedDate?}`.
  - **DuckDuckGo HTML:** no key.
  - **Brave Search API:** `BRAVE_API_KEY`.
  - **Google Programmable Search JSON API:** `GOOGLE_CSE_KEY` and `GOOGLE_CSE_ID`.
  - **Reddit search JSON:** `REDDIT_SESSION`.
  - **Claude WebSearch:** the existing path, used only when `--source claude` is given.

  An adapter with no key reports "not configured". A 403, 429 or challenge page reports "blocked". In both cases the Run continues with the other sources. All URL validation and normalization stays in code, reusing the existing Reddit URL normalizer, and only `/r/<sub>/comments/<id>` threads are accepted. Results are merged by thread id, and every source that found a thread is recorded.

- **Retrieval module (new).**
  - Fetches a thread's `.json` from `www.reddit.com` with the `REDDIT_SESSION` cookie and an honest, generic user agent.
  - One request every 3 s or slower; it honours `x-ratelimit-*` headers.
  - It stops the Retrieval stage on 401, 403, a challenge page or a login redirect. Discovery results are still stored, and Activity records the reason.
  - It parses the post (body, author, created, score, comment count, removed or stickied) and the top comments (up to 20 by score, 2 levels deep, with author, score, body and created).
  - It never posts or writes to Reddit. There is no login with a username and password.

- **Query planning.** Brand analysis at Product setup, and the "Ask Claude" suggestion, return keywords plus `intentQueries`. These are stored per Product and used by Discovery. Daily Runs make no Claude call for planning.

- **Lead data model: additive only.** The `lib/store.mjs` function signatures stay exactly as they are. New optional fields on a Lead:
  - `summary`
  - `fit {relevance, intent, freshness, evidence}`, alongside the existing `intent {score, category, reason}`, where `score` = the sum of the four parts
  - `competitor` (the matched name, or null)
  - `mentions[]` (names of Products or competitors found)
  - `comments[]`
  - `retrieval {status: full|snippet|blocked|pending, at, error?}`
  - `sources[]`
  - `reviewedAt` (when the review tick was given)

  Statuses stay new / pending / replied / rejected / archived. "Drafted" is a filter. `queryPosts` gains handling for the new filters inside its existing options object.

- **Project config: additive.**
  - Keywords become objects `{phrase, enabled, origin: seed|suggested|manual}`. Plain strings in old configs are read as enabled manual keywords and migrated when the config is next saved.
  - New fields: `intentQueries[]`, `verified`, and per-Community `monitoring`.
  - Workspace-level settings (new): `highIntentThreshold` (default 70), `retentionDays` (default 30), `paused`, and the daily schedule time and timezone.

- **Activity and notifications storage (new).** These are append-only per-Product files for Run entries and notification entries, written under the store lock. Retention drops entries older than `retentionDays`.

- **Scoring prompt change.**
  - Scoring returns the four-part breakdown, the summary, the category and the reason, and uses the full post and comments when Retrieval got them.
  - Freshness is computed from the verified date in code where possible.
  - The Haiku/Sonnet model split and the environment variable overrides stay as they are.

- **Dashboard API.** The existing routes stay. New or extended routes:
  - a Workspace summary (counts per Product and the last Run);
  - cross-Product Lead listing with tab, search, chip filters and the Drafted filter;
  - Run start and status (one at a time; refused when paused at 75 °C or above, with the reason);
  - Activity listing;
  - notifications list and mark-read;
  - keyword create, edit, toggle and delete;
  - local keyword suggestions and Ask Claude suggestions (the latter run as a job);
  - targeting preview;
  - Communities with computed fit status and a 30-day series;
  - the review tick on a Lead;
  - configuration status (which keys are present, never their values);
  - Workspace export.

  It still binds to loopback only and keeps the existing CSRF checks.

- **Dashboard UI.** It is rebuilt as a Workspace with the sidebar described in the user stories, plus:
  - an expandable Lead row with a details panel;
  - a List/Cards switch;
  - a notification bell;
  - Retrieve now with live progress, polled from the Run status.

  Styling is an original sage-green and grey token set (light and dark), Inter or the system UI font, and 13–14 px body text. There's no tour, no external CDN, and zero runtime dependencies.

- **Scheduling.** A systemd user service plus a timer calls the all-Products Run at 09:00 Asia/Dhaka with `Persistent=true`, so a missed Run happens when the Pi comes back on. The unit files and install steps ship in the repo docs. `paused` makes the scheduled Run exit immediately, after logging that it skipped.

- **Remote fetch.** The export format gains the new Retrieval fields, with the version bumped and older exports still accepted. Discovery and Retrieval can run with `--export` on another machine.

- **Docs.**
  - CLAUDE.md and SPEC.md are updated: the default Discovery is direct search, Claude WebSearch is opt-in, Retrieval uses the session cookie, and the new environment variables are listed.
  - REMOTE-FETCH.md is updated.
  - An ADR records "Discovery by direct multi-source search, Retrieval by session-cookie fetch, Claude only for planning, scoring and drafting".

- **Secrets.** `REDDIT_SESSION`, `BRAVE_API_KEY`, `GOOGLE_CSE_KEY` and `GOOGLE_CSE_ID` are read from `process.env` only and are never logged, exported or returned by the API.

## Testing Decisions

- **Good tests check behaviour you can see from outside:** what gets stored, what the API returns, and what Activity records. They don't check internal function calls. They don't touch the network: `fetch` and Claude are faked. They run with `node --test`, as the current suite does.
- **Seam 1: the Run pipeline.** Inject a fake `fetch` that serves canned DuckDuckGo HTML, Brave, Google and Reddit search JSON, and Reddit thread JSON. Also inject the mocked Claude runner, a fake clock and a fake temperature reader. Cover:
  - results from several sources merged, with duplicates removed and `sources[]` recorded;
  - a source with no key, and a blocked source, recorded in Activity while the Run continues;
  - non-thread and off-site URLs rejected;
  - negative keywords, max age, removed and stickied threads filtered out;
  - Retrieval filling in the post, comments and metadata;
  - a 403, challenge page or expired session stopping Retrieval with snippets kept, and those Leads retried in the next Run;
  - pacing of at least 3 s between Retrieval requests (fake clock);
  - waiting while the temperature is at 75 °C or above;
  - no caps: 100+ results all processed;
  - an interrupted Run resuming without repeating work;
  - Retrieval never overwriting Status, notes, draft or pasted text;
  - the four-part score breakdown stored, with the score equal to the sum;
  - drafts only at or above the draft threshold;
  - notifications only at or above the high-intent threshold;
  - the Run lock refusing a second concurrent Run;
  - `paused` skipping the scheduled Run.
- **Seam 2: the dashboard HTTP API.** Extend the existing server tests. Cover:
  - Workspace summary counts;
  - cross-Product listing with tabs, search, chips and the Drafted filter;
  - Run start and status, including refusal while a Run is going, while hot, or while paused;
  - Activity and notifications, including mark-read;
  - keyword create, toggle and delete, and migrating old string keywords;
  - local suggestions;
  - targeting preview counts;
  - Community fit status thresholds and the 30-day series;
  - the review tick;
  - configuration status never leaking secret values;
  - export;
  - existing data loading unchanged after the upgrade;
  - CSRF and loopback checks still enforced.
- **Prior art:**
  - `test/discover.test.mjs` (mocked Claude, URL normalization)
  - `test/reddit.test.mjs` (fake fetch, rate limits, block handling)
  - `test/server.test.mjs` (HTTP API)
  - `test/store.test.mjs` (locking, no overwrite)
  - `test/remote.test.mjs` (export and import)
- **Checked by hand:** the UI's JavaScript and look, and the systemd timer.

## Out of Scope

- Posting, commenting, voting, messaging or any other write to Reddit, and any automated posting.
- Logging in to Reddit with a username and password, and any way around blocks or challenges (proxies, rotating user agents, solving challenges).
- Scraping Google's results page. Only the official Programmable Search API is used.
- Reppit's SEO Rank, Billing, account networks or agency features.
- A product tour.
- Multi-user accounts, hosting off the Pi, or exposing the dashboard beyond loopback.
- Non-Reddit sources of Leads beyond keeping `source` and `sources[]` fields that leave room for them later.
- Copying either reference app's branding, wording or code.

## Further Notes

- **Reference research.**
  - The ChatGPT growth desk also used public web search only. Its strength was presentation and an explained score, not access to Reddit.
  - Reppit's public screenshots informed the navigation, the inbox controls, the keyword origin and toggle, and the Community fit and activity panels.
  - The captures and the rea analysis are in the session scratchpad and are not part of the repo.
- **Search access.** Brave and Google only add coverage when their keys are set. DuckDuckGo may block without warning, and Activity makes that visible.
- **Retrieval access.** It depends on the user supplying `REDDIT_SESSION` in `.env`. When it's missing, Leads stay snippet-only, as they are today.
- **Security.** The git remote URL contains a GitHub token in plain text. Revoke it and switch to `gh auth` or SSH. This is not part of this work.
- **Pi.** Runs may take a long time because nothing is capped. That's accepted: pacing and the heat checks come before speed.

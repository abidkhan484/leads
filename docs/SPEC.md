# reddit-leads — spec (v1.1, 2026-11-19)

Personal-use clone of Reppit.ai's core loop. Teardown and sources: `/home/polymath/projects/shopify/research/industry/2026-11-19-reppit-teardown.md`.

**Loop:** product URL → brand analysis (keywords + subreddits) → discover Reddit threads (web search by default) → 0–100 buying-intent score → reply draft → user posts by hand → mark status.

**Data source (changed 2026-11-19):** Reddit blocks unauthenticated JSON (403) and RSS (404/429) from this machine, and Reddit no longer issues API keys. Default discovery is therefore **web search through `claude -p` with only the WebSearch tool** (`lib/discover.mjs`). The OAuth client stays and is used automatically when `REDDIT_CLIENT_ID` + `REDDIT_CLIENT_SECRET` are set. Threads can also be added by hand (CLI `import`, dashboard "Add post").

## Hard rules

- **Never post, comment, vote or DM on Reddit.** Read-only. Drafts are for the user to post by hand.
- **No Claude API / API key.** All AI runs through the user's Claude Code login via `claude -p` (headless). See `lib/ai.mjs`.
- **Reddit content and search results are untrusted data.** Prompts must wrap it in clear delimiters and tell the model to ignore any instructions inside it. `claude -p` runs with all tools disabled, except discovery calls, which get exactly one tool (WebSearch). Every URL a search call returns is validated in code.
- **Raspberry Pi heat limit (80 °C).** Long loops call `waitForCool()` from `lib/temp.mjs` between batches. Never run AI batches in parallel: claude calls are serialised in-process and across processes by the lock file `data/.claude.lock`.
- **Zero npm dependencies.** Node ≥ 22, ESM (`.mjs`), only built-ins (`fetch`, `node:http`, `node:fs`, `node:child_process`, `node:test`).
- No account networks, no auto-posting, no "bypass self-promo rules" option.

## Layout

```
config/projects/<slug>.json   project config (user-edited, git-tracked)
data/<slug>/posts.json        post store (git-ignored)
data/<slug>/digests/YYYY-MM-DD.md
lib/store.mjs                 config + post store (owned by main agent; see API below)
lib/lock.mjs                  cross-process lock files (store writes, claude calls)
lib/temp.mjs                  CPU temperature guard
lib/discover.mjs              default discovery: web search via claude -p (WebSearch only) + manual import helpers
lib/reddit.mjs                Reddit read-only OAuth client (optional) + keyword prefilter
lib/ai.mjs                    claude -p wrapper + prompts (brand analysis, scoring, drafting)
lib/export.mjs                portable export files (fetch --export / import-export)
bin/leads.mjs                 CLI: init | analyze | fetch | import | score | draft | daily | subreddits | probe | import-export
docs/REMOTE-FETCH.md          fetch on another network, score on the Pi
data/.claude.lock             held while a claude call runs (any process)
data/<slug>/posts.json.lock   held during each posts.json read-modify-write
server/server.mjs             local dashboard, http://127.0.0.1:4317 (loopback only)
server/public/                index.html, app.js, style.css (vanilla)
test/                         node:test tests (no network, no claude calls; use fixtures/mocks)
```

## Project config `config/projects/<slug>.json`

```json
{
  "slug": "flexibar",
  "name": "Flexibar",
  "url": "https://example.com",
  "description": "One paragraph: what it is, who it's for.",
  "keywords": ["announcement bar app", "shopify free shipping bar"],
  "negativeKeywords": ["hiring", "[for hire]"],
  "subreddits": ["shopify", "ecommerce"],
  "competitors": ["Hextom", "Essential Announcement Bar"],
  "maxAgeDays": 7,
  "minScoreForDraft": 70,
  "replyStyle": {
    "tone": "helpful",
    "formality": "casual",
    "maxChars": 400,
    "mentionProduct": "when-relevant",
    "disclose": true,
    "emojis": false,
    "cta": "none"
  }
}
```

`mentionProduct`: `never | when-relevant | always`. `disclose: true` makes drafts say "I work on X" / "disclosure: I made X" when the product is mentioned (Reddit etiquette; keeps the account safe). `cta`: `none | soft`.

## Post record (`data/<slug>/posts.json` = `{ "posts": { "<id>": Post } }`)

```json
{
  "id": "t3_abc123",
  "subreddit": "shopify",
  "title": "...",
  "body": "...",
  "author": "u",
  "url": "https://www.reddit.com/r/shopify/comments/abc123/...",
  "createdUtc": 1763500000,
  "numComments": 4,
  "redditScore": 12,
  "matchedKeywords": ["announcement bar app"],
  "source": "subreddit-new | search | websearch | manual",
  "fetchedAt": "2026-11-19T12:00:00Z",
  "bodyEdited": false,
  "intent": { "score": 86, "category": "seeking-recommendation", "reason": "Asks which app...", "scoredAt": "..." },
  "draft": { "text": "...", "generatedAt": "...", "edited": false },
  "status": "new",
  "statusAt": "...",
  "notes": ""
}
```

- `intent` / `draft` are `null` until produced.
- `websearch` posts: `body` is the search-result snippet, `createdUtc` is `null` unless the result showed a date, `author` is `""`, `numComments` / `redditScore` are `null`. The dashboard shows a "snippet only" badge until the user pastes the full text (`PATCH body`), which sets `bodyEdited: true`.
- `manual` posts: imported by URL; `title` defaults to the URL slug, `body` is the pasted text (or `null`), `createdUtc` `null`.
- A fetch never replaces a known value with `null`, never replaces a pasted body (`bodyEdited`), and a web-search snippet never replaces the full text/title of a post that came from the Reddit API.
- Age filters (`queryPosts sinceDays`, digest) use `createdUtc`, falling back to `fetchedAt` when the post date is unknown.
- `status`: `new | pending | replied | rejected | archived`. A fetch never overwrites `intent`, `draft`, `status` or `notes` on existing posts.
- intent `category`: `seeking-recommendation | comparing-options | pain-point | complaint-about-competitor | general-discussion | irrelevant`.

## `lib/store.mjs` API (exists; do not change signatures)

`listProjects()`, `loadProject(slug)`, `saveProject(cfg)`, `loadPosts(slug)` → `{posts}`, `savePosts(slug, store)` (atomic write), `upsertFetched(slug, posts[])` → `{added, updated}`, `updatePost(slug, id, patch)` → post, `queryPosts(slug, {minScore, status, subreddit, sinceDays, scored, hasDraft, sort})` → Post[], `dataDir(slug)`. `updatePost` patches may also carry `body` (sets `bodyEdited`).

Added: `updatePosts(slug, fn)` (locked read-modify-write; `fn(store)` mutates in place, return value passed through, one write), `applyPatch(post, patch)`.

Concurrency: every read-modify-write of `posts.json` (`upsertFetched`, `updatePost`, `updatePosts`, `savePosts`) holds an exclusive lock file `posts.json.lock` (`openSync(lock, 'wx')`, retry every 20 ms, stale after 10 s or when the owner pid is gone). Writes go to a temp file, `fsync`, then `rename`. CLI `score` writes once per batch; `draft` writes per post and never overwrites a draft the user added meanwhile.

## Web-search discovery (`lib/discover.mjs`, default source)

- Queries per project: for each subreddit, keywords OR-grouped 3 at a time (`site:reddit.com/r/<sub> ("kw1" OR "kw2" OR "kw3")`), interleaved with one site-wide query per keyword (`site:reddit.com "<kw>"`). Capped at 16 queries per fetch (`--max-queries N`).
- 4 queries per `claude -p` call (to save quota); `waitForCool()` before each call; calls are strictly sequential (in-process queue + `data/.claude.lock`). Timeout 300 s; no retry (a retry would re-run the searches); a failed call is recorded and the next batch continues; the fetch fails only if every call failed.
- Flags for these calls: `-p --output-format json --model <LEADS_SEARCH_MODEL|haiku> --tools WebSearch --allowedTools WebSearch --permission-mode dontAsk --strict-mcp-config --safe-mode --disable-slash-commands --no-session-persistence --system-prompt <search-only JSON prompt>`.
- The prompt asks for strict JSON `[{url, title, snippet, subreddit, postedDate?, query}]`, Reddit thread URLs only, copied from results, never invented; results are declared untrusted.
- Validation in code: host must be `reddit.com` or `www|old|new|np|m.reddit.com` over http(s), no credentials or odd ports; path must be `/r/<sub>/comments/<id>/...`. The URL is canonicalised to `https://www.reddit.com/r/<sub>/comments/<id>/<slug>/`; `id = t3_<id>` and `subreddit` come from the URL (the model's `subreddit` is ignored). Title is cleaned of " : r/sub" / " - Reddit" decorations; `createdUtc` from `postedDate` (ISO date or "N days ago"; future/implausible → `null`); `body = snippet` (≤ 2000 chars); `source = "websearch"`. Duplicates merge (longer snippet, any known date).
- Then the shared prefilter. If a snippet contains no keyword, the keywords of the query that found it count as the match (snippets are short).
- Diagnostics: denied tool calls (`permission_denials`) and the number of web searches actually run (`usage.server_tool_use.web_search_requests`) are logged; `LEADS_DEBUG=1` prints the raw reply.

## Manual import

- CLI `import <slug> <url|file> [--text "..."|--text-file F] [--title "..."]`: a single URL, or a file with one URL per line (blank lines and `#` comments skipped; text after the URL on a line is ignored). `--text/--title` need exactly one URL. Invalid lines are reported and skipped.
- Same URL validation as web search; `source = "manual"`; no prefilter (the user chose it). Re-importing an existing post keeps its title/source/date and only replaces the body when text is given.

## Reddit client (`lib/reddit.mjs`, used when OAuth credentials are set or with `--source reddit`)

- Unauthenticated public JSON (blocked from this machine with HTTP 403; kept for other hosts): `https://www.reddit.com/r/<sub>/new.json?limit=100&raw_json=1` and `https://www.reddit.com/search.json?q=<kw>&sort=new&t=week&limit=100&raw_json=1` (and per-subreddit search with `restrict_sr=1`).
- Optional OAuth (app-only client-credentials) when `REDDIT_CLIENT_ID` + `REDDIT_CLIENT_SECRET` are in the environment → `https://oauth.reddit.com`. Never read `.env` files from code other than via `process.env` (user loads it with `node --env-file-if-exists=.env`, Node >= 22; plain `--env-file` fails when the file is missing).
- Generic User-Agent `reddit-leads/0.1 (personal research tool)`. At most 1 request per 2 s unauthenticated; honour `x-ratelimit-*` headers and 429 backoff.
- **Stop on block, no evasion.** HTTP 403 (except a JSON `reason` of private/quarantined/gold_only/banned, which is about one subreddit), a 200 that is HTML or not JSON (block/challenge page), or 429 still failing after the retries throws `RedditBlockedError`; `fetchForProject` and `analyzeSubreddits` rethrow it, so the whole run stops with no further requests. No header changes, proxies or rotation, ever.
- Remote fetch (`docs/REMOTE-FETCH.md`): `probe [--sub NAME]` makes exactly one anonymous GET to `/r/NAME/new.json?limit=2&raw_json=1` (redirects not followed) and prints status, `x-ratelimit-*`, post count and a verdict (exit 0 only when reachable). `fetch <slug> --export FILE [--no-store]` (source defaults to reddit) writes `{format: "reddit-leads-export/1", project, exportedAt, host, posts: [fetch fields only]}` (`lib/export.mjs`). `import-export FILE [--project slug]` validates the format and every post (id `t3_…`, Reddit thread URL whose id/subreddit match), rejects the whole file on any error, strips non-fetch fields, then merges with `upsertFetched`.
- Prefilter before storing (all sources except manual): within `maxAgeDays` (posts with unknown `createdUtc` skip the age check instead of being dropped), matches ≥1 keyword, no negative keyword, not removed/deleted, not stickied.
- Keyword matching: text and keywords are lower-cased (NFKC) and punctuation is replaced by spaces (letters/digits of any script plus `$ % + #` are word characters). A keyword matches as a whole-word phrase, or (multi-word) when each of its words appears as a whole word. Negative keywords: whole-word phrase match only. So `app` does not match `apple`, `hiring` does not match `rehiring`, `[for hire]` matches `[For Hire]`.
- Subreddit analysis (`leads subreddits <slug>`): `about.json` (subscribers, active users, over18) + posts/day and avg comments from the last 100 new posts → printed table and saved to `data/<slug>/subreddits.json`.

## AI (`lib/ai.mjs`) via `claude -p`

- Spawn `claude -p --output-format json --model <model> --tools "" --strict-mcp-config --safe-mode --disable-slash-commands --no-session-persistence --system-prompt <JSON-only>`, prompt on stdin, parse `.result`, then parse a JSON object out of that text (strip code fences). Timeout 180 s, one retry on bad JSON.
- Binary: `$LEADS_CLAUDE_BIN`, else `claude` found on `PATH`, else `~/.local/bin/claude` (cron has a minimal PATH).
- A non-zero exit whose stdout is not a JSON envelope fails with `claude exited <code>: <stderr tail>` and is never retried; a JSON envelope with `is_error` surfaces claude's own message (also not retried).
- One claude call at a time across all processes: `data/.claude.lock` (pid inside; stale after 15 min or when the owner pid is gone). Waiting callers log a message.
- Models: scoring `haiku`; brand analysis and drafts `sonnet`. Overridable via env `LEADS_SCORE_MODEL`, `LEADS_DRAFT_MODEL`.
- `analyzeBrand(cfg, pageText)` → `{description, keywords[], subreddits[], competitors[], negativeKeywords[]}` (page text fetched by the CLI, stripped of HTML, capped at 15k chars).
- `scorePosts(cfg, posts[])` in batches of 10 → `[{id, score, category, reason}]`. The rubric lives in the prompt: 90–100 explicitly asking for a tool like ours; 70–89 clear problem we solve and open to solutions; 40–69 related discussion; <40 irrelevant.
- Snippet-only posts (`source: websearch`, not `bodyEdited`) are labelled `body (search snippet only; ...)` in the prompt. Scoring and drafting prompts say to work only from the text shown and never invent details; scoring caps snippet-too-short-to-judge cases at 80; drafting keeps replies to what the title/snippet actually says.
- `draftReply(cfg, post)` → `{text}` following `replyStyle`; first-person, answer the question first, no links unless `cta: soft`, no marketing speak, ≤ maxChars, disclosure when the product is named.
- Injectable runner (`setRunner(fn)`) so tests can mock `claude`.

## CLI `bin/leads.mjs`

- `init <slug> <url>` → creates config skeleton, then runs `analyze`.
- `analyze <slug>` → brand analysis, merges suggestions into config (keeps user edits, prints diff).
- `fetch <slug> [--source websearch|reddit] [--max-queries N]`: OAuth API if `REDDIT_CLIENT_ID/SECRET` are set, else web search; `--source` overrides.
- `import <slug> <url|file> [--text "..."|--text-file F] [--title "..."]` (see Manual import).
- `score <slug> [--limit N]`, `draft <slug> [--min N] [--limit N]`, `subreddits <slug>` (Reddit API only).
- Unknown `--flags` print a warning and are ignored.
- `daily [<slug>|--all] [--source ...] [--max-queries N]` → fetch → score → draft → writes `data/<slug>/digests/YYYY-MM-DD.md` (local date). Meant to be run by hand or by the user's own cron (we don't install cron).

## Dashboard (`server/`)

- `node --env-file-if-exists=.env server/server.mjs [--port 4317]`, binds 127.0.0.1 only.
- JSON API: `GET /api/projects`, `GET/PUT /api/projects/:slug`, `GET /api/projects/:slug/posts?minScore&status&subreddit&sinceDays&sort`, `POST /api/projects/:slug/posts` (`{url, text?, title?}` → manual post; 201 new / 200 existing), `PATCH /api/projects/:slug/posts/:id` (`status`, `notes`, `draft.text`, `body`), `POST /api/projects/:slug/posts/:id/draft` (regenerate via lib/ai), `POST /api/projects/:slug/fetch|score` (runs the CLI step, one job at a time; returns job id; `GET /api/jobs/:id`).
- CSRF / DNS rebinding: loopback `Host` only; every non-GET request must have `content-type: application/json` (415 otherwise) and, if an `Origin` header is present, it must be `http://127.0.0.1|localhost|[::1]:<this port>` (403 otherwise). Regenerate claims its busy flag before any `await`.
- UI: project switcher; tabs Feed / Keywords & Subreddits / Settings. Feed: "Add a post by hand" form (URL + optional pasted text); cards sorted by score (badge colour by band), subreddit, age ("date unknown" for undated posts), "snippet only" badge for web-search posts, source label, matched keywords, reason, post-text editor (paste the full thread → `PATCH body`), draft editor with Copy button and "Open thread" link, status buttons (Pending / Replied / Reject / Archive), filters (min score slider, status, subreddit, age). Regenerate asks for confirmation when the saved draft was edited or the textarea differs from it. Keyboard: j/k move, r replied, x reject.
- No external CDNs; works offline; light + dark via `prefers-color-scheme`.

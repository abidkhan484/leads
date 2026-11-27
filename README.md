# reddit-leads

A personal tool that finds Reddit threads where people are looking for what your Products do. It scores each one, drafts a reply, and shows everything in a local dashboard. **It never posts, comments, votes or messages on Reddit**: you copy the reply and post it yourself.

```
Discovery (search engines) → Retrieval (read the thread) → Fit score → draft → you review and post
```

- **Discovery** finds thread URLs with plain web requests to DuckDuckGo, and to Brave, Google and Reddit search when their keys are set. Each Run uses every source that is set up and merges the results.
- **Retrieval** reads each thread's full post and top comments with your Reddit session cookie. It is read-only, waits at least 3 s between requests, and stops on any block.
- **Claude** (through `claude -p` and your Claude Code login; no API key) is used only to write the search queries, score Leads and draft replies.

Words such as Product, Lead, Community, Run and Fit score are defined in [GLOSSARY.md](GLOSSARY.md).

## Requirements

- Node.js 22 or newer. There are no runtime npm dependencies.
- [Claude Code](https://claude.com/claude-code), logged in, with `claude` on your PATH. Otherwise set `LEADS_CLAUDE_BIN`.
- Linux with systemd if you want the daily timer. It runs on a Raspberry Pi.

```bash
git clone <your repo> reddit-leads && cd reddit-leads
npm install        # optional: only the dev tools (lint, format, tests)
```

## 1. Set your environment values

```bash
cp .env.example .env
nano .env          # fill in what you have; every value is optional
```

| Variable                                    | What it enables                                                              | How to get it                                                                                                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REDDIT_SESSION`                            | Retrieval (full thread and comments) and Reddit search as a Discovery source | Log in to reddit.com in your browser. Open DevTools → Application (Storage in Firefox) → Cookies → `https://www.reddit.com`, then copy the value of `reddit_session` |
| `BRAVE_API_KEY`                             | Brave Search as a Discovery source                                           | Free tier at https://api-dashboard.search.brave.com                                                                                                                  |
| `GOOGLE_CSE_KEY` + `GOOGLE_CSE_ID`          | Google Programmable Search as a Discovery source (100 free queries a day)    | Create a key in Google Cloud (Custom Search API) and a search engine at https://programmablesearchengine.google.com                                                  |
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | The Reddit OAuth API, used only with `--source reddit`                       | A Reddit app, if you already have one                                                                                                                                |
| `LEADS_SCORE_MODEL` / `LEADS_DRAFT_MODEL`   | Claude models used for scoring and drafting (defaults `haiku` / `sonnet`)    |                                                                                                                                                                      |
| `LEADS_TEMP_SOFT`                           | Work pauses while the CPU is at or above this temperature (default 75 °C)    |                                                                                                                                                                      |

With no keys at all, Discovery still works through DuckDuckGo. Leads stay "snippet only" until `REDDIT_SESSION` is set; you can also paste a thread's text by hand in the dashboard.

Notes:

- `.env` is git-ignored. Keep it that way.
- The tool reads secrets only from the environment. Settings shows **whether** each one is set, never its value.
- The session cookie expires from time to time. When Retrieval reports "blocked" or "session expired" on the Activity page, copy a fresh cookie into `.env`.
- Always start commands with `node --env-file-if-exists=.env …` so `.env` is loaded.

## 2. Add your Products

```bash
node --env-file-if-exists=.env bin/leads.mjs init flexibar https://apps.shopify.com/flexibar
```

This creates `config/projects/flexibar.json` and asks Claude to suggest seed keywords, Communities (subreddits) and competitors. Refine them later in the dashboard, under Keywords, Communities and Product profile.

## 3. Start the dashboard

```bash
node --env-file-if-exists=.env server/server.mjs
# open http://127.0.0.1:4317
```

The dashboard only listens on your own machine. To reach it from another computer, use an SSH tunnel: `ssh -L 4317:127.0.0.1:4317 pi@<pi-address>`.

| Page            | What it's for                                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview        | Counts, top open Leads and the last Run                                                                                                                                                                   |
| Lead inbox      | Tabs, search and filters. **Show details** gives the Fit breakdown, thread, comments and draft. Tick "I've read the thread…" to unlock **Copy reply**. Keys: `j`/`k` move, `r` marks replied, `x` rejects |
| Reply queue     | Leads with a draft waiting for you                                                                                                                                                                        |
| Mentions        | Threads that name a competitor or your Product                                                                                                                                                            |
| Activity        | One entry per Run: each source's status, counts and errors                                                                                                                                                |
| Communities     | Watched subreddits, their fit status and a 30-day chart                                                                                                                                                   |
| Keywords        | Keywords (each can be turned on or off), exclusions, search queries, free suggestions, **Ask Claude**, and a preview of how many saved Leads your targeting matches                                       |
| Product profile | Description, competitors and the "verified" flag                                                                                                                                                          |
| Writing style   | Tone, length, disclosure, emojis                                                                                                                                                                          |
| Settings        | High-intent threshold, retention, pause, daily time, which keys are set, and export                                                                                                                       |

Click **Retrieve now** in the header to start a Run at any time. The **Alerts** button lists new high-intent Leads.

## 4. Run from the terminal

```bash
L="node --env-file-if-exists=.env bin/leads.mjs"
$L daily --all              # one full Run for every Product
$L daily flexibar           # one Product
$L fetch flexibar           # Discovery (+ Retrieval) only
$L score flexibar           # score unscored Leads
$L draft flexibar           # draft replies at or above minScoreForDraft
$L suggest flexibar         # ask Claude for keyword and search-query ideas
$L import flexibar <url> --text "pasted post"   # add a thread by hand
$L help                     # every command and flag
```

- **Sources:** by default a Run uses every configured source. Pick sources with `--source duckduckgo|claude|reddit|direct`. `claude` (Claude WebSearch) is an opt-in fallback.
- **Interrupted Runs:** they resume where they stopped.
- **One at a time:** only one Run can happen at once.

## 5. Daily Run (systemd timer)

```bash
$L schedule install            # prints what it will do
$L schedule install --apply    # installs and enables the timer (default 09:00 Asia/Dhaka)
loginctl enable-linger $USER   # Pi or headless: keep the timer running while you're logged out
$L schedule status
$L schedule remove --apply
```

- **Settings:** change the time, timezone or pause switch in **Settings**, then run `schedule install --apply` again.
- **Missed Runs:** a Run missed while the Pi was off happens when it starts again.
- **Paused:** a paused workspace skips the daily Run but still lets you use **Retrieve now**.

More detail is in [docs/SCHEDULE.md](docs/SCHEDULE.md).

## Raspberry Pi notes

- Runs have no caps on searches, threads or scores. Instead they are paced, so a Run can take a long time. That is expected.
- Work pauses while the CPU is at or above 75 °C and continues once it cools. Only one Claude call runs at a time, across all processes.
- Check the temperature with `cat /sys/class/thermal/thermal_zone0/temp` (millidegrees).
- If Reddit or the search engines block the Pi's network, run Discovery and Retrieval on another machine and import the result. See [docs/REMOTE-FETCH.md](docs/REMOTE-FETCH.md).

## Where things live

| Path                                | Contents                       |
| ----------------------------------- | ------------------------------ |
| `config/projects/<slug>.json`       | Product settings and targeting |
| `config/workspace.json`             | Workspace settings             |
| `data/<slug>/posts.json`            | Leads (git-ignored)            |
| `data/<slug>/activity.jsonl`        | Run history                    |
| `data/<slug>/notifications.jsonl`   | Alerts                         |
| `data/<slug>/digests/YYYY-MM-DD.md` | Daily digest                   |

## Development

```bash
node --test                               # tests (no network, Claude mocked)
npm run lint && npm run format:check
```

- Design: [docs/SPEC.md](docs/SPEC.md) and the [decision record](docs/adr/0001-direct-discovery-and-cookie-retrieval.md).
- Feature spec and tickets: `.scratch/growth-desk/`.
- Rules for agents working in this repo: [CLAUDE.md](CLAUDE.md).

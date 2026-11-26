# Fetching from another machine

Reddit blocks anonymous JSON requests from the Raspberry Pi (HTTP 403). This guide runs
**only the fetch** on a different machine on a different network (a laptop with Windows,
macOS or Linux), then brings the results back to the Pi, where scoring, drafting and the
dashboard stay.

The fetcher is the same polite one as on the Pi: an honest User-Agent
(`reddit-leads/0.1 (personal research tool)`), at least 2 seconds between requests, backoff on
HTTP 429. If Reddit answers with HTTP 403 or a block/challenge page, the run **stops
immediately**. Nothing is retried, rotated or disguised.

The other machine needs **Node 22 or newer** (`node --version`). It does not need `claude`,
`.env` or any npm packages.

## 1. Copy the repo to the other machine

Any of these work (the repo has no dependencies):

- over the LAN: `git clone polymath@<pi-address>:projects/reddit-leads` (this only works
  once the repo has at least one commit, and it skips uncommitted files)
- or zip the folder on the Pi and copy it by USB stick or a shared folder.

Leave out `data/` and `.env`. The other machine doesn't need them.

## 2. Copy your project config

Copy `config/projects/<slug>.json` from the Pi into the same folder on the other machine
(`config/projects/` inside the repo copy). That file holds your keywords and subreddits.
The examples below use `flexibar` as the slug.

## 3. Check that Reddit is reachable (one request)

From the repo folder on the other machine:

```
node bin/leads.mjs probe
```

It sends exactly one request and prints the HTTP status, the rate-limit headers and a verdict:

- `Reddit reachable from this network`: go on to step 4.
- `blocked (403) — this network can't be used`: stop. See "If it's blocked there too" below.
- `rate limited (429)`: wait a few hours, then probe once more.

## 4. Fetch and export

Create the export folder once with `mkdir data` and then `mkdir data/exports` (on Windows,
`mkdir data\exports` creates both). Then run:

```
node bin/leads.mjs fetch flexibar --export data/exports/flexibar.json --no-store
```

This runs the normal Reddit fetch and keyword prefilter, and writes the results to
`data/exports/flexibar.json`. With `--no-store` the other machine keeps no post store of its
own. One fetch makes about `subreddits × (1 + keyword groups) + keywords` requests, so expect
a few minutes. If it says `Stopped after N request(s)`, Reddit blocked this network partway
through. Don't run it again from there.

On Windows, `node bin\leads.mjs ...` works too.

### Optional: Retrieval on the other machine

If `REDDIT_SESSION` (your logged-in `reddit_session` cookie) is set in the environment,
`fetch --export` also runs **Retrieval**: it reads each found thread's full post and top
comments with read-only GETs, at least 3 seconds apart. Add `--retrieve` to ask for it
explicitly. No `claude` is needed, because scoring is skipped. Retrieval stops for the run at
the first refusal (401, 403, 429, a login redirect or a challenge page); the export then keeps
the snippets for the rest, and the Pi retries them in its next Run.

```
REDDIT_SESSION=... node bin/leads.mjs fetch flexibar --export data/exports/flexibar.json --no-store
```

(or put it in `.env` on that machine and run `node --env-file-if-exists=.env bin/leads.mjs ...`).

### Export format

Exports are `reddit-leads-export/2`. Each post has the fetch fields (id, subreddit, title,
body, author, url, createdUtc, numComments, redditScore, matchedKeywords, source,
fetchedAt) and, when present, `comments[]`, `retrieval` (`{status, at}`), `removed`,
`stickied`, `sources[]`, `fit`, `summary`, `competitor` and `mentions`. Files in the older
`reddit-leads-export/1` format (fetch fields only) still import.

## 5. Bring the file back to the Pi and import it

Copy `flexibar.json` to the Pi (USB, shared folder, or `scp data/exports/flexibar.json polymath@<pi-address>:projects/reddit-leads/data/exports/`). Then, on the Pi:

```
node bin/leads.mjs import-export data/exports/flexibar.json
node bin/leads.mjs score flexibar
node bin/leads.mjs draft flexibar
```

Or open the dashboard (`node --env-file-if-exists=.env server/server.mjs`) and score from
there. The import checks every post in the file, and it rejects the whole file if any post
is malformed. It adds new posts and refreshes the ones you already have, but it never changes
scores, drafts, status, notes or a body you pasted. A fully retrieved post in the file
upgrades a snippet-only Lead (full body and comments); a snippet never replaces a retrieved
body. `fit`, `summary`, `competitor` and `mentions` only fill Leads that have none yet. You can import the same file twice without harm. Use
`--project <slug>` to import into a project with a different name.

## Optional: run it on a schedule

You can set this up yourself on the other machine. Keep it to **at most a few runs a day**,
and only while `probe` says the network is reachable. The `probe &&` part skips the fetch
when Reddit is not reachable.

macOS / Linux (`crontab -e`). This runs at 08:00 and 18:00:

```
0 8,18 * * * cd /path/to/reddit-leads && (node bin/leads.mjs probe && node bin/leads.mjs fetch flexibar --export data/exports/flexibar.json --no-store) >> data/exports/fetch.log 2>&1
```

Windows: open Task Scheduler and choose "Create Basic Task". Set the trigger to Daily and
repeat it at most two or three times a day. For the action, choose "Start a program". Set
the program to `cmd.exe` and the arguments to:

```
/c cd /d C:\path\to\reddit-leads && (node bin\leads.mjs probe && node bin\leads.mjs fetch flexibar --export data\exports\flexibar.json --no-store) >> data\exports\fetch.log 2>&1
```

Each run overwrites the export file. Copy it to the Pi and run `import-export` whenever you
like.

## If it's blocked there too

If `probe` says `blocked` on the other network as well, **stop**. Reddit is blocking
anonymous access, and switching to yet another network or disguising the requests would be
evasion. The remaining options are:

- Get Reddit API approval, then set `REDDIT_CLIENT_ID` and `REDDIT_CLIENT_SECRET` in `.env`
  (see `docs/SPEC.md`).
- Use a paid Reddit data provider.
- Keep using the default web-search discovery (`fetch <slug>` with no `--source`) and the
  manual `import` command on the Pi.

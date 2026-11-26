# 03: Brave and Google Programmable Search sources

**What to build:** Brave Search API (BRAVE_API_KEY) and Google Programmable Search JSON API (GOOGLE_CSE_KEY + GOOGLE_CSE_ID) adapters, used on every Run when configured and merged with other sources. Missing keys → not-configured in Activity; 403/429 → blocked; Run continues. Keys read from process.env only, never logged.

**Blocked by:** 02

**Status:** done

- [x] Both adapters tested with canned JSON
- [x] Not-configured and blocked recorded in Activity
- [x] Keys never appear in logs, Activity or exports

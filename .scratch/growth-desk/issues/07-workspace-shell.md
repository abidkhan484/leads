# 07: Workspace shell and Overview

**What to build:** Dashboard rebuilt as a Workspace: sidebar (Overview, Lead inbox, Reply queue, Mentions, Activity / Communities, Keywords, Product profile, Writing style / Settings) with Products listed and an All products filter; original sage-green and grey tokens in light and dark (system setting), Inter or system UI font at 13–14 px, phone width with no horizontal scroll, no CDN. Overview shows total Leads, open high-intent Leads, Leads with drafts waiting, replied Leads (each clickable to a filtered list), top open Leads, per-Product open counts and the last Run. A Workspace summary API backs it. Pages not built yet show a placeholder.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] Summary API tested (counts across Products)
- [ ] Loopback and CSRF checks still pass
- [ ] Light and dark both readable; works at 375 px

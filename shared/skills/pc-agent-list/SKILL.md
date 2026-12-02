---
name: pc-agent-list
description: List coordinator workers with their session IDs and project/issue references, optionally filtered by project and issue.
---

# AGENT-LIST

Arguments: `[ID]` — optional. Accepts a `NIN-xxx` issue ID, a `P-XXX` project ID, a project URL or a slug.

1. Read `agent-registry.json`.
2. If no ID is supplied, list everything.
3. If `ID` matches `^NIN-\d+$`, keep only records whose `issueIds` contains it.
4. Otherwise resolve it to a canonical project ID and keep only records with that `projectId`.
4. For each record, combine the registry `status` with a best-effort session lookup. If a session cannot be found, show `[Deactivated]`. If lookup is unavailable, trust the registry and say so.
5. Output a compact table: Project | Issues | Session ID | Status | Updated.

```text
| Project | Issues | Session ID | Status | Updated |
| --- | --- | --- | --- | --- |
| P-NIN-22 | NIN-123 | ses_... | active | 2026-12-02T03:00Z |
```

If there are no records, say so in one line. Full protocol: `~/.project-coordinator/COORDINATOR.md`.

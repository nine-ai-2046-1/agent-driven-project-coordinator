---
name: pc-new-issue
description: Handle a NEW-ISSUE notification by telling the existing worker for that project to take on an additional Linear issue.
---

# NEW-ISSUE

Arguments: `[ID]` — one argument is enough, but this TYPE needs an issue ID.

1. If `ID` matches `^NIN-\d+$`, derive the canonical project with `get_issue` → `projectId` → `get_project(UUID)`. Otherwise resolve the project ID (URL → slug → `get_project`) and ask the user which issue to add when the project has several candidates.
2. Find registry records with that `projectId`.
3. If exactly one matches, append `ISSUE_ID` to its `issueIds` and follow up on its `sessionId` with the new issue details and standing orders.
4. If several match, ask the user which worker should take the issue. Do not choose arbitrarily.
5. If none matches, suggest `/pc-new-project` instead.
6. Update `updatedAt` and reply briefly.

Full protocol: `~/.project-coordinator/COORDINATOR.md`.

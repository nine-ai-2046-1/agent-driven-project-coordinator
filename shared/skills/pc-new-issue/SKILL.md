---
name: pc-new-issue
description: Handle a NEW-ISSUE notification. Auto-selects the first unhandled issue in the project and briefs the matching worker without asking the user.
---

# NEW-ISSUE

Arguments: `[ID]` — a project ID, URL or slug, or an issue ID. No issue ID is required.

1. Resolve the project. If `ID` matches `^NIN-\d+$`, derive the project with `get_issue` → `projectId` → `get_project(UUID)`. Otherwise resolve the project ID (URL → slug → `get_project`).
2. Determine the issue:
   - If `ID` was an issue ID and that issue is open (not Done / Canceled / Duplicate), use it.
   - Otherwise auto-select: list the project's issues, exclude completed/canceled/duplicate and any `issueIds` already in `agent-registry.json`, sort by oldest `createdAt` first, and take the first. If none remain, post the reason on `NIN-292` and stop.
3. Post a comment on the selected issue: `Auto-selected for NEW-ISSUE because no usable issue was supplied.` Do not wait for a reply.
4. Find registry records with that `projectId`.
5. If none matches, spawn a new `project-coordinator` worker for the selected issue and create a record (same as NEW-PROJECT). If several match, choose the oldest record by `createdAt` and note that choice in the comment.
6. Append the issue ID to that record's `issueIds`, follow up on its `sessionId` with the issue details and standing orders, and update `updatedAt`.
7. Reply briefly. There is no human in the loop: never ask the user for an issue ID.

Full protocol: `~/.project-coordinator/COORDINATOR.md`.

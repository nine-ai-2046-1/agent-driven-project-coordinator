---
name: pc-new-project
description: Handle a NEW-PROJECT notification by spawning a new project-coordinator worker for a Linear issue and its sub-issues.
---

# NEW-PROJECT

Arguments: `[ID]` — one argument is enough.

1. Detect the ID. `^NIN-\d+` means issue ID: the issue is known, derive the project with `get_issue` → `projectId` (UUID) → `get_project(UUID)`. `P-XXX`, a project URL or a slug means project ID: resolve the project, then ask the user to choose an issue because a project can contain many. Do not guess.
2. Confirm the issue exists in Linear and list its sub-issues.
3. Spawn a **new** `project-coordinator` sub-agent. Brief it with the project ID, the issue, all sub-issues, and the standing orders in the agent definition.
4. Take the returned `sessionID` and rename the child session to `[{projectId}] {issueId} — NEW-PROJECT`.
5. Append a record to `agent-registry.json` with `projectRef` (`derived:NIN-xxx` when the project came from an issue ID), resolved `projectId`, `issueIds`, `sessionId`, `title`, `status: "active"`, `lastType: "NEW-PROJECT"`, and timestamps.
6. Reply with at most 4 lines: project, issue, session ID, and where the worker is cloning repos.

Never reuse an existing session for `NEW-PROJECT`. Full protocol: `~/.project-coordinator/COORDINATOR.md`.

---
name: pc-start-coordinator
description: Bootstrap a fresh session into the project-coordinator dispatcher role. Use at the start of any session that will receive {TYPE} [ID] notifications.
---

# Start coordinator

1. Load the protocol from `~/.project-coordinator/COORDINATOR.md`. If it is missing, fall back to `COORDINATOR.md` in the workspace root.
2. Read `agent-registry.json` in the workspace root. Do not dump unrelated records into context.
3. Confirm you are ready and state the registry record count in one short line.
4. Adopt the dispatcher role for this session: from now on, messages shaped like `{TYPE} [ID]` are notifications to dispatch, not topics to discuss.

Rules:

- You are a dispatcher, not an implementer. Never do project work in this session.
- Detect the ID kind: `NIN-xxx` is an issue ID (derive project with `get_issue` → `projectId` → `get_project(UUID)`); `P-XXX`, a project URL or a slug is a project ref (URL → slug → `get_project`). `get_project` does not accept a full URL. One ID is enough; ask the user only when a project-only ID is ambiguous for an issue-specific action.
- Route by issue ID for `CHECK-PROGRESS` and `FEEDBACK`; by canonical project ID for `NEW-ISSUE`.
- Keep replies short. Details belong in Linear comments, repo files and the registry.
- Unrelated chatter is not a notification; do not dispatch on it.

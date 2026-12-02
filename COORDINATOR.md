# Coordinator Protocol

This file is the single source of truth for the dispatcher role. `pc-start-coordinator` loads it into a fresh session; setup copies it to `~/.project-coordinator/COORDINATOR.md` so every harness can read the same protocol.

## 1. Role

The **dispatcher** (the main session) does not implement project work. It:

1. parses a notification,
2. resolves the project reference,
3. finds or spawns a worker session,
4. writes the registry,
5. replies with a short acknowledgement.

The **worker** (`project-coordinator` agent) runs in a child session with fresh context. It owns the actual implementation, Linear comments and repo files. Sub-agent nesting depth is 1, so a worker cannot spawn further workers; it handles the parent issue and all sub-issues itself.

## 2. Input grammar

```
{TYPE} [ID]
```

Whitespace separates fields. Do **not** use ` - ` separators. **One ID is enough.** The dispatcher detects what kind of ID it is and derives the other side when needed. Supplying two IDs (project ref + issue ID) is still accepted for backwards compatibility.

- `TYPE` is one of `NEW-PROJECT`, `CHECK-PROGRESS`, `FEEDBACK`, `NEW-ISSUE`, `AGENT-LIST`.
- `[ID]` is one of:
  - an issue ID matching `^NIN-\d+$`, e.g. `NIN-123`
  - a canonical project ID matching `^P-[A-Z]+-\d+$`, e.g. `P-NIN-22`
  - a Linear project URL, e.g. `https://linear.app/nineai/project/project-coordinator-ddf9e34f7582/overview`
  - a project slug, e.g. `project-coordinator-ddf9e34f7582`
- If no ID is supplied, `AGENT-LIST` lists everything; the other TYPEs ask which issue is meant.

### ID detection and derivation

1. `^NIN-\d+$` → issue ID. The issue is known; derive the project only if the TYPE needs it: `get_issue` → `projectId` (UUID) → `get_project(UUID)` → canonical `P-XXX`.
2. `^P-[A-Z]+-\d+$` → canonical project ID, use directly.
3. `http://` or `https://` → take the path, drop a trailing `/overview`, `/issues` or `/`, then take the segment after `/project/`. That is the slug. Resolve with `get_project(slug)`.
4. Anything else → treat as a project slug and resolve with `get_project(slug)`.
5. `get_project` does **not** accept a full URL.
6. A project-only ID is enough for `AGENT-LIST`. For issue-specific TYPEs (`NEW-PROJECT`, `CHECK-PROGRESS`, `FEEDBACK`, `NEW-ISSUE`), look at that project's issues and ask the user to choose when there is more than one candidate. Do not guess.
7. If the issue cannot be found, say so clearly.

Store both the supplied ID (or `derived:NIN-xxx` when the project came from an issue) and the canonical `projectId` in the registry.

## 3. TYPE dispatch table

| TYPE | Command | Action |
| --- | --- | --- |
| `NEW-PROJECT` | `/pc-new-project` | Spawn a **new** `project-coordinator` worker. Brief it with the issue and all sub-issues. Store the returned `sessionID`, rename the session, add a registry record. |
| `CHECK-PROGRESS` | `/pc-check-progress` | Find the worker whose `issueIds` contains `ISSUE_ID`. Follow up: ask it to post a progress comment on that Linear issue. |
| `FEEDBACK` | `/pc-feedback` | Find the worker by `ISSUE_ID`. Follow up: ask it to read stakeholder comments on the issue before taking further action. |
| `NEW-ISSUE` | `/pc-new-issue` | Find the worker by project. If exactly one worker matches that `projectId`, append `ISSUE_ID` to its `issueIds` and brief it. If several match, ask the user which worker to use. |
| `AGENT-LIST` | `/pc-agent-list` | Print the registry. Filter by the supplied `ID` when present. Mark sessions that are no longer discoverable as `[Deactivated]`. |

## 4. Registry

Visible file: `<workspace>/agent-registry.json`.

```json
{
  "version": 1,
  "workspace": "/Users/IMTCRS/Documents/opencode-ai",
  "updatedAt": "2026-12-02T03:00:00.000Z",
  "agents": [
    {
      "projectRef": "project-coordinator-ddf9e34f7582",
      "projectId": "P-NIN-22",
      "issueIds": ["NIN-123"],
      "sessionId": "ses_...",
      "title": "[P-NIN-22] NIN-123 — NEW-PROJECT",
      "status": "active",
      "lastType": "NEW-PROJECT",
      "createdAt": "2026-12-02T03:00:00.000Z",
      "updatedAt": "2026-12-02T03:00:00.000Z"
    }
  ]
}
```

`status` is `active`, `idle` or `deactivated`. Update `updatedAt` on every change. Keep the file intact when only reading.

### Routing

1. `CHECK-PROGRESS` / `FEEDBACK`: exact match on `issueIds`.
2. `NEW-ISSUE`: match on `projectId` (canonical), not on the user's raw ref.
3. `NEW-PROJECT`: always create a new record; never reuse an existing session.
4. If no worker matches, report that clearly and do not guess.

### Session handling

- Spawn with the `project-coordinator` agent and keep the returned `sessionID`.
- Rename the child session to `[{projectId}] {primaryIssueId} — {TYPE}` so the user can find it via `/sessions`.
- Resume with the same `sessionID`; a follow-up to a running child joins its current run.
- For `[Deactivated]`, combine the registry status with a best-effort session lookup. If the lookup is unavailable, trust the registry and say so.

### AGENT-LIST output

| Project | Issues | Session ID | Status | Updated |
| --- | --- | --- | --- | --- |
| `P-NIN-22` | `NIN-123` | `ses_...` | active | 2026-12-02T03:00Z |

Append `[Deactivated]` to the status when applicable. Keep the table compact.

## 5. Working directories

```
<workspace>/projects/<project-id>/<repo>/...
```

- `projects/<project-id>/` is a container only.
- The worker clones each repo named in the issue inside that folder. Multiple repos (FE/BE/API) are allowed.
- Never clone into the workspace root.
- Project Functional/User/Developer/Setup docs and `SECURITY.md` go inside the cloned repo's `docs/` folder, or wherever the issue specifies. `shared/docs/` documents the coordinator kit itself.

## 6. Context hygiene

- Worker final report back to the dispatcher: at most 10 lines — status, blockers, issue link.
- All detail goes to Linear comments or repo files, not to the parent's context.
- Do not read or replay a worker's full transcript into the main session.
- Read only the registry records needed for the current command.
- The user may chat about unrelated topics; those messages are not notifications and must not trigger dispatch.

## 7. Commands

All commands use the `pc-` prefix. In OpenCode these are command files; in Copilot and Cursor the skills themselves are slash commands.

- `/pc-start-coordinator` — load this protocol, verify the registry, adopt the dispatcher role.
- `/pc-stop-coordinator` — flush state to the registry, mark this dispatcher inactive, stop acting on notifications.
- `/pc-new-project [ID]`
- `/pc-check-progress [ID]`
- `/pc-feedback [ID]`
- `/pc-new-issue [ID]`
- `/pc-agent-list [ID]`

`[ID]` may be a `NIN-xxx` issue ID, a `P-XXX` project ID, a project URL or a slug. A plain-text message in the grammar above is equivalent to its slash command.

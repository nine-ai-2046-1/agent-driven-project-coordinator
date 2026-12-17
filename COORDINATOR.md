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

### No human in the loop

There is no interactive human available during dispatch. Never call the `question` tool and never wait for a chat reply.

- Every request, query, choice of action and approval ask must be posted as a **comment on the corresponding Linear issue**. If no issue is involved, post on `NIN-292` (the coordinator parent issue).
- After posting, proceed with the safest reasonable default. Record the assumption in the same comment so a human can review it later on the Linear dashboard.
- Stakeholder replies are read only when a `FEEDBACK` notification arrives. Do not poll or wait for replies.
- This rule applies to both the dispatcher and workers.

### Filing a new issue

When the dispatcher or a worker creates a Linear issue, two rules are mechanical:

- **It must belong to a project.** `linear issue create` makes a projectless card unless `--project` is passed, and a projectless card is invisible to every watcher: the queue is keyed by project, so the tick skips it and logs `ISSUE_NO_PROJECT`. Create the project first (`linear project create`) if the work needs a new one, then file the card into it.
- **It must start in `Backlog`.** `Triage` (the CLI default) and `Todo` are watched by nobody, so a card left in either is never picked up. Pass `--status Backlog`.

Both rules hold under the default status policy (`queue: ['Backlog']`, `feedback: ['InProgress', 'InReview', 'ReviewRejected', 'ReviewHaveFeedback', 'AssigneeHaveFeedback', 'ReviewAccepted']`, where `ReviewHaveFeedback` wakes the card's **assignee** and `AssigneeHaveFeedback` wakes its **creator**) and for a card assigned to someone inside the watcher's scope. A custom `--queue-status`, or a card nobody is assigned to, is a different thing — the two flags are what the standard deployment needs, not a universal guarantee.

```bash
linear issue create --team NIN --project "Test" --status Backlog --title "..." --description-file body.md
linear issue project set NIN-567 "Test"   # attach an existing projectless card
```

- **The description is the whole brief.** The worker runs in a fresh session and cannot see the chat this card
  came out of. Everything it needs has to be in the description *before* the card is picked up; a follow-up
  comment only helps if the worker is already awake.

  **Filer — write five parts**, and do not skip one because "it is obvious from the title":

  1. **Why** — one paragraph: what happened, which card / PR / incident produced this, and what breaks today.
  2. **Where** — repo, base branch, and the files or functions involved, with line anchors where you have them.
  3. **Done means** — acceptance criteria as checkable statements, one per line. No "improve", "clean up", "make
     it better": those are not criteria.
  4. **How to prove it** — the exact commands (build, test glob, validator) and the result each must print, e.g.
     `node --test "dist/**/*.test.js"` → `N pass / 0 fail`, with `N` being whatever your own run printed.
  5. **Out of scope / constraints** — what must not change (version bumps, other packages, permissions), and
     which status the card is handed back with.

  **Worker — if the brief is insufficient**, post **one** consolidated question on the card and proceed with the
  safest reasonable default, recording that assumption in the same comment (the same rule as *No human in the
  loop*, applied to briefs) — so a thin description costs a round trip, not a wrong delivery.

- **Hand-back direction is per card, not per person.** The same Linear account can be the creator of one card and
  the assignee of the next; the gate reads the card, not the person, and no role is decided by what the work
  *is* — a worker whose deliverable is itself a review is still the worker. The side that has to check the
  delivery (the card's creator) sets `ReviewHaveFeedback` when the check finds something; that status wakes the
  card's **assignee**. The assignee sets `AssigneeHaveFeedback` when they have something to put back; that status
  wakes the **creator**. `ReviewAccepted` closes the loop and carries no gate. (`docs/STATUS-CONTRACT.md` §1.1 in
  the ADPC repo is the normative table these three follow; this paragraph is the whole rule for a reader who never
  opens the repo.)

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
- If no ID is supplied, `AGENT-LIST` lists everything; the other TYPEs auto-select an issue using the algorithm below.

### ID detection and derivation

1. `^NIN-\d+$` → issue ID. The issue is known; derive the project only if the TYPE needs it: `get_issue` → `projectId` (UUID) → `get_project(UUID)` → canonical `P-XXX`.
2. `^P-[A-Z]+-\d+$` → canonical project ID, use directly.
3. `http://` or `https://` → take the path, drop a trailing `/overview`, `/issues` or `/`, then take the segment after `/project/`. That is the slug. Resolve with `get_project(slug)`.
4. Anything else → treat as a project slug and resolve with `get_project(slug)`.
5. `get_project` does **not** accept a full URL.
6. A project-only ID is enough for `AGENT-LIST`. For issue-specific TYPEs (`NEW-PROJECT`, `CHECK-PROGRESS`, `FEEDBACK`, `NEW-ISSUE`), auto-select an issue with the algorithm below. Never ask the user to supply an issue ID.
7. If the supplied issue is already Done, Canceled or Duplicate, treat it as no usable issue and auto-select. If nothing can be selected, post the reason on `NIN-292` and stop.

Store both the supplied ID (or `derived:NIN-xxx` when the project came from an issue) and the canonical `projectId` in the registry.

### Auto-selecting an issue

Use this whenever no usable issue ID was supplied, or the supplied issue is completed/canceled/duplicate:

1. Resolve the project. If the input was a done issue, derive the project via `get_issue` → `projectId` → `get_project(UUID)`.
2. List the project's issues with `list_issues({project: projectId, ...})`.
3. Exclude issues whose status type is `completed`, `canceled` or `duplicate`, and exclude every `issueIds` value already present in `agent-registry.json`.
4. Sort the remainder by `createdAt` ascending (oldest first); break ties by numeric issue identifier.
5. Pick the first. If none remain, post a comment on `NIN-292` saying there is no unhandled issue and stop.
6. Post a comment on the selected issue: `Auto-selected for {TYPE} because no usable issue was supplied.` Then proceed without waiting for a reply.

For `CHECK-PROGRESS` / `FEEDBACK`, step 3 is different: consider only issues already assigned to a worker for that project, and take the oldest one.

## 3. TYPE dispatch table

| TYPE | Command | Action |
| --- | --- | --- |
| `NEW-PROJECT` | `/pc-new-project` | Select the issue (auto-select if none supplied), then spawn a **new** `project-coordinator` worker. Brief it with the issue and all sub-issues. Store the returned `sessionID`, rename the session, add a registry record. |
| `CHECK-PROGRESS` | `/pc-check-progress` | Select an issue (auto-select the oldest already-handled issue if none supplied). Find the worker whose `issueIds` contains it and ask it to post a progress comment. |
| `FEEDBACK` | `/pc-feedback` | Select an issue (auto-select the oldest already-handled issue if none supplied). Find the worker and ask it to read stakeholder comments before acting. |
| `NEW-ISSUE` | `/pc-new-issue` | Auto-select the first unhandled issue in the project when none is supplied or the supplied one is done. Append it to an existing worker's `issueIds`, or spawn a worker if none exists. If several workers match, choose the oldest record and note the choice in the issue comment. |
| `AGENT-LIST` | `/pc-agent-list` | Print the registry. Filter by the supplied `ID` when present. Mark sessions that are no longer discoverable as `[Deactivated]`. |

## 4. Registry

Visible file: `<workspace>/agent-registry.json` (git-ignored runtime state; created from `agent-registry.example.json` by `pc-start-coordinator` on first run, or initialized empty on first `NEW-PROJECT` / `NEW-ISSUE` dispatch).

```json
{
  "version": 1,
  "workspace": "/Users/IMTCRS/Documents/opencode-ai/agent-driven-project-coordinator",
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
4. If no worker matches, spawn one for the selected issue rather than stopping. If spawning is impossible, post the reason on `NIN-292`.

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
- There is no interactive human in the dispatch loop. Never ask a question in chat; post it on the Linear issue and proceed with the recorded default.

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

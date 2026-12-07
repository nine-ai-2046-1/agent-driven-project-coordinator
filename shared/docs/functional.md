# Functional documentation — Project Coordinator

## Purpose

Keep a main AI session usable over a long collaboration by moving implementation work into long-lived child sessions. The main session only receives notifications and routes them.

## Actors

| Actor | Runs where | Responsibility |
| --- | --- | --- |
| Dispatcher | Main session | Parse, resolve, route, update registry, acknowledge |
| Worker (`project-coordinator`) | Child session | Implement Linear issues and sub-issues inside cloned repos |

## Functions

### F1 — Receive a notification

Accept either a plain-text message or a slash command with the same grammar:

```
{TYPE} [ID]
```

One ID is enough. `NIN-xxx` is detected as an issue ID and the project is derived with `get_issue` → `projectId` → `get_project`. `P-XXX`, a project URL or a slug is detected as a project ref. Two IDs are still accepted.

### F2 — Spawn a worker (NEW-PROJECT)

Creates a new child session with the `project-coordinator` agent, briefs it with the issue and all sub-issues, stores the session ID and renames the session for discoverability. One project may have several workers for different issues.

### F3 — Follow up on a worker

`CHECK-PROGRESS` asks the worker to post progress to Linear. `FEEDBACK` asks it to read stakeholder comments before acting; a comment only becomes `FEEDBACK` on a status that means "this card is being worked" (`InProgress`, `InReview`, `ReviewRejected`) — on `ReadyForReview` a comment is a note to humans, so `LGTM` never starts a run, and the human moves the card back to `InProgress` to turn the note into work. `REVISION` is raised when a card enters a rejected status and asks the worker to rework it against that rejection comment. `NEW-ISSUE` auto-selects the first unhandled issue when none is supplied (or the supplied one is done), appends it to an existing worker, or spawns one if none exists. There is no interactive human in the loop: all questions and approval asks are posted as Linear comments and the agent proceeds with a recorded default.

### F4 — Report workers (AGENT-LIST)

Lists session IDs, project and issue references, status and last update. Optional project and issue filters. Sessions that can no longer be found are marked `[Deactivated]`.

### F5 — Persist state

`agent-registry.json` in the workspace root is visible and human-checkable. It stores both the original project reference and the resolved canonical ID.

## Non-goals

See `known-gaps.md` for the observed limits of the watcher's status and ordering semantics (which Linear states
it can see, FIFO-only ordering, no `blockedBy` awareness, and the queue's non-cancellable snapshot).

- The dispatcher never implements project work.
- Workers never edit the dispatcher's registry or protocol files.
- Workers do not spawn further sub-agents (nesting depth is 1).
- Project documentation is not hard-coded; the issue decides what to produce.

## F-lifecycle — exactly one poller per project state file

Upgrading the payload does not migrate a running watcher, so the lifecycle commands own that job: `watcher start`
terminates any live process the record still points at before spawning, and both start and stop sweep engines that
write this project's state file without being the recorded watcher. Outcome: after any upgrade sequence the project has
one engine writing `linear-watcher-state.json`, and `lastSweep` shows what was reconciled.

### F-scope: watcher commands address a project, not a directory (0.1.7)

`watcher start|stop|status|restart` accept `--project-dir <dir>`; `stop|status` accept `--all`. A cwd with no record yields exit 4 plus `known[]` candidates instead of a silent `missing`. `watcher sweep [--kill]` reports every engine on the machine (pid, version parsed from the payload path, state path) and terminates only engines bound to a recorded project's state path.

# User documentation — Project Coordinator

## Start a coordinator session

In a fresh session:

```
/pc-start-coordinator
```

The session is now a dispatcher. You can still chat normally; ordinary conversation is not treated as a notification.

## Send a notification

Plain text:

```
NEW-PROJECT NIN-123
```

Or the equivalent command:

```
/pc-new-project NIN-123
```

Both forms use whitespace only — no ` - ` separators. A `P-XXX` project ID, URL or slug can be used instead; project-only input auto-selects the oldest unhandled issue. No human needs to be present: the agent posts questions and approval requests as Linear comments and continues with a recorded default.

| You want to... | Send |
| --- | --- |
| Start work on an issue and its sub-issues | `NEW-PROJECT <project-ref> <issue-id>` |
| Ask for a progress update | `CHECK-PROGRESS <project-ref> <issue-id>` |
| Pass stakeholder feedback | `FEEDBACK <project-ref> <issue-id>` |
| Reject a delivery and ask for rework | `REVISION <project-ref> <issue-id>` (also fired automatically when the card enters `ReviewRejected`) |
| Add an issue to an existing project | `NEW-ISSUE <project-ref> <issue-id>` |
| See all workers | `AGENT-LIST` or `/pc-agent-list` |
| See workers for one project | `AGENT-LIST <project-ref>` |
| See the worker for one issue | `AGENT-LIST <project-ref> <issue-id>` |

`<id>` is either the `NIN-xxx` issue ID or the `P-XXX` project ID (a Linear link or slug also works). `AGENT-LIST` can be used with no ID at all.

## Driving a worker from Linear status alone

The two hand moves a PM actually makes, both supported:

| What you do in Linear | What the worker gets |
| --- | --- |
| On `ReadyForReview`, describe what is wrong, then drag the card to `InProgress` | one `FEEDBACK <id>` — the lazy path |
| On `ReadyForReview`, drag the card to `ReviewRejected` (comment optional) | one `REVISION <id>` — the formal path |

A comment left on `ReadyForReview` without moving the card is a note to humans and does not start a run, so
`LGTM` and "睇過 OK" are safe to type.

**The reviewer must be a different Linear account from the watcher.** A comment whose author is the account the
watcher authenticates as is treated as the worker's own note and is never an instruction (`author.id === viewer.id`).
That is deliberate — it is what stops a worker's own delivery comment from re-triggering itself — and the operating
model is one account per agent: the coordinator/worker accounts drive work, a separate human account reviews it. If a
PM comments using the watcher's own account, the card will look untouched.

## Global ADPC entrypoint

Install and configure detected agents from the public bootstrap and `adpc setup` described in `docs/SETUP.md`. Then run the Linear watcher from the project directory:

```sh
adpc watcher start --every 5m
adpc watcher status --json
adpc watchers list --json
adpc watcher stop
```

The default display timezone is fixed UTC+8; stored timestamps remain UTC. On recurrent watcher ticks, the configured monitor issue for the current Linear viewer becomes `Agent-working` when this project is active/has newly routed work, otherwise `Agent-idle`. One-shot watcher runs do not publish monitor state. Repeated start for one project reuses the verified process. Different project directories have independent processes, logs, locks, and state.

Recurring mode waits a full interval after each completed poll and uses an exclusive project-local lock, so two checks cannot overlap. `adpc pc-start-coordinator opencode` and `adpc pc-stop-coordinator opencode` delegate to the same watcher lifecycle rather than launching another process. A new assigned Backlog item is queued while the matching project has an active worker, then delivered once capacity opens. Exact comments `[CHECK-PROGRESS]` and `[CHECK-AGENTS]` produce progress and agent-list notifications; any other latest external comment produces feedback. These issue-level notifications are still delivered while new work is gated.

## Reading AGENT-LIST

```text
| Project | Issues | Session ID | Status | Updated |
| P-NIN-22 | NIN-123 | ses_... | active | 2026-12-02T03:00Z |
```

`[Deactivated]` means the session could not be found or the registry marks it inactive.

## Talking to a worker directly

Each worker is a real session. Open `/sessions` in the OpenCode TUI (Ctrl+A to include all projects) and look for the title `[{projectId}] {issueId} — NEW-PROJECT`. You can also just send a follow-up to the dispatcher; it resumes the same session via the stored session ID.

## Stop

```
/pc-stop-coordinator
```

Worker sessions are left running; only this dispatcher stops.

## Upgrading a machine that already runs a watcher

`adpc upgrade` swaps the payload pointer; it does not touch the running process. Do not expect a bare upgrade to move
the watcher to the new version, and never run `adpc watcher start` straight after an upgrade on a machine whose record
might be out of date — as of 0.1.6 that is safe (it terminates the stale process first, and refuses rather than
doubling up), but `restart` is still the shortest correct path:

```
adpc upgrade --payload <dir>
adpc watcher restart --every 5m
adpc watcher status --json     # adpcVersion must equal `adpc version --json`
pgrep -af "linear-watcher/dist/cli.js"   # exactly one engine, never two
```

If `restart` reports `ownership cannot be verified`, the record predates the ownership file: `kill -TERM <pid>` the old
engine, run `adpc watcher stop` to close the record out, then `start`. `lastSweep.pids` on the manifest tells you what
the last start/stop cleaned up.

## Stop a watcher from anywhere (0.1.7)

`adpc watcher stop` used to depend on your current directory. If you were not standing in the project, it answered "missing" and left the poller running.

```sh
adpc watcher stop --project-dir ~/projects/managed   # name the project
adpc watcher stop --all                              # every live watcher on this machine
adpc watcher status --json                           # see known[] when cwd has no record
adpc watcher sweep                                   # report engines: pid, version, state path
adpc watcher sweep --kill                            # terminate engines of recorded projects
```

A `stop` that cannot identify the project exits 4 and lists what *is* recorded — it no longer looks like a success.

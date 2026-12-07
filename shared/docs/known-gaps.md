# Known gaps — Linear watcher dispatch semantics

Written 2026-12-05 against `main` @ `6178637` (release-on-exit, `stable/v3`). These are **observed, reproducible
limitations**, not bugs with a pending fix.

> **2026-12-07 — G1 and G3 are closed in `0.1.4`.** The poll now reads the project once with no `--status` filter and
> partitions the result through a configurable status policy (`queue` / `feedback` / `revision`), so a human
> `ReviewRejected` is a dispatchable instruction and a card that returns to `Backlog` is queued again. The entries
> below are kept as written because they document *why* the old shape existed; see `## Closed in 0.1.4` at the end for
> the new semantics. Each entry records what the code actually does, what it costs an
operator, the workaround that works today, and the cheapest candidate fix if we ever want to close it.

Scope: `integrations/linear-watcher` — the poll loop (`watcher.ts`), candidate selection (`dispatch.ts`) and the
Linear read layer (`linear.ts`).

## G1 — The watcher only sees two states: `Backlog` and `InProgress` (closed in 0.1.4)

`getAssignedIssues()` issues exactly two `linear issue list` queries — `--status Backlog` and `--status
InProgress` — both scoped to `--assignee me --project <id>`. Nothing else is read.

| Issue state | Watcher reacts? |
| --- | --- |
| `Backlog` (assigned to the configured viewer, non-monitor card) | yes — queued, dispatched as `NEW-ISSUE` |
| `InProgress` | only on a new comment by someone other than the viewer (`FEEDBACK` / `CHECK-PROGRESS` / `CHECK-AGENTS`) |
| `Todo` | no — invisible |
| `ReadyForReview` / `InReview` | no — invisible |
| `Done`, `Canceled`, `Duplicate` | no — invisible |

**Cost.** `shared/agents/project-coordinator.md` instructs every worker to end at `ReadyForReview` (never `Done`,
because only an independent verifier may accept). So *every* finished card automatically leaves the watcher's
field of view. Observed on NIN-397 and NIN-399: the run ended, the card sat at `ReadyForReview`, and nothing
watched it again — not a watcher crash, just a state the watcher cannot see.

**Workaround.** A human accepts and moves the card to `Done`. Anything else needs a new comment on an
`InProgress` card.

**Candidate fix.** A second, non-dispatch read of `ReadyForReview` cards that only nudges (comment on the card
or a monitor line) and never dispatches work. Risk is low; the value is "no silent dead ends", not throughput.

## G2 — No dependency awareness: ordering is FIFO by creation time

`compareIssues()` sorts on `createdAt`, then the numeric suffix of the identifier, then the identifier string. The
queue is drained one entry per tick (`nextNewIssueDispatch()` returns `queue[0]`), and a poll dispatches only
when no registry claim is fresh.

There is **no** read of Linear's `blockedBy` / `relatesTo` relations, **no** `priority`, **no** `dueDate`, and
**no** "wait until issue A is Done" gate. Consequently:

- If B is `blockedBy` A and both are `Backlog` + assigned to the viewer, both are queued. If B was created first,
  **B is dispatched first** and the dependency is violated.
- Sub-issues are the only ordering the system understands, and it understands them inside a *worker run*
  (`project-coordinator` reads the parent plus every sub-issue and works them oldest-first). That is one run per
  parent, not a cross-issue scheduler.
- A dependency cycle (A blocks B, B blocks A) is simply not detected — both run.

**Workaround (works today, zero code).** Keep dependent cards out of the watcher's field of view until the
blocker is accepted: leave B in `Todo`, or do not assign B to the watcher's Linear viewer. Move B to `Backlog`
and assign it only after A is `Done`. The watcher picks it up on the next tick (≤ 5 min with the default
`--interval`).

**Why we did not build the gate now.** A "wait for the blocker" gate inside the poll is a new starvation vector
of exactly the class NIN-389 fixed: a relation that is never cleared (`Done` is human-set) would park the
queue forever, and a blocking signal must fail open. A *skip* filter is much cheaper than a *wait* gate —
see G4.

## G3 — Once queued, an issue cannot be cancelled by changing its state (closed in 0.1.4)

`queueNewIssues()` only ever appends identifiers; `nextNewIssueDispatch()` never re-reads the issue's current
state. So the queue is built from a snapshot and drained later:

- Set a queued issue to `Todo`, `Done` or `Canceled` while the project is busy and it is **still dispatched**
  when the claim frees up.
- Once dispatched, the identifier is appended to `dispatchedNewIssues` and is **never dispatched again** — even
  if the card is reopened and reassigned. A re-run needs a new card.
- The dispatch message is `NEW-ISSUE <projectId>` — no issue identifier. The worker is expected to find the
  work itself, so if it picks a *different* card than `queue[0]`, the queued identifier is still marked
  dispatched and silently consumed.

**Workaround.** To cancel: `adpc watcher stop`, or let the run finish. To re-run: open a new card.

**Candidate fix (cheap).** Prune `pendingNewIssues` against the live `Backlog` list every tick — the poll already
fetched that list, so the check is free — and key `dispatchedNewIssues` on `identifier + updatedAt` instead of the
bare identifier so an edited/reopened card can be dispatched again. ~10 lines plus tests.

## G4 — Queue throughput is one issue per tick, serially

One card per poll, and a card only frees the slot when its `opencode run` exits (the claim release). A tick costs
a full round of Linear reads, so N queued cards ≈ N × (run time + up to one interval of phase).

There is no concurrency, no priority override and no way to jump the queue.

**Workaround.** Feed the queue one card at a time; a genuinely urgent card means stopping the watcher, running it,
then starting again.

## G5 — A new comment is the only follow-up channel on `InProgress`

`commentDispatch()` treats the latest non-viewer comment as a control dispatch, with the whole body mapped to
`FEEDBACK` unless it is exactly `[CHECK-PROGRESS]` / `[CHECK-AGENTS]`. There is no "is the work actually
progressing" signal beyond the monitor's `STALE_WORKING_ALERT` warning.

**Workaround.** Post `[CHECK-PROGRESS]` on the card; the warning threshold is 10 minutes
(`DEFAULT_STALE_WARN_MS`) and advisory only — it never changes a registry state.

## Verdict — what we decided *not* to build, and why

**Cross-issue dependencies are not a watcher concern. Do not build a "wait for the blocker" gate.**

- The release condition for such a gate would be `Done`, and `Done` is human-set by design (a worker may only
  reach `ReadyForReview`). An automatic gate therefore waits on a signal that may never arrive, which is
  starvation of exactly the class NIN-389 fixed. Any blocking signal in a poll loop must fail open; a *gate*
  cannot, so we do not add one.
- Ordering is already the dispatching agent's job in practice: the dispatch message is `NEW-ISSUE <projectId>`
  — **no issue identifier** — so the worker scans `Backlog` and chooses the card itself. Prompt discipline
  ("read `blockedBy` first; if blocked, comment `BLOCKED: <id>` and take the next card; never report a blocked
  card as done") covers the requirement with no code.
- **But prompt-only has a real trap:** the watcher marks `queue[0]` as dispatched after the run regardless of
  which card the agent actually worked on (G3). So if the worker skips `queue[0]`, that identifier is burned
  silently and never dispatched again. A prompt-level skip is therefore only safe once G3 is fixed.
- Human gate that works today: keep dependent cards in `Todo` (or unassigned), move the blocker to `Done`, then
  set the dependent card to `Backlog` and assign the watcher's viewer. Next tick picks it up.

**What is worth doing first: G3, not G2.** G3 is ~10 lines on data the poll has already fetched (prune
`pendingNewIssues` against the live `Backlog` list, key `dispatchedNewIssues` on `identifier + updatedAt`), and
it removes the "cancel does not cancel / re-run is impossible / skip burns the card" footgun. G2's *skip* filter
is a reasonable follow-up on top of that; the *wait* gate is not.

**Ordering / priority / concurrency in the watcher: out of scope.** Adding them reopens the single-claim model
that keeps dispatch safe, and there is no evidence yet that the queue depth justifies the risk. Serial,
FIFO, one at a time is the accepted behaviour for now.

## If any of this is to be closed

Order by risk, cheapest first:

1. **G3 prune** — free (data already fetched), removes a real footgun. Low risk.
2. **G1 `ReadyForReview` visibility** — read-only pass, nudge only. Low risk.
3. **G2 dependency *skip*** — only for candidate cards, never block the queue; log `BLOCKED_SKIPPED` and take
   the next entry. ~40–60 lines plus tests. Medium risk: one extra relation read per candidate per tick, and the
   failure mode is "a card never runs", which is visible in the log.
4. **G4 concurrency** — out of scope; it reopens the single-claim model.

Everything above is deliberately not implemented: the operating rule for this project is "use it first, optimise
to the backlog", and each item is tracked as a Linear card rather than silently absorbed into a branch.

## Closed in 0.1.4 — the status policy that replaced G1 and G3

One `linear issue list` call per tick, no `--status` filter, then a partition by name:

| Status (default) | Meaning | Dispatch |
| --- | --- | --- |
| `Backlog` | queued work | `NEW-ISSUE <projectId>` once per *entry*; entering the status again re-queues |
| `InProgress` | work in flight, or a comment on work in flight | `FEEDBACK <id>` on a new non-viewer comment |
| `InReview` | work in flight, mid-review | `FEEDBACK <id>` on a new non-viewer comment |
| `ReadyForReview` | finished, sitting in the reviewer's reading zone | **nothing.** A comment there is a note to humans (`LGTM`), not an instruction — see 0.1.5 |
| `ReviewRejected` | a human rejected the delivery | `REVISION <id>` on entry (comment optional), then `FEEDBACK` for later comments |
| `Done`, `Canceled`, `Duplicate`, `Todo`, `Triage`, anything else | not the watcher's business | nothing; a comment there is inert |

All three name lists are overridable (`--queue-status`, `--feedback-status`, `--revision-status`, comma separated), so a
renamed workflow is a config change. `backlogDispatched` replaces the old append-only `dispatchedNewIssues` as the
queue gate (the array stays as the audit trail), `pendingNewIssues` is rebuilt from the live snapshot every tick, and
`lastSeenStatus` is what makes "entered `ReviewRejected`" a one-shot event. An install upgraded from `0.1.3` seeds the
new gate from the old audit trail on its first tick, so an upgrade does not re-run the whole Backlog.

## Changed in 0.1.5 — `ReadyForReview` is a reading zone, not an inbox

0.1.4 accepted a human comment on `ReadyForReview` as `FEEDBACK` immediately. In practice the reviewer types "LGTM",
"睇過 OK", "等我睇下" there, and 0.1.4 spun the worker up for every one of those notes. `ReadyForReview` is now out of
`feedback`: the **status move** is the instruction, not the comment.

The PM path is unchanged and is the path to keep using:

| What a human does | Result |
| --- | --- |
| Comment on `ReadyForReview`, then drag to `InProgress` | one `FEEDBACK <id>` (the lazy path) |
| Comment on `ReadyForReview` and stop there | nothing — the note waits, and is delivered on the flip |
| Drag to `ReviewRejected` | `REVISION <id>` on entry, comment read as the brief (the formal path) |
| Comment on `InProgress` / `InReview` / `ReviewRejected` | one `FEEDBACK <id>` (unchanged) |
| Comment on `ReadyForReview` that is actually `LGTM` | nothing (this is the fix) |

## Operating rule adopted in 0.1.5 — one Linear account per agent

`commentDispatch` ignores any comment whose author is the account the watcher is authenticated as. That single rule
does two jobs: it stops a worker's own delivery note from re-triggering itself, and it means the reviewer has to be a
different identity.

Adopted as the operating model rather than adding a `--allow-self-comment` switch:

| Who | Linear account |
| --- | --- |
| Coordinator / worker on VM2 | 深圳OC同學 |
| Coordinator / worker on VM3 | 睇圖同學 |
| Tooling and human review (the agent writing this) | 深圳豆包同學 |

So a review is always written by an account the target watcher does not own, and no self-comment exception is needed.
If a deployment ever has only one account, the alternative is the `--feedback-status` override plus a second account —
not weakening the self-note rule.

## Closed in 0.1.6 (NIN-438) — one state file, one poller

`adpc upgrade` never touched a running watcher: `install()` only repoints `current.json`, and a spawned child keeps
its absolute `enginePath`. So after an upgrade the old engine is still polling, and `watcher start` had two ways to
make that worse:

| Manifest state at `watcher start` | Before 0.1.6 | Now |
| --- | --- | --- |
| `running` and provably owned | `changed:false` (correct: nothing starts) | unchanged |
| `stale` / `failed` / `stopped` while the process is alive and owned | `markDead()` wrote the record and spawned a **second** poller next to the live one | the live process is SIGTERMed first; if it survives, start refuses |
| no record at all (a pre-manifest 0.1.0/0.1.1 poller) | untracked forever: `stop` could only signal the pid it recorded | start and stop both sweep it |

The sweep matches an engine by **two** facts together: the `linear-watcher/dist/cli.js` marker *and* this project's own
`--state-path`. That precision is deliberate — the agent monitor runs a different state path, and a shell that merely
mentions the marker in its argv has no `--state-path`, so neither is ever signalled.

Evidence, same fixture both sides, `ps` counting done independently of either build:

| Scenario | 0.1.5 | 0.1.6 |
| --- | --- | --- |
| pre-manifest poller: pollers after `watcher start` | 2 | 1 |
| pre-manifest poller: pollers left after `watcher stop` | 1 | 0 |
| stale record over a live poller: pollers after `start` | 2 | 1 |
| stale record over a live poller: pollers after `stop` | 1 | 0 |

Reproduce: `node packages/adpc/scripts/ab-orphan-sweep.mjs --old <0.1.5 dist> --new ./dist`.

Same scenario re-run on a real Linux guest (ext4, exact same fixture, both CLIs
invoked through `node <payload>/dist/cli.js`, an orphaned engine spawned from the
0.1.3 payload in both columns):

| Situation | 0.1.3 | 0.1.6 |
| --- | --- | --- |
| orphan engine alive before `watcher start` | 1 | 1 |
| engine processes after `watcher start` | 3 | 2 |
| engine processes after `watcher stop` | 1 | 0 |

The count is of `linear-watcher/dist/cli.js` processes bound to that project's
`--state-path`. 0.1.6 legitimately holds two (the `watcher-child` supervisor plus
the engine it re-execs); 0.1.3 held three because the orphan never died. After
`stop` 0.1.3 still left the orphan polling the same state file — which is the bug.

`lastSweep` on the manifest records which pids a start or stop cleared, so the reconciliation is auditable after the fact.

## Closed in 0.1.7 (NIN-439) — the project is addressed, not guessed from cwd

`watcher stop` / `status` derived the project key from `process.cwd()` only. Run from anywhere else — `$HOME`, a sibling repo, a launchd unit — and it either answered `"status":"missing"` with exit 0 (`status`) or threw a bare `no watcher is recorded for this project` (`stop`), while a poller kept dispatching. `stop --force` could not help, because the record was never found.

0.1.7 adds an explicit scope:

| Flag | Meaning |
| --- | --- |
| `--project-dir <dir>` | address that project regardless of cwd (start/stop/status/restart) |
| `--all` | every live record on this machine (stop/status) |
| `--kill` | `watcher sweep` may terminate engines (report-only without it) |

When the cwd has no record but the machine has records, the command now lists the candidates and exits **4 (NOT_FOUND)** instead of reporting success. `status` also returns `known[]`, so a caller can tell "nothing is running" from "I was looking at the wrong directory".

Same fixture, old 0.1.6 vs new 0.1.7, `stop`/`status` run from a foreign cwd while a healthy poller is alive in the project:

| Behaviour | 0.1.6 | 0.1.7 |
| --- | --- | --- |
| `status` from foreign cwd: exit code | 0 | 4 |
| `status` from foreign cwd: reported | `missing` | `missing` + 1 candidate |
| `stop` from foreign cwd: exit code | 1 (bare error) | 4 + hint + candidates |
| pollers left by foreign `stop` | 1 | 1 (nothing killed blindly) |
| `stop --project-dir <dir>` exit / pollers left | 1 / 1 (flag unknown) | 0 / **0** |
| `sweep --json` engines listed | unsupported | 1 (pid, version, recorded) |
| `stop --all` stopped / pollers left | unsupported / 1 | 1 / **0** |

Reproduce: `node packages/adpc/scripts/ab-watcher-scope.mjs --old <0.1.6 dist> --new ./dist`.

Sweep deliberately kills only engines whose `--state-path` belongs to a **recorded** project. An unrecorded engine is listed for a human to name (`stop --project-dir`), because guessing there is how an agent monitor gets killed by mistake.

`adpc upgrade` now also reports `staleEngines` when an engine still runs an older payload, so the upgrade itself says what it left behind.

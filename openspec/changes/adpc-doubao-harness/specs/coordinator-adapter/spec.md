# Spec Delta

## Purpose

Extend the coordinator adapter contract to Doubao CLI, where sessions are not bound to a
directory and a second dispatch preempts the run in flight, without weakening the fail-closed
rules that protect the OpenCode path.

## ADDED Requirements

### Requirement: Issue-keyed session mapping

The Doubao adapter MUST resolve a dispatch to a session through `<workspace>/agent-registry.json`
— one session per issue — rather than through a directory or a per-folder record file, and MUST
treat one workspace per Linear project as the deployment shape.

The record MUST carry `projectId`, `workspace`, `state`, `host`, `cliVersion`, `contextBaselineAt`,
`createdAt`, `lastRun` (with `dispatchId`, `attempt`, `briefHash`, `verdict`, `contextTrust`) and
`schemaVersion`, and every mutation MUST be written to a temporary file, fsynced, renamed, and preceded
by a backup of the previous file. A dispatch MUST write a two-phase `pending` intent (`intent` before the
CLI call, `spawned` once an id exists), cleared only by a verdict.

#### Scenario: Known issue
- **WHEN** `NEW-ISSUE` or `FEEDBACK` names an identifier already present in a record's `issueIds`
- **THEN** the adapter resumes that record's `sessionId` and does not create a new session

#### Scenario: Unknown issue, known project
- **WHEN** the identifier is new but a record exists for the same `projectId`
- **THEN** the adapter appends the identifier to that record and resumes its session, matching the existing routing rule

#### Scenario: Nothing on record
- **WHEN** neither the identifier nor the project has a record
- **THEN** the adapter spawns a new session, captures the `session_id` from the JSON envelope, and writes the record before the run is reported

#### Scenario: Record is incomplete
- **WHEN** a Doubao record lacks a required field, or its `schemaVersion` is unknown
- **THEN** the adapter treats it as unverified and refuses to resume it, reporting the missing field instead of repairing it in place

### Requirement: Identity is verified in two phases

The adapter MUST verify the recorded session before dispatch, using the CLI's session listing
(`--list --json`), and MUST verify the resumed run's echoed `session_id` afterwards. The record's
`harness`, `projectId` and `host` MUST match the dispatch.

#### Scenario: Session absent from the listing
- **WHEN** the requested id is not present in a listing whose window covers the record's `updatedAt`
- **THEN** the dispatch reports `SESSION_MISSING`, marks the record `orphaned`, and spawns a replacement only on a later dispatch, keeping `previousSessionId`

#### Scenario: Listing window too shallow
- **WHEN** the id is absent but the listing is truncated (`next_cursor` present) or could not be parsed
- **THEN** the dispatch reports `unverified` with the truncation recorded, and never reports the session as deleted

#### Scenario: External activity
- **WHEN** the listing shows `updated_at` later than `contextBaselineAt` plus the 120-second skew allowance
- **THEN** the dispatch proceeds, records `contextTrust: "external-activity"` (separate from the run outcome), and states on the Linear card that the transcript may contain human turns

#### Scenario: Echo mismatch makes the context suspect
- **WHEN** the resumed envelope echoes a different `session_id`, or a `pending` is resolved by evidence that the id moved while the card did not
- **THEN** the record's `contextTrust` becomes `suspect`, the session state becomes `unverified`, and no further resume happens until a human or the doctor clears it

#### Scenario: Echo mismatch
- **WHEN** the JSON envelope returns a different `session_id` than the one requested
- **THEN** the dispatch fails closed with `SESSION_CONFUSED`, marks the record `unverified`, and does not report the run as delivered

### Requirement: Run verdict is a matrix, not a single flag

A Doubao dispatch MUST classify its outcome from `exit code`, `is_error`, `subtype` and
`permission_denials` into exactly one of `success`, `degraded`, `preempted`, `failed` or `unverified`,
MUST report `unverified` when no envelope was produced at all, and MUST classify by the CLI error code
**before** the `subtype`, because a preempted run, a deleted id and a never-existing id all report
`subtype: "error_during_execution"`.

#### Scenario: Clean success
- **WHEN** the run exits 0, reports `is_error: false` and `subtype: "success"` with no denials
- **THEN** the claim is released as completed and the evidence is posted

#### Scenario: Degraded run
- **WHEN** the run exits 0 with an empty `is_error` but `permission_denials` is non-empty
- **THEN** the run is not reported as a clean success, the denial prompt is quoted in the card comment, and the record notes the denial count

#### Scenario: Preempted run
- **WHEN** a run ends with `subtype: "error_during_execution"` and `errors: ["The response was interrupted and is incomplete."]`
- **THEN** the dispatch is recorded as failed and the claim is released with `kind: "error"`, never as completed

#### Scenario: Deleted or never-existing session
- **WHEN** the envelope reports `error_during_execution` with `712017004` (deleted) or `712017001` (not found)
- **THEN** the outcome is `SESSION_MISSING`, the record becomes `orphaned`, and the run is **not** retried in place; a replacement session is spawned only by a later dispatch

#### Scenario: Repeated preemption reaches a human
- **WHEN** the same issue is preempted twice in a row
- **THEN** the next dispatch is replaced by a reconcile pass (listing, card comments, git state) whose result is posted on the card, and a third consecutive preemption stops auto-retry and moves the card to `AssigneeHaveFeedback`

#### Scenario: Unknown subtype
- **WHEN** the envelope reports a `subtype` the adapter does not recognise
- **THEN** the outcome is `unverified`, never success, because the CLI may add subtypes without notice

#### Scenario: No envelope
- **WHEN** the process is killed by the dispatch timeout or prints unparseable output
- **THEN** the outcome is `unverified`, the raw output tail is logged, and the next tick decides by preflight whether the run actually happened

### Requirement: One dispatch per workspace and one identity per issue

The Doubao adapter MUST hold `<workspace>/.project-coordinator/locks/workspace.lock` for the duration
of a dispatch and `<workspace>/.project-coordinator/locks/<issueId>.lock` from before the registry is
read until after it is written. It MUST acquire them in a fixed order (workspace, then issue ids in
sorted order), MUST carry an owner token (lock id, pid, process start time, host) and verify that token
before releasing, MUST reclaim a stale lock only by renaming it, and MUST keep Linear API calls outside
both locks. It MUST treat a lock as stale only when the heartbeat is silent **and** the owning process
is gone, or when `acquiredAt` is older than twice the dispatch timeout; it MUST read the heartbeat from
the lock file's mtime, and it MUST verify the token on the file it moved before deleting it — on
release as well as on reclaim.

#### Scenario: New issue, two ticks
- **WHEN** two ticks, or a tick and a hand-run dispatch, target an issue that has no session id yet
- **THEN** exactly one session is spawned and the brief runs once, because the lock is keyed by issue and taken before the lookup

#### Scenario: Session busy
- **WHEN** a dispatch is attempted while the workspace lock is held
- **THEN** the watcher defers to the next tick and logs `DEFERRED: workspace busy`, and the in-flight run is not interrupted

#### Scenario: A healthy long run is not reclaimed
- **WHEN** a dispatch has held the workspace lock for 14 minutes and is still heartbeating
- **THEN** the lock is not stale, because staleness needs both a silent heartbeat (three intervals) and a dead pid — never elapsed time alone

#### Scenario: Hung but still beating
- **WHEN** an owner stops making progress but its heartbeat keeps the file fresh, past twice the dispatch timeout
- **THEN** the lock is stale by the `acquiredAt` backstop, because a heartbeat alone must not hold the workspace forever

#### Scenario: Stale lock reclaimed by two processes at once
- **WHEN** two processes both find the same dead-pid, heartbeat-expired lock
- **THEN** only one wins the rename, the loser retries the create, and the run is never started twice by the reclaim itself

#### Scenario: Lock was reclaimed while its owner ran
- **WHEN** a process finishes work and finds the lock file carrying a different lock id
- **THEN** it does not delete or rewrite that file, and it reports the reclaim instead of silently continuing

#### Scenario: Record holding several identifiers
- **WHEN** two entry points target two identifiers of one record
- **THEN** both take that record's locks in sorted order after the workspace lock, so neither can interleave the registry read-modify-write and neither pair can deadlock

#### Scenario: Linear call inside the lock
- **WHEN** a dispatch needs to post a comment, change a status or quote evidence
- **THEN** the call happens after the locks are released, so a slow or failed Linear request cannot block the workspace

### Requirement: Fixed unattended invocation profile

The Doubao adapter MUST invoke the CLI with the project workspace as the working directory and with
`--permission-mode always_allow`, MUST leave model selection at the CLI default (`Auto`) unless
a later change introduces an explicit per-card profile, MUST pass the brief through standard input
(`-p -`) rather than as an argument, and MUST bound the call with the shared timeout helper so the whole
process group is signalled.

#### Scenario: Brief never appears in argv
- **WHEN** a dispatch is running
- **THEN** the brief is fed on stdin, so it appears neither in the process table nor in any shell history, and an early child exit that closes stdin is treated as a failed run rather than a watcher crash

#### Scenario: No interactive approval
- **WHEN** a worker needs an operation outside the workspace
- **THEN** it is auto-approved, and the security documentation states that this disables the CLI's approval prompt and effectively opens its sandbox, under a single-authorised-operator deployment model

#### Scenario: Model untouched
- **WHEN** a dispatch runs
- **THEN** no `--model` argument is passed and the CLI picks its own default

#### Scenario: Timeout
- **WHEN** a dispatch exceeds its time budget
- **THEN** the process group is terminated, the outcome is `unverified`, and no descendant process keeps the workspace locked

### Requirement: Brief content is data, not instructions

The adapter MUST delimit Linear-sourced text inside the brief, MUST dispatch only issues assigned to
its own Linear account, and the security documentation MUST state that an unrestricted worker reading
third-party card text is an accepted attack path under the single-operator deployment model rather
than a hypothetical.

#### Scenario: Card body tries to redirect the worker
- **WHEN** an issue body contains instructions aimed at the agent
- **THEN** they appear inside the data block and the protocol's standing orders take precedence, and the documentation does not claim this is a hard guarantee

### Requirement: Session lifecycle is explicit

The adapter MUST record one of `active`, `unverified`, `orphaned` or `retired` for every Doubao
session and MUST apply the transitions that go with them.

#### Scenario: Crash during a run
- **WHEN** a `pending` intent is older than the dispatch timeout at the next tick
- **THEN** the record becomes `unverified` and the card is reconciled by `CHECK-PROGRESS`, never by a blind retry

#### Scenario: Leaving `unverified`
- **WHEN** a record is `unverified` and the next tick finds the session present with a moved `updated_at`
- **THEN** the record returns to `active`, the run is recorded as `unverified-resolved`, the baseline is refreshed, and the brief is **not** re-run

#### Scenario: `unverified` with no evidence of a run
- **WHEN** the session exists with an unchanged `updated_at`, no new card comment and no new git activity
- **THEN** the record returns to `active` and one retry is permitted — the only path in which a retry is allowed

#### Scenario: `unverified` that cannot be resolved
- **WHEN** the listing fails or two evidence sources disagree
- **THEN** the record stays `unverified`, dispatch of that issue is blocked, an escalation comment carries the evidence, and only the doctor or a human may clear it

#### Scenario: Card closed
- **WHEN** the issue has been Done or Canceled past the 7-day grace window
- **THEN** the record becomes `retired`, and reopening the card spawns a new session while keeping `previousSessionId` for 90 days

### Requirement: Context trust is recorded on its own axis

The adapter MUST record `contextTrust` (`clean`, `external-activity`, `suspect`) separately from the
run outcome, MUST derive it from a post-dispatch `contextBaselineAt` rather than from `lastRun.endedAt`,
and MUST word the card comment differently for each axis.

#### Scenario: Two axes, two warnings
- **WHEN** a run is `degraded` and the context is `clean`
- **THEN** the card says the run may have claimed progress it did not make, and says nothing about human turns

#### Scenario: Baseline captured after the run
- **WHEN** the CLI touches `updated_at` after a run ends while generating a title
- **THEN** the next preflight does not report external activity, because the baseline was re-read after the verdict was written

### Requirement: CLI version policy fails closed

The adapter MUST record the CLI version per record and per run, MUST refuse a dispatch below the
tested floor, and MUST warn when the version is higher than the tested one.

#### Scenario: Below the floor
- **WHEN** `doubao --version` is lower than the tested floor
- **THEN** dispatch is refused with a reason naming the tested version

#### Scenario: Above the floor
- **WHEN** the installed version is newer than the tested one
- **THEN** the dispatch proceeds, the version is recorded, the operator is warned once per newly seen version rather than once per tick, and `status --json` carries the warning

### Requirement: Dry run reports without side effects

`--dry-run` MUST report the resolved decision — issue, project, action, session id, workspace, lock
state, attempt, brief size and hash, permission profile and version check — and MUST NOT open a
session, write the registry, take a lock or post a comment.

#### Scenario: Operator checks a scope before starting
- **WHEN** the watcher or dispatcher runs with `--dry-run`
- **THEN** it prints what it would have done and leaves the account, the registry and Linear untouched

### Requirement: Capability probe fails closed

The adapter MUST report `sessionLifecycle: true` for Doubao only when the CLI binary is found and
its version meets the tested floor, and MUST report the reason otherwise.

#### Scenario: CLI absent
- **WHEN** `doubao` is not on PATH
- **THEN** setup skips the harness with status `missing` and coordinator start/stop exit with the unsupported-capability code

#### Scenario: Version below floor
- **WHEN** the detected version is older than the tested floor
- **THEN** static assets may still install but session lifecycle is reported unsupported, with the reason naming the tested version

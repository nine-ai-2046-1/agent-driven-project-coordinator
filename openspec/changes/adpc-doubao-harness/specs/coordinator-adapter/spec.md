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

The record MUST carry `projectId`, `workspace`, `state`, `host`, `cliVersion`, `createdAt`, `lastRun`
(with `dispatchId`, `attempt`, `briefHash`, `verdict`) and `schemaVersion`, and every mutation MUST be
written to a temporary file, fsynced, renamed, and preceded by a backup of the previous file.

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
- **WHEN** the id is absent but the listing window does not reach the record's `updatedAt`
- **THEN** the dispatch reports `unverified` with the window recorded, and never reports the session as deleted

#### Scenario: External activity
- **WHEN** the listing shows `updated_at` later than `lastRun.endedAt` plus the clock skew allowance
- **THEN** the dispatch proceeds, marks the run `externalActivity: true`, and states on the Linear card that the transcript may contain human turns

#### Scenario: Echo mismatch
- **WHEN** the JSON envelope returns a different `session_id` than the one requested
- **THEN** the dispatch fails closed with `SESSION_CONFUSED`, marks the record `unverified`, and does not report the run as delivered

### Requirement: Run verdict is a matrix, not a single flag

A Doubao dispatch MUST classify its outcome from `exit code`, `is_error`, `subtype` and
`permission_denials` into exactly one of `success`, `degraded`, `preempted`, `failed` or `unverified`,
and MUST report `unverified` when no envelope was produced at all.

#### Scenario: Clean success
- **WHEN** the run exits 0, reports `is_error: false` and `subtype: "success"` with no denials
- **THEN** the claim is released as completed and the evidence is posted

#### Scenario: Degraded run
- **WHEN** the run exits 0 with an empty `is_error` but `permission_denials` is non-empty
- **THEN** the run is not reported as a clean success, the denial prompt is quoted in the card comment, and the record notes the denial count

#### Scenario: Preempted run
- **WHEN** a run ends with `subtype: "error_during_execution"` and `errors: ["The response was interrupted and is incomplete."]`
- **THEN** the dispatch is recorded as failed and the claim is released with `kind: "error"`, never as completed

#### Scenario: Unknown subtype
- **WHEN** the envelope reports a `subtype` the adapter does not recognise
- **THEN** the outcome is `unverified`, never success, because the CLI may add subtypes without notice

#### Scenario: No envelope
- **WHEN** the process is killed by the dispatch timeout or prints unparseable output
- **THEN** the outcome is `unverified`, the raw output tail is logged, and the next tick decides by preflight whether the run actually happened

### Requirement: One dispatch per workspace and one identity per issue

The Doubao adapter MUST hold `<workspace>/.project-coordinator/locks/<issueId>.lock` from before the
registry is read until after it is written, and MUST hold
`<workspace>/.project-coordinator/locks/workspace.lock` for the duration of a dispatch.

#### Scenario: New issue, two ticks
- **WHEN** two ticks, or a tick and a hand-run dispatch, target an issue that has no session id yet
- **THEN** exactly one session is spawned and the brief runs once, because the lock is keyed by issue and taken before the lookup

#### Scenario: Session busy
- **WHEN** a dispatch is attempted while the workspace lock is held
- **THEN** the watcher defers to the next tick and logs `DEFERRED: workspace busy`, and the in-flight run is not interrupted

#### Scenario: Stale lock
- **WHEN** the recorded pid is dead, the deadline has passed, or the lock names another host
- **THEN** the lock is reclaimed and the dispatch proceeds, because a blocking signal must fail open, and the possible duplicate is reported rather than hidden

#### Scenario: Record holding several identifiers
- **WHEN** two entry points target two identifiers of one record
- **THEN** both take that record's locks in sorted order, so neither can interleave the registry read-modify-write

### Requirement: Fixed unattended invocation profile

The Doubao adapter MUST invoke the CLI with the project workspace as the working directory and with
`--permission-mode always_allow`, and MUST leave model selection at the CLI default (`Auto`) unless
a later change introduces an explicit per-card profile. It MUST bound the call with the shared
timeout helper so the whole process group is signalled.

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

#### Scenario: Card closed
- **WHEN** the issue has been Done or Canceled past the grace window
- **THEN** the record becomes `retired`, and reopening the card spawns a new session while keeping `previousSessionId` for audit

### Requirement: CLI version policy fails closed

The adapter MUST record the CLI version per record and per run, MUST refuse a dispatch below the
tested floor, and MUST warn when the version is higher than the tested one.

#### Scenario: Below the floor
- **WHEN** `doubao --version` is lower than the tested floor
- **THEN** dispatch is refused with a reason naming the tested version

#### Scenario: Above the floor
- **WHEN** the installed version is newer than the tested one
- **THEN** the dispatch proceeds, the version is recorded, and the operator is warned once per tick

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

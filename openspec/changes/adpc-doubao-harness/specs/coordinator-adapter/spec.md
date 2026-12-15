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

#### Scenario: Known issue
- **WHEN** `NEW-ISSUE` or `FEEDBACK` names an identifier already present in a record's `issueIds`
- **THEN** the adapter resumes that record's `sessionId` and does not create a new session

#### Scenario: Unknown issue, known project
- **WHEN** the identifier is new but a record exists for the same `projectId`
- **THEN** the adapter appends the identifier to that record and resumes its session, matching the existing routing rule

#### Scenario: Nothing on record
- **WHEN** neither the identifier nor the project has a record
- **THEN** the adapter spawns a new session, captures the `session_id` from the JSON envelope, and writes the record before the run is reported

### Requirement: Identity is verified by echo

A Doubao dispatch MUST verify that the resumed run returned `session_id` equal to the requested
identifier, and MUST verify that the record's `harness` and `projectId` match the dispatch.

#### Scenario: Echo mismatch
- **WHEN** the JSON envelope returns a different `session_id` than the one requested
- **THEN** the dispatch fails closed with `SESSION_CONFUSED` and the result is not reported as delivered

#### Scenario: Deleted chat
- **WHEN** the recorded session id no longer resolves
- **THEN** the dispatch reports `SESSION_MISSING`, marks the record `orphaned`, and only a later dispatch may spawn a replacement, stating so on the Linear card

### Requirement: Run verdict is exit code plus error flag

A Doubao dispatch MUST be considered successful only when the process exits 0 **and** the JSON
envelope reports `is_error === false`; a run that returns non-empty `permission_denials` MUST be
reported as degraded with the denial text attached to the Linear comment.

#### Scenario: Preempted run
- **WHEN** a run ends with `subtype: "error_during_execution"` and `errors: ["The response was interrupted and is incomplete."]`
- **THEN** the dispatch is recorded as failed and the claim is released with `kind: "error"`, never as completed

#### Scenario: Denied escalation
- **WHEN** `permission_denials` is non-empty
- **THEN** the run is not reported as a clean success and the denial prompt is quoted in the card comment

### Requirement: One dispatch per session

The Doubao adapter MUST hold an exclusive lock at
`<workspace>/.project-coordinator/locks/<sessionId>.lock` for the duration of a run, and MUST NOT
start a second run on the same session while a live lock exists.

#### Scenario: Session busy
- **WHEN** a dispatch is attempted while another live run holds the lock
- **THEN** the watcher defers to the next tick and logs `DEFERRED: session busy`, and the in-flight run is not interrupted

#### Scenario: Stale lock
- **WHEN** the recorded pid is dead or the lock deadline has passed
- **THEN** the lock is reclaimed and the dispatch proceeds, because a blocking signal must fail open

#### Scenario: Two sessions, one workspace
- **WHEN** two different sessions in the same workspace run at the same time
- **THEN** both proceed, because the lock is keyed by session and not by workspace

### Requirement: Fixed unattended invocation profile

The Doubao adapter MUST invoke the CLI with the project workspace as the working directory and with
`--permission-mode always_allow`, and MUST leave model selection at the CLI default (`Auto`) unless
a later change introduces an explicit per-card profile.

#### Scenario: No interactive approval
- **WHEN** a worker needs an operation outside the workspace
- **THEN** it is auto-approved, and the security documentation states that this disables the CLI's approval prompt and effectively opens its sandbox, under a single-authorised-operator deployment model

#### Scenario: Model untouched
- **WHEN** a dispatch runs
- **THEN** no `--model` argument is passed and the CLI picks its own default

### Requirement: Capability probe fails closed

The adapter MUST report `sessionLifecycle: true` for Doubao only when the CLI binary is found and
its version meets the tested floor, and MUST report the reason otherwise.

#### Scenario: CLI absent
- **WHEN** `doubao` is not on PATH
- **THEN** setup skips the harness with status `missing` and coordinator start/stop exit with the unsupported-capability code

#### Scenario: Version below floor
- **WHEN** the detected version is older than the tested floor
- **THEN** static assets may still install but session lifecycle is reported unsupported, with the reason naming the tested version

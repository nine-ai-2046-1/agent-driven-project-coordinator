# Spec Delta

## Purpose

Extend the coordinator adapter contract to Doubao CLI, where sessions are not bound to a
directory and a second dispatch preempts the run in flight, without weakening the fail-closed
rules that protect the OpenCode path.

## ADDED Requirements

### Requirement: Folder-scoped session identity

The Doubao adapter MUST persist the dispatcher/worker session identifier in
`<folder>/.project-coordinator/session.json` with `schemaVersion`, `harness`, `folder`,
`sessionId`, `cliVersion`, timestamps and the last run verdict, and MUST treat the folder — not
a CLI-reported directory — as the identity of that session.

#### Scenario: First spawn records the chat id
- **WHEN** no session record exists for a folder and a dispatch succeeds
- **THEN** the adapter writes the `session_id` returned by the CLI's JSON output into `session.json` and the next dispatch resumes exactly that id

#### Scenario: Foreign record
- **WHEN** `session.json` names a different harness or a different folder
- **THEN** the dispatch fails closed with `SESSION_CONFUSED` and no session is created or resumed

#### Scenario: Deleted chat
- **WHEN** the recorded session id no longer resolves
- **THEN** the adapter reports `SESSION_MISSING`, marks the record orphaned, and only a later dispatch may create a new session, stating so on the Linear card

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

### Requirement: One dispatch per folder

The Doubao adapter MUST hold an exclusive lock at `<folder>/.project-coordinator/dispatch.lock`
for the duration of a run, and MUST NOT start a second run on the same folder while a live lock
exists.

#### Scenario: Folder busy
- **WHEN** a dispatch is attempted while another live run holds the lock
- **THEN** the watcher defers to the next tick and logs `DEFERRED: folder busy`, and the in-flight run is not interrupted

#### Scenario: Stale lock
- **WHEN** the recorded pid is dead or the lock deadline has passed
- **THEN** the lock is reclaimed and the dispatch proceeds, because a blocking signal must fail open

### Requirement: Fixed unattended invocation profile

The Doubao adapter MUST invoke the CLI with the worker folder as the working directory and with
`--permission-mode always_allow`, and MUST leave model selection at the CLI default (`Auto`)
unless a later change introduces an explicit per-card profile.

#### Scenario: No interactive approval
- **WHEN** a worker needs an operation outside the workspace
- **THEN** it is auto-approved, and the security documentation states that this disables the CLI's approval prompt and effectively opens its sandbox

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

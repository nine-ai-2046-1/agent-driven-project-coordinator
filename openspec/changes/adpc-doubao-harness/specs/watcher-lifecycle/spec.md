# Spec Delta

## Purpose

Make the watcher's project scope optional and self-describing, without changing the single-claim
dispatch model, the state-file shape, or the monitor exclusion rule — and without letting a busy
project starve the rest of the queue.

## ADDED Requirements

### Requirement: Optional project scope

`adpc watcher start` MUST accept a missing `--project-id`, and MUST accept `--all-projects` as an
explicit alias for the same mode. With an id, the watcher serves only that project; without one, it
serves every issue assigned to its Linear account regardless of project.

#### Scenario: Project-scoped watcher
- **WHEN** `--project-id P-NIN-22` is supplied
- **THEN** only that project's issues are polled and dispatched, exactly as before

#### Scenario: All-projects watcher
- **WHEN** `--project-id` is omitted, or `--all-projects` is supplied
- **THEN** the poll reads the assigned issues without a project filter, partitions them by each issue's own project, and dispatches with that derived project id

#### Scenario: Silent default removed
- **WHEN** the watcher starts with no project flag on a machine that previously ran `0.1.7`
- **THEN** it does not fall back to the coordinator project, and it states its scope in the first log line

#### Scenario: Switching scope on an existing state file
- **WHEN** a watcher that previously ran for one project is restarted without `--project-id`
- **THEN** its existing `pendingNewIssues`, `backlogDispatched` and `lastSeenStatus` keys remain valid, because they are keyed by real project ids rather than by the configured scope

### Requirement: A widening scope must be requested, not inherited

A start whose resolved scope is `all` while the manifest records `project` MUST be refused unless
`--all-projects` was passed, and `--project-id` together with `--all-projects` MUST be refused as a
conflict. A refusal MUST leave the manifest and the state file untouched.

#### Scenario: Forgotten flag meets a project-scoped manifest
- **WHEN** a watcher last ran for `P-NIN-22` and is started again with neither `--project-id` nor `--all-projects`
- **THEN** it exits non-zero with `SCOPE_EXPANDED`, names both remedies, and dispatches nothing

#### Scenario: Widening on purpose
- **WHEN** the same watcher is started with `--all-projects`
- **THEN** it starts, records `{"kind":"all","explicit":true}`, and logs the previous scope it widened from

#### Scenario: Conflicting flags
- **WHEN** `--project-id` and `--all-projects` are passed together
- **THEN** the start fails with `SCOPE_CONFLICT` and neither scope is silently preferred

### Requirement: One dispatch per tick regardless of scope

The watcher MUST dispatch at most one issue per tick across its whole scope, so widening the scope
does not multiply concurrent runs.

#### Scenario: Two projects queued
- **WHEN** two projects both have a queued card and the watcher runs without a project id
- **THEN** exactly one dispatch is issued in that tick and the other card waits for a later tick

### Requirement: A busy project cannot starve the queue

The per-tick scan MUST consider every project with a queued card, MUST skip a project whose dispatch
is deferred for a stated reason instead of stopping at the first, and MUST start from a position that
rotates and is persisted.

#### Scenario: First project stays busy
- **WHEN** the project at the head of the scan defers on every tick because its session is live
- **THEN** a later project in the same scope still receives a dispatch on the following tick

#### Scenario: Repeated deferral is bounded
- **WHEN** one issue has been deferred beyond the configured consecutive limit
- **THEN** the watcher escalates on the card with the reason once, and re-posts only when the reason changes or after six hours, instead of writing a comment every tick

### Requirement: Monitor project is never dispatchable

In both modes the watcher MUST refuse to dispatch an issue that belongs to the agent-monitor
project.

#### Scenario: All-projects mode meets a monitor card
- **WHEN** the poll returns an issue whose project is the monitor project
- **THEN** it is excluded from the queue and never appears in a dispatch message

### Requirement: Scope is recorded and reportable

The watcher manifest MUST record its scope as `{"kind":"project","projectId":…}` or
`{"kind":"all","explicit":true|false}` and `adpc watcher status --json` MUST surface it.

#### Scenario: Operator asks what is being watched
- **WHEN** `adpc watcher status --json` is run for a live watcher
- **THEN** the output states whether the watcher serves one project (and which) or every assigned issue, and whether that mode was requested explicitly

#### Scenario: Restart without repeating flags
- **WHEN** the recorded scope is `project`
- **THEN** a restart can re-derive the project id from the manifest instead of requiring the operator to retype `--project-id`

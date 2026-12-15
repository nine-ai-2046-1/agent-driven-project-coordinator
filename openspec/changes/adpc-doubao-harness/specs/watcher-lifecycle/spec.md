# Spec Delta

## Purpose

Make the watcher's project scope optional, without changing the single-claim dispatch model, the
state-file shape, or the monitor exclusion rule.

## ADDED Requirements

### Requirement: Optional project scope

`adpc watcher start` MUST accept a missing `--project-id`. With an id, the watcher serves only that
project; without one, it serves every issue assigned to its Linear account regardless of project.

#### Scenario: Project-scoped watcher
- **WHEN** `--project-id P-NIN-22` is supplied
- **THEN** only that project's issues are polled and dispatched, exactly as before

#### Scenario: All-projects watcher
- **WHEN** `--project-id` is omitted
- **THEN** the poll reads the assigned issues without a project filter, partitions them by each issue's own project, and dispatches with that derived project id

#### Scenario: Switching scope on an existing state file
- **WHEN** a watcher that previously ran for one project is restarted without `--project-id`
- **THEN** its existing `pendingNewIssues`, `backlogDispatched` and `lastSeenStatus` keys remain valid, because they are keyed by real project ids rather than by the configured scope

### Requirement: One dispatch per tick regardless of scope

The watcher MUST dispatch at most one issue per tick across its whole scope, so widening the scope
does not multiply concurrent runs.

#### Scenario: Two projects queued
- **WHEN** two projects both have a queued card and the watcher runs without a project id
- **THEN** exactly one dispatch is issued in that tick and the other card waits for a later tick

### Requirement: Monitor project is never dispatchable

In both modes the watcher MUST refuse to dispatch an issue that belongs to the agent-monitor
project.

#### Scenario: All-projects mode meets a monitor card
- **WHEN** the poll returns an issue whose project is the monitor project
- **THEN** it is excluded from the queue and never appears in a dispatch message

### Requirement: Scope is recorded and reportable

The watcher manifest MUST record its scope as either `{"kind":"project","projectId":…}` or
`{"kind":"all"}` and `adpc watcher status --json` MUST surface it.

#### Scenario: Operator asks what is being watched
- **WHEN** `adpc watcher status --json` is run for a live watcher
- **THEN** the output states whether the watcher serves one project (and which) or every assigned issue

#### Scenario: Restart without repeating flags
- **WHEN** the recorded scope is `project`
- **THEN** a restart can re-derive the project id from the manifest instead of requiring the operator to retype `--project-id`

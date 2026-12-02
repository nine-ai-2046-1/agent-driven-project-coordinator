# Spec Delta

## Purpose

Define per-tick agent availability reconciliation between the folder-local Linear identity and its single monitor control issue.

## ADDED Requirements

### Requirement: Resolve current Linear user per tick
At the start of each recurrent watcher tick, reconciliation SHALL resolve the current viewer identity from that tick's exact-folder Linear auth and SHALL not use a cached identity from process startup.

#### Scenario: Viewer changes
- **WHEN** folder-local auth resolves to a different Linear viewer on a later tick
- **THEN** the tick resolves and updates only the monitor issue assigned to the new viewer

### Requirement: Exactly one assigned status issue
For the current viewer, reconciliation SHALL query the configured monitor project and require exactly one assigned issue.

#### Scenario: Zero or multiple matches
- **WHEN** zero or more than one issue is assigned to the current viewer
- **THEN** no status mutation occurs and one warning records the expected/exact observed condition

### Requirement: State derivation after task decisions
The watcher SHALL derive `Agent-working` only after current tick dispatch/capacity decisions show that relevant real work was claimed/routed or a matching project worker is actively working; otherwise it SHALL derive `Agent-idle`.

#### Scenario: Claim or active worker
- **WHEN** the tick claims real work, routes relevant work, or observes a matching active worker
- **THEN** the desired monitor status is `Agent-working`

#### Scenario: No eligible real work
- **WHEN** no relevant task is claimed/routed and no matching active worker exists
- **THEN** the desired monitor status is `Agent-idle`

### Requirement: Reconcile once without flapping
Each recurrent tick SHALL perform at most one status reconciliation and SHALL write the monitor issue only when its current status differs from the desired status.

#### Scenario: Status unchanged
- **WHEN** the current monitor ticket already has the desired status
- **THEN** the tick performs no status write

### Requirement: Status-only control mutation
Reconciliation MUST change only issue status, using exact names `Agent-idle` and `Agent-working`; it MUST NOT mutate title, description, comments, assignee, labels, priority, or project membership.

#### Scenario: Status update requested
- **WHEN** reconciliation determines a transition
- **THEN** the only Linear mutation is a status change on the resolved assigned issue

### Requirement: No permanent monitor issue cache
Status issue selection SHALL be recomputed from monitor project plus current viewer assignee on each tick and MUST NOT persist the status issue ID as an authoritative cache.

#### Scenario: Reassigned monitor ticket
- **WHEN** the assigned status ticket changes between ticks
- **THEN** the next tick discovers the replacement without consulting a previous issue ID

# Spec Delta

## Purpose

Route Linear events to the existing OpenCode coordinator exactly when safe while respecting the visible worker capacity state for each project.

## ADDED Requirements

### Requirement: New work uses project-level routing
The watcher MUST send an eligible new Backlog issue as `NEW-ISSUE` with the canonical project ID rather than an issue ID.

#### Scenario: New assigned Backlog issue
- **WHEN** a new assigned Backlog issue exists and project capacity is available
- **THEN** the watcher sends `NEW-ISSUE P-NIN-22` through the OpenCode main session

### Requirement: Busy projects defer new work
The watcher MUST NOT repeatedly send new-work notifications while a matching active project worker still claims capacity.

#### Scenario: Active matching worker
- **WHEN** an eligible new issue is found while a matching registry record has active status
- **THEN** the watcher records the issue as pending and sends no `NEW-ISSUE` notification

### Requirement: Deferred work is released without starvation
The watcher MUST reevaluate deferred work on each poll and dispatch at most the oldest pending project issue when capacity opens.

#### Scenario: Worker becomes idle
- **WHEN** no matching active worker remains and a pending project issue exists
- **THEN** exactly one oldest pending `NEW-ISSUE` event is sent

### Requirement: Comment controls route by issue
The watcher MUST route `[CHECK-PROGRESS]`, `[CHECK-AGENTS]`, and all other stakeholder comments using the corresponding issue ID.

#### Scenario: Agent list request
- **WHEN** the latest external comment is exactly `[CHECK-AGENTS]`
- **THEN** the watcher sends `AGENT-LIST NIN-<number>` without applying the new-work capacity gate

### Requirement: OpenCode public CLI is used
The watcher MUST contact the current main session through `opencode run --session <id>` and MUST NOT invoke private APIs or mutate the agent registry.

#### Scenario: Supported scripted contact
- **WHEN** an event is dispatchable and a unique main session is resolved
- **THEN** the notification is passed as a fixed argument list to `opencode run --session`

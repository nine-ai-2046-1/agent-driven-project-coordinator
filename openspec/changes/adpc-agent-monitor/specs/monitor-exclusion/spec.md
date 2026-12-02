# Spec Delta

## Purpose

Make the configured monitor project a hard control-plane boundary that can never enter ordinary task routing or capacity decisions.

## ADDED Requirements

### Requirement: Total monitor project exclusion
The configured monitor project and all its issues MUST be excluded from backlog polling results, assigned issue discovery, dependency queues, NEW-ISSUE candidates, capacity checks, feedback/comment routes, and AGENT-LIST task routing.

#### Scenario: Monitor issue in assigned backlog
- **WHEN** Linear returns an assigned monitor issue alongside normal work
- **THEN** the monitor issue is filtered before queue or capacity evaluation and only normal work remains eligible

### Requirement: Direct monitor notification rejection
A direct notification or command explicitly naming a monitor issue MUST be rejected as a control ticket and MUST NOT spawn, append to, or resume a worker for that issue.

#### Scenario: Direct FEEDBACK command
- **WHEN** a `FEEDBACK` or related `pc-*` command names an issue belonging to the configured monitor project
- **THEN** ADPC exits or reports a monitor-exclusion error, writes a sanitized global diagnostic, and performs no worker routing

### Requirement: Config-first exclusion
Routing code MUST read current monitor config before processing a candidate issue and MUST not trust a task list, comment, registry record, or previously cached exclusion set as authoritative.

#### Scenario: Monitor configured after process start
- **WHEN** a monitor project is configured while a watcher remains running
- **THEN** the next tick excludes that project even if an earlier startup snapshot did not know it

### Requirement: No monitor control-ticket task mutation
Exclusion MUST permit only the dedicated status reconciliation path to mutate monitor state; ordinary task mutation paths MUST have no monitor write capability.

#### Scenario: Generic task handler receives monitor issue
- **WHEN** an internal generic task handler is passed a monitor issue identifier
- **THEN** validation rejects it before session dispatch, comments, assignment, description, or status changes

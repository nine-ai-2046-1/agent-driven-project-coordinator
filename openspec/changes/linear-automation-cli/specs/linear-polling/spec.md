# Spec Delta

## Purpose

Provide deterministic, folder-authenticated discovery of newly assigned and newly commented Linear work without duplicate notifications or unsafe credential lookup.

## ADDED Requirements

### Requirement: Folder-local Linear authentication is mandatory
The watcher MUST verify Linear authentication in the target project folder and MUST stop before any dispatch when local authentication is unavailable or invalid.

#### Scenario: Authentication is absent
- **WHEN** the watcher runs in a target folder without valid folder-local Linear authentication
- **THEN** it exits non-zero without querying issues or contacting OpenCode

### Requirement: Assigned work is discovered deterministically
The watcher MUST enumerate all assigned Backlog and InProgress issues with pagination and stable oldest-first ordering.

#### Scenario: Results span pages
- **WHEN** Linear results exceed one page
- **THEN** every page is evaluated and the same work ordering is used on repeated runs

### Requirement: Processed comments are not repeated
The watcher MUST persist the identifier of the latest dispatched comment and MUST skip an event on later runs once that identifier was successfully handled.

#### Scenario: Rerun after successful dispatch
- **WHEN** a poll sees the same latest stakeholder comment after a prior successful dispatch
- **THEN** no duplicate coordinator notification is sent

### Requirement: Poll state is fail closed and atomic
The watcher MUST atomically replace versioned state and MUST not dispatch if required persisted state cannot be safely read or written.

#### Scenario: Corrupt state
- **WHEN** persisted state is malformed or has an unsupported version
- **THEN** the watcher exits non-zero without dispatching any event

# Spec Delta

## Purpose

Provide auditable, non-secret diagnostics for monitor configuration, exclusion, and reconciliation without converting control-plane failures into normal task work.

## ADDED Requirements

### Requirement: Fail-safe monitor warnings
Missing config, invalid config, missing auth, zero/multiple assigned tickets, Linear read errors, and status write errors MUST produce a sanitized warning while normal safe polling behavior continues where possible.

#### Scenario: Status write failure
- **WHEN** a monitor status update fails
- **THEN** the watcher records one warning for that tick, leaves ordinary task processing non-fatal, and does not enqueue or mutate the monitor ticket as normal work

### Requirement: Direct rejection logging
Monitor exclusion decisions for directly named issues MUST be logged to the global ADPC log partition with reason, canonical project identity, timestamp, and safe issue identifier.

#### Scenario: Direct monitor route
- **WHEN** a direct notification names a monitor issue
- **THEN** the log records rejection and no worker/session is launched for the issue

### Requirement: Privacy-preserving diagnostics
Monitor diagnostics MUST NOT include access tokens, auth-file contents, full command environments, session transcripts, issue descriptions, or unnecessary personal data.

#### Scenario: Hostile output
- **WHEN** Linear or a child CLI returns token-shaped or sensitive text in an error
- **THEN** diagnostics redact secrets and retain only bounded actionable failure context

### Requirement: Fixed UTC+8 rendering
Monitor display timestamps SHALL render as fixed `UTC+8` and persisted timestamps SHALL remain ISO-8601 UTC; host-local timezone MUST NOT affect either ordering or display.

#### Scenario: Midnight boundary
- **WHEN** an internal timestamp crosses a UTC-to-UTC+8 date boundary
- **THEN** the displayed date/time is deterministically eight hours ahead while retained state remains unchanged UTC

### Requirement: One-identity deployment assumption
Monitor design SHALL treat one Linear identity as one coding-agent instance/project folder and MUST NOT add same-account multi-folder ownership, arbitration, or contention locks.

#### Scenario: Separate unsupported topology
- **WHEN** documentation or tests consider the same Linear account in two project folders
- **THEN** the plan explicitly marks same-account multi-folder arbitration as unsupported and does not require it for acceptance

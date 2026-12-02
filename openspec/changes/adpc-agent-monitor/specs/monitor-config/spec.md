# Spec Delta

## Purpose

Define canonical, validated, global monitor-project configuration that is authoritative at each ADPC tick or command invocation.

## ADDED Requirements

### Requirement: Canonical monitor configuration
`adpc setup --agent-monitor <number-or-project-id>` SHALL resolve the supplied value through Linear, validate accessibility, and persist canonical project metadata only after successful validation.

#### Scenario: Short project number
- **WHEN** setup receives `24`
- **THEN** it resolves and persists canonical `P-NIN-24` with the provider project identifier required for API lookups

#### Scenario: Invalid or inaccessible project
- **WHEN** Linear cannot resolve or the current folder-local identity cannot access the supplied project
- **THEN** setup exits non-zero and leaves the previously valid global monitor configuration unchanged

### Requirement: Global config schema
The monitor configuration SHALL live under `${XDG_CONFIG_HOME:-$HOME/.config}/adpc/config.json`, be user-private, versioned, and contain canonical project number, canonical ID, provider ID, configured time, and display offset metadata.

#### Scenario: Corrupt config
- **WHEN** the global config is malformed, unsupported, wrong-owner, symlinked, or schema-invalid
- **THEN** the next tick or command treats the monitor config as unusable and fails safely with an observable diagnostic

### Requirement: Fresh config authority
Every watcher tick and every `pc-*` command MUST re-read and validate global monitor config before making routing, capacity, dispatch, or status decisions.

#### Scenario: Live config change
- **WHEN** the monitor project value changes while a recurrent watcher is running
- **THEN** the next tick uses the new value without restarting the watcher

#### Scenario: Config removed or becomes invalid
- **WHEN** a previously configured monitor file is removed or becomes invalid
- **THEN** the next tick/command performs no monitor-specific mutation and reports the condition without relying on a startup-cached value

### Requirement: Folder-local Linear identity
Monitor setup and use MUST validate Linear authentication and the viewer identity from the exact project working directory and MUST NOT fall back to global credentials.

#### Scenario: Missing local auth
- **WHEN** monitor setup or reconciliation runs without valid folder-local Linear auth
- **THEN** it fails before config persistence or status mutation and logs an auth warning

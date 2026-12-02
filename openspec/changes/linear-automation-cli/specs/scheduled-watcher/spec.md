# Spec Delta

## Purpose

Allow safe manual and recurring coordinator polling with explicit interval input and protection against overlapping watcher processes.

## ADDED Requirements

### Requirement: One-shot polling is the default
The watcher MUST perform one poll and exit when no interval argument is supplied.

#### Scenario: Default invocation
- **WHEN** the executable is run without a recurring option
- **THEN** one complete poll runs and the process exits with its result

### Requirement: Positive duration intervals are validated
The watcher MUST accept a recurring interval such as `5m` only when it is a bounded positive duration using supported units.

#### Scenario: Five-minute interval
- **WHEN** the watcher receives `--every 5m`
- **THEN** it polls recurrently at a fixed five-minute delay

#### Scenario: Invalid interval
- **WHEN** the watcher receives an empty, zero, negative, overflowing, or unsupported interval
- **THEN** it exits before polling with a usage error

### Requirement: Recurrent runs do not overlap
The watcher MUST hold an exclusive process lock and MUST NOT start another poll before the prior poll exits.

#### Scenario: Concurrent invocation
- **WHEN** a second watcher attempts to run while the first holds its lock
- **THEN** the second invocation exits safely without starting a parallel poll

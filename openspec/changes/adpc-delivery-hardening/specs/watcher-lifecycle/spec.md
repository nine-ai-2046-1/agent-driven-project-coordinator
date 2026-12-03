# Spec Delta

## Purpose

Strengthen watcher lifecycle guarantees so an installed watcher cannot be declared running unless the packaged runtime, prerequisites, process, heartbeat, and project CWD are all verified.

## ADDED Requirements

### Requirement: Required executables are preflighted
Watcher startup SHALL verify required external executables before spawning a detached process.

#### Scenario: Linear CLI unavailable
- **WHEN** `linear` is absent from PATH during watcher start
- **THEN** start SHALL exit with the contracted prerequisite code and SHALL not create a running manifest

#### Scenario: Packaged watcher missing
- **WHEN** the installed payload lacks the watcher entrypoint
- **THEN** start SHALL fail with the contracted integrity code before any child is spawned

### Requirement: Running means live and verified
The watcher SHALL not report running unless the child is alive, owns the expected CWD and process identity, and emits a fresh heartbeat.

#### Scenario: Child exits immediately
- **WHEN** the watcher child starts and exits before heartbeat verification
- **THEN** start SHALL fail and clean failed process state

#### Scenario: Verified process
- **WHEN** PID, start token, executable, CWD, and heartbeat all match
- **THEN** status SHALL report running and repeated start SHALL be a no-op

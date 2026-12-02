# Spec Delta

## Purpose

Define isolated, auditable process ownership for independent project watchers while keeping project credentials and deduplication state local to each project.

## ADDED Requirements

### Requirement: Project-scoped watcher identity
The system MUST canonicalize the invocation working directory to a real absolute path and derive a stable SHA-256 project key from that path for global logs and manifests.

#### Scenario: Path alias start
- **WHEN** the same project is started through a symlink or alternative textual path
- **THEN** ADPC identifies the same canonical project and does not create a duplicate watcher

### Requirement: Independent project processes
Each project SHALL own at most one healthy recurring watcher, while different project directories MUST run in independent detached processes with independent state.

#### Scenario: Two project start
- **WHEN** watcher start is invoked for two different canonical project paths
- **THEN** each path receives a distinct process, manifest, heartbeat, lock, and log partition

### Requirement: Idempotent start with verified ownership
`adpc watcher start` MUST report an existing watcher rather than launch a duplicate only after verifying PID liveness, process start identity, executable identity, canonical working directory, and manifest owner.

#### Scenario: Verified healthy watcher
- **WHEN** a manifest and project owner file identify a matching live watcher
- **THEN** start exits successfully without spawning another process

#### Scenario: Reused stale PID
- **WHEN** a recorded PID is alive but belongs to a different process identity or working directory
- **THEN** ADPC marks the metadata stale and does not signal or claim that process

### Requirement: Project-local runtime state
Watcher deduplication state, per-poll lock, owner metadata, and coordinator session metadata MUST remain under `<project>/.project-coordinator` and be isolated from every other project.

#### Scenario: Project state access
- **WHEN** a watcher runs for one project
- **THEN** it reads and writes only that project's `.project-coordinator` runtime path and never another project's state

### Requirement: Folder-local authentication
The watcher MUST validate Linear authentication from the exact canonical project directory and MUST NOT fall back to global credentials or another folder.

#### Scenario: Missing project authentication
- **WHEN** no valid Linear authentication exists in the project folder
- **THEN** watcher start fails before detach and no dispatch or polling occurs

### Requirement: Lifecycle commands
The CLI MUST provide `watcher start [--every 5m]`, `watcher stop`, and `watcher status` for the invocation project, plus `watchers list` for all known project records.

#### Scenario: Status and inventory
- **WHEN** status or list is requested
- **THEN** output includes canonical working directory, PID, process state, interval, started/ended times, heartbeat and ADPC version, with timestamps persisted in UTC

### Requirement: Safe stop
`watcher stop` MUST signal a process only after the same ownership proof required for start reuse succeeds.

#### Scenario: Uncertain ownership
- **WHEN** PID or process identity cannot be proven to be the recorded watcher
- **THEN** stop does not signal the process and reports an ownership-conflict error

### Requirement: Poll serialization and heartbeat
Each watcher MUST prevent concurrent polls for its project with an exclusive no-follow lock and MUST refresh a private heartbeat after every successful poll cycle or explicit health tick.

#### Scenario: Existing project lock
- **WHEN** a second poll attempts entry while the project lock exists
- **THEN** it fails or defers without overlapping the active poll

### Requirement: Crash and stale-state recovery
A crashed watcher MUST become stale through heartbeat or process-liveness evidence without automatic destructive takeover while metadata remains uncertain.

#### Scenario: Confirmed dead watcher
- **WHEN** its process identity is absent and the owner file permits recovery
- **THEN** start records the prior ended state and creates a new watcher

### Requirement: Log partition privacy
Watcher stdout and stderr MUST be written beneath the global ADPC state log root under the canonical project hash with user-only permissions and no token values.

#### Scenario: Log secret filtering
- **WHEN** a child command fails with diagnostics
- **THEN** the stored and displayed message contains actionable failure context without credential contents

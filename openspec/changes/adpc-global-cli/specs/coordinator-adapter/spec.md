# Spec Delta

## Purpose

Define safe coordinator session start and stop behavior across coding-agent harnesses without creating unrelated contexts or inventing unsupported lifecycle APIs.

## ADDED Requirements

### Requirement: Adapter capability contract
Each coordinator harness adapter MUST declare and verify supported static-integration and session-lifecycle capabilities before accepting a coordinator command.

#### Scenario: Unsupported lifecycle
- **WHEN** an adapter cannot provide documented, tested project-session continuation
- **THEN** coordinator start and stop return a non-zero unsupported-capability error and do not create a replacement session

### Requirement: Project-local dispatcher identity
The durable dispatcher session identifier for coordinator continuation MUST be stored in `<project>/.project-coordinator/adpc-session.json` with schema version, harness, session ID, canonical project path, and timestamps.

#### Scenario: Session metadata drift
- **WHEN** persisted session metadata points to a different harness or canonical project
- **THEN** ADPC refuses to resume it and reports session-confusion risk

### Requirement: OpenCode explicit continuation
The OpenCode adapter MUST resume the persisted dispatcher with OpenCode's explicit session option `--session <id>` and MUST NOT rely on `--continue` for unattended routing.

#### Scenario: Existing OpenCode dispatcher
- **WHEN** valid project-local OpenCode session metadata exists
- **THEN** start targets that exact session ID in the canonical project working directory and invokes a coordinator bootstrap prompt

#### Scenario: Absent OpenCode session
- **WHEN** the first supported coordinator start has no persisted dispatcher ID
- **THEN** start may create one named OpenCode session, persist the returned ID atomically, and only then continue lifecycle activation

### Requirement: Coordinator start delegates watcher start
`adpc pc-start-coordinator <agent>` MUST centralize watcher activation through `adpc watcher start` rather than launching watcher code independently.

#### Scenario: Watcher start failure
- **WHEN** explicit session continuation succeeds but watcher start fails
- **THEN** coordinator start reports failure with watcher diagnostics and does not claim the coordinator is fully active

### Requirement: Coordinator stop delegates watcher stop
`adpc pc-stop-coordinator <agent>` MUST call centralized `watcher stop`, update dispatcher lifecycle state after confirmed stop, and leave worker sessions running.

#### Scenario: Successful stop
- **WHEN** watcher stop succeeds for the exact project
- **THEN** the dispatcher metadata is marked inactive and worker session records remain unchanged

### Requirement: Copilot and Cursor fail closed
Copilot and Cursor adapters MUST NOT claim coordinator session start or stop merely because agent or skill files can be installed.

#### Scenario: Cursor setup only
- **WHEN** Cursor skills are installed but no supported scripted session continuation API is evidenced
- **THEN** setup may succeed for static assets while `pc-start-coordinator cursor` and `pc-stop-coordinator cursor` fail as unsupported

### Requirement: Fixed-argv process invocation
Adapters and watcher dispatch MUST invoke external CLIs with fixed argument arrays, an explicit canonical working directory, and no shell command interpolation.

#### Scenario: Hostile identifier
- **WHEN** an issue, project, or session value contains shell metacharacters
- **THEN** validation rejects or passes it strictly as one argv value and no shell command is evaluated

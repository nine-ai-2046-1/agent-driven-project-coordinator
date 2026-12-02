# Spec Delta

## Purpose

Define repeatable detection and installation of coordinator integrations only for coding-agent harnesses whose required capabilities are supported.

## ADDED Requirements

### Requirement: Capability-aware harness detection
`adpc setup` SHALL discover coding-agent executables and required session capabilities by explicit version-aware probes rather than by filename presence alone.

#### Scenario: Supported OpenCode
- **WHEN** an installed OpenCode CLI advertises the documented commands required by the coordinator
- **THEN** setup selects OpenCode integration and records the probed version and capabilities

#### Scenario: Unknown harness version
- **WHEN** a harness exists but its required lifecycle capability cannot be established
- **THEN** static integrations may be installed only if independently supported, while session lifecycle remains marked unsupported and setup reports that distinction

### Requirement: Setup targeting
The command MUST support `adpc setup`, `adpc setup --check`, and `adpc setup --target <harness>` for `opencode`, `copilot`, and `cursor`.

#### Scenario: Check mode
- **WHEN** a user runs setup with `--check`
- **THEN** ADPC reports supported, missing, unchanged, drifted, and unsupported destinations without modifying files

### Requirement: Content idempotency
Setup SHALL compare source identity and destination hashes and SHALL not rewrite, backup, or touch an already identical managed asset.

#### Scenario: Identical setup rerun
- **WHEN** the selected versioned asset and destination hash are identical to the recorded managed state
- **THEN** setup reports unchanged and changes neither destination timestamps nor manifest history

### Requirement: Non-destructive ownership
Before replacing a pre-existing destination, setup MUST distinguish ADPC-owned content from user-owned drift and MUST preserve user content unless explicit force is requested.

#### Scenario: Unowned existing file
- **WHEN** the destination exists without a matching setup ownership record
- **THEN** setup fails closed for that destination and identifies it without overwriting it

#### Scenario: Explicit force
- **WHEN** the user explicitly forces replacement of an unowned or drifted destination
- **THEN** setup creates an auditable backup before replacement and records the prior digest

### Requirement: Transactional setup manifest
Each successful setup transaction MUST record harness, ADPC version, source digest, destination, destination digest, ownership state, and probe capabilities.

#### Scenario: Partial setup failure
- **WHEN** one harness fails after another destination was successfully staged
- **THEN** setup restores affected destinations or records a complete recoverable transaction, and never leaves a manifest that falsely claims success

### Requirement: Repeatable expansion
Setup MUST be safe to rerun after another coding-agent harness is installed and MUST leave unrelated harness assets unchanged.

#### Scenario: Newly available harness
- **WHEN** setup originally configured OpenCode and a later Copilot CLI appears
- **THEN** rerunning setup detects the new harness, applies only its supported assets, and preserves existing OpenCode state

# Spec Delta

## Purpose

Define mandatory, replayable evidence for ADPC delivery so implementation, verification, and completion claims can be independently challenged and reproduced.

## ADDED Requirements

### Requirement: Evidence block is mandatory
Every agent progress, completion, and verification record SHALL include changed files, reason, exact command, exit code, proof output, unresolved risk, cleanup, and one next step.

#### Scenario: Complete record
- **WHEN** an agent reports implementation progress or completion
- **THEN** the report SHALL contain all required evidence fields and reference the corresponding Linear issue

#### Scenario: Incomplete record rejected
- **WHEN** required command, exit code, or proof output is absent
- **THEN** the reporting gate SHALL reject the delivery claim and SHALL not mark the issue Done

### Requirement: Independent verification controls completion
The implementer SHALL not be the authority that accepts its own runtime delivery.

#### Scenario: Independent acceptance
- **WHEN** implementation evidence exists
- **THEN** a distinct verifier SHALL run the clean-environment acceptance path and record an independent result

#### Scenario: Reviewer rejects delivery
- **WHEN** independent verification fails any runtime criterion
- **THEN** the original issue SHALL remain or return to rejected/open status and the claimed parent completion SHALL be reconsidered

### Requirement: Falsification is required
Each delivery gate SHALL include a deliberate broken implementation or fixture that must cause the gate to fail.

#### Scenario: Gate detects injected defect
- **WHEN** the approved defect fixture is run against the gate
- **THEN** the gate SHALL exit non-zero and identify the failing file or invariant

#### Scenario: Gate misses injected defect
- **WHEN** the gate does not fail on the deliberate defect
- **THEN** the gate itself SHALL be treated as false-green and the issue SHALL be reopened

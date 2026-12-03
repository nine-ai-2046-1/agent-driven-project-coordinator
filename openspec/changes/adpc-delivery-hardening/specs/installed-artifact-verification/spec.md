# Spec Delta

## Purpose

Ensure ADPC is verified from the same installed artifact and documented user path that a fresh user actually executes, rather than from source-only or post-package fixtures.

## ADDED Requirements

### Requirement: Package contains a runnable watcher
The produced ADPC payload MUST include the compiled watcher runtime and MUST reject packaging when any required runtime file is absent.

#### Scenario: Complete watcher payload
- **WHEN** packaging runs for ADPC
- **THEN** the watcher engine entrypoint exists in the payload and the payload manifest covers it

#### Scenario: Missing watcher runtime
- **WHEN** the compiled watcher entrypoint is absent
- **THEN** packaging SHALL exit non-zero and SHALL not produce an installable payload or activate a new install

### Requirement: Fresh install follows documented defaults
The documented install commands MUST work in a clean HOME without user-only environment workarounds.

#### Scenario: Default clone installation
- **WHEN** a user runs the documented clone install with no ADPC source/ref override
- **THEN** install SHALL resolve a safe immutable source identity and exit successfully

#### Scenario: Curl installation
- **WHEN** a user runs the published curl bootstrap command against a public release or with `GITHUB_TOKEN`/`ADPC_GITHUB_TOKEN` for a private repository
- **THEN** the installer SHALL install and validate ADPC without requiring a manually supplied ref (unauthenticated remote curl against a private repository is marked NOT VERIFIED until public release assets or token auth are provided)

### Requirement: Installed smoke path is mandatory
A release candidate SHALL not be accepted unless installed-artifact checks prove version, doctor, setup, and watcher readiness.

#### Scenario: Successful installed smoke
- **WHEN** install completes in a clean HOME
- **THEN** `adpc version`, `adpc doctor --json`, and `adpc setup --check` SHALL succeed and report the installed payload

#### Scenario: Post-package engine replacement
- **WHEN** a verification script replaces a missing packaged engine after packaging
- **THEN** the acceptance check SHALL reject the run as invalid evidence

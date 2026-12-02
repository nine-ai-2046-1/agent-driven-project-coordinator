# Spec Delta

## Purpose

Define a no-admin, verifiable, rollback-capable lifecycle for installing and upgrading the global ADPC command and its versioned assets.

## ADDED Requirements

### Requirement: User-local installation
The installer SHALL install without administrator privileges using XDG user paths and SHALL refuse unsafe ownership, symlink, or path-redirection conditions.

#### Scenario: Fresh installation
- **WHEN** a supported user runs the published bootstrap in a home with no ADPC installation
- **THEN** it installs an executable at `$HOME/.local/bin/adpc`, versioned assets under the ADPC data root, and state/manifests under the ADPC state root
- **AND** it exits successfully without invoking privilege escalation

#### Scenario: Redirected path
- **WHEN** an installation destination is symlinked or resolves outside its permitted user-owned root
- **THEN** installation fails closed without changing executable or version state

### Requirement: Exact installation layout
The system MUST use `$HOME/.local/bin/adpc`, `${XDG_DATA_HOME:-$HOME/.local/share}/adpc/versions/<version>`, and `${XDG_STATE_HOME:-$HOME/.local/state}/adpc` as the canonical default roots.

#### Scenario: Custom XDG roots
- **WHEN** valid absolute XDG data and state values are supplied
- **THEN** ADPC uses those roots while retaining the fixed `adpc` subdirectory and never writes outside them

### Requirement: Verified artifact identity
Every installed payload MUST have an immutable recorded identity and MUST be integrity-verified when the distribution channel provides a trusted checksum or signature.

#### Scenario: Checksum mismatch
- **WHEN** a downloaded artifact does not match its trusted published digest
- **THEN** the installer deletes staging data, preserves the active installation, and returns the documented integrity error

#### Scenario: Source fallback
- **WHEN** release artifacts are unavailable and source installation is selected
- **THEN** the installer resolves and records a specific immutable Git commit rather than persisting an ambiguous branch or `latest` identity

### Requirement: Atomic idempotent upgrade
Repeated installation MUST compare the active version and integrity manifest, skip identical installs, and promote a changed payload atomically without exposing a partial version.

#### Scenario: Identical rerun
- **WHEN** the requested payload identity already matches the active verified installation
- **THEN** the installer performs no payload or executable rewrite and reports no change

#### Scenario: Interrupted promotion
- **WHEN** an upgrade is interrupted before activation
- **THEN** the previously active executable and payload remain usable and incomplete staging files do not become current

### Requirement: Rollback visibility
The installation manifest MUST retain the active and immediately previous verified version identities so a failed upgrade can be rolled back.

#### Scenario: Post-promotion validation failure
- **WHEN** payload validation fails after staging but before final completion
- **THEN** the active pointer remains on or is restored to the previous verified version

### Requirement: Project state isolation
Installer, upgrade, uninstall, and diagnostics operations MUST NOT read, embed, overwrite, or delete project-local coordinator state, credentials, or `agent-registry.json`.

#### Scenario: Upgrade with configured project
- **WHEN** global ADPC is upgraded while project coordinator files exist in a project
- **THEN** those files are byte-for-byte unchanged

### Requirement: Safe diagnostics and uninstall
ADPC diagnostics and uninstall MUST operate from owned manifests, redact credential-like values, and remove only files recorded as ADPC-owned.

#### Scenario: User-edited destination
- **WHEN** uninstall encounters a managed path whose contents no longer match the recorded ownership hash
- **THEN** it preserves the path and reports ownership drift instead of deleting it

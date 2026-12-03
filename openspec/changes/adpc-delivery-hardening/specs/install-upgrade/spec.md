# Spec Delta

## Purpose

Strengthen the existing install-upgrade contract around default immutable resolution, safe staging, package completeness, and explicit error codes.

## ADDED Requirements

### Requirement: Default installation resolves an immutable identity
The installer SHALL resolve the repository's supported default branch to an immutable commit before it accepts or installs source payload.

#### Scenario: Default source install
- **WHEN** no source/ref override is supplied
- **THEN** the installer SHALL resolve and record an immutable commit identity before downloading or packaging

#### Scenario: Resolution failure
- **WHEN** the default ref (`ADPC_REF=main`) or an explicit ref cannot be resolved/fetched safely (e.g. unauthenticated remote private repo)
- **THEN** install SHALL exit with contracted code `6` (`INTEGRITY`) without activating or replacing the current install

#### Scenario: Explicit local immutable ref
- **WHEN** `ADPC_REF=<40-hex sha>` matches the local checkout `HEAD` (including detached git worktrees)
- **THEN** install SHALL stage from the local checkout and exit with `0` (`SUCCESS`)

### Requirement: Packaging output cannot nest inside its source
The package command SHALL write to a destination outside the source tree it copies.

#### Scenario: Valid staging destination
- **WHEN** packaging receives an output directory outside the package `dist` source
- **THEN** it SHALL produce a complete payload manifest

#### Scenario: Recursive output rejected
- **WHEN** output resolves to the source tree or one of its descendants
- **THEN** packaging SHALL fail with a documented non-zero code before copying

### Requirement: Exit codes are contract before tests
ADPC CLI and installer SHALL follow this normative numeric error-code contract: `0=SUCCESS`, `1=GENERAL`, `2=USAGE`, `3=UNSUPPORTED`, `4=AUTH`, `5=PREFLIGHT`, `6=INTEGRITY`, `7=LIFECYCLE`, `8=EVIDENCE`. Tests SHALL assert numeric codes only from this table.

#### Scenario: Contracted failure code
- **WHEN** a documented failure category occurs
- **THEN** the command SHALL exit with that category's contracted numeric code and a stable reason code

#### Scenario: Missing contract
- **WHEN** a test introduces a numeric code not present in the specification
- **THEN** verification SHALL fail as an undocumented exit-code assertion

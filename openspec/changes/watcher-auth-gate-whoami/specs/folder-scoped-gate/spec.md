# Spec Delta

## Purpose
Define how the watcher proves which Linear identity and workspace it is about to act as.

## ADDED Requirements

### Requirement: Preflight is one folder-scoped identity call
The watcher SHALL verify its Linear binding with a single `linear auth whoami --json` run against the project
folder, and SHALL take both the acting account and the workspace from that answer.

#### Scenario: Bound folder
- **WHEN** the project folder has its own `.linear/auth.json`
- **THEN** one `auth whoami` call supplies the viewer and workspace, and no `me` or `auth status` call is made

#### Scenario: No binding
- **WHEN** the folder has no Linear binding (exit 2)
- **THEN** the gate fails with "folder-local Linear authentication is missing"

#### Scenario: Wrong workspace
- **WHEN** an expected workspace or user is supplied and the folder's binding differs (exit 3)
- **THEN** the gate fails and names the mismatch instead of acting in the wrong workspace

### Requirement: Expectations are checked at the gate
The watcher SHALL pass an expected workspace or user through to the CLI (`--expect-workspace`, `--expect-user`)
when configured, so a folder holding another identity's credentials fails before any work is dispatched.

#### Scenario: Narrowed gate
- **WHEN** an expectation is configured
- **THEN** it is forwarded to the CLI and enforced there, not re-implemented locally

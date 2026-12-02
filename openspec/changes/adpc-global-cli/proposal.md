# Proposal

## Why

Project Coordinator installation and operation currently depend on cloning the repository and running harness-specific scripts, with global paths and process state spread across conventions that do not express upgrades, watcher ownership, or resumable sessions. A single no-admin CLI is needed now to provide a secure, auditable install/setup/lifecycle contract before runtime implementation begins.

## What Changes

- Add a global `adpc` command-line interface with a user-local bootstrap installer and versioned, upgradeable assets.
- Define XDG-compatible global executable, data, state, manifest, log, and rollback locations without requiring administrator privileges.
- Add idempotent setup that detects supported coding-agent capabilities and installs only applicable coordinator integrations.
- Add independent, per-project watcher start/stop/status and global watcher inventory with PID ownership, heartbeat, locking, and crash recovery semantics.
- Add harness adapters for coordinator session start/stop; OpenCode resumes an explicit persisted project session, while unsupported Copilot/Cursor lifecycle capabilities fail closed.
- Define deterministic command errors, data schemas, security constraints, and adversarial acceptance tests for installation, process isolation, authentication, and session routing.
- Sequence runtime delivery as NIN-318 planning, then NIN-319 through NIN-323 implementation and verification.

## Capabilities

### New Capabilities
- `install-upgrade`: User-local ADPC bootstrap, versioned payload installation, integrity verification, idempotent upgrade, rollback, uninstall, and diagnostics.
- `agent-setup`: Capability detection and hash/version-aware installation of applicable coordinator assets for supported coding-agent harnesses.
- `watcher-lifecycle`: Per-project detached watcher ownership, status/inventory, project-local runtime state, global logs, locking, heartbeat, and recovery.
- `coordinator-adapter`: Harness-specific coordinator start/stop semantics, including explicit session targeting and fail-closed unsupported capabilities.

### Modified Capabilities

None. The repository has no durable OpenSpec capability specs on `main`; the existing completed Linear automation change remains historical context rather than a modified durable spec.

## Impact

- Affected planning scope: future `adpc` CLI package, bootstrap installer, integration setup, Linear watcher, coordinator session dispatch, user/developer/setup/security documentation, and release automation.
- Affected external systems: GitHub release/downloads, OpenCode scripted session interface, Linear CLI folder-local authentication, and optional Copilot/Cursor integrations.
- New state domains: user-global ADPC code/manifests/logs and project-local lock/state/session metadata. Project credentials and `agent-registry.json` remain outside installer/upgrade ownership and are never embedded in global assets.
- Runtime implementation is explicitly deferred pending a separate approval after this planning change is reviewed.

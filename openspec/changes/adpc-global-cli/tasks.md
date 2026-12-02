# Tasks

## 1. NIN-318 — Planning Baseline

- [x] 1.1 Establish the `adpc-global-cli` proposal and four capability boundaries; verify each proposal capability has one delta spec and no runtime file changed.
- [x] 1.2 Define exact XDG/global/project filesystem, manifest, PID/session, timestamp, CLI, exit-code, and fail-closed adapter contracts in `design.md`; verify OpenSpec strict validation passes.
- [x] 1.3 Record the adversarial threat model, migration, rollback, residual risks, and oldest-first NIN-318–NIN-323 sequence; verify the plan contains symlink, PID reuse, auth/session mixing, supply-chain, crash, and token-leak challenges.

## 2. NIN-319 — Installer and Self-Upgrade

- [x] 2.1 Add the TypeScript ADPC package entrypoint and schema-validated global path/config module; verify strict build and tests cover custom XDG roots, unsafe ownership, spaces, and symlink rejection.
- [x] 2.2 Add the minimal `install.sh` bootstrap for pinned-source v1 and immutable release selection; verify it never evaluates downloaded shell content and resolves an immutable recorded identity.
- [x] 2.3 Implement private staging, archive/path validation, SHA-256 checksum and optional signature verification; verify mismatch, archive traversal, missing checksum, and corrupt payload fixtures preserve the active install.
- [x] 2.4 Implement atomic payload promotion, `current.json`, `install.json`, previous-version retention, idempotent rerun, rollback, uninstall, and doctor; verify interrupted writes, repeated install, downgrade/rollback, wrong-owner, and unknown-destination behavior.
- [x] 2.5 Add release manifest/version validation and source/release packaging automation contract; verify generated artifacts match the install manifest and fresh-machine install has no admin dependency.
- [x] 2.6 Document install/upgrade/rollback/uninstall and diagnostics; verify copied commands run in a clean user environment and installer operations leave project state byte-identical.

## 3. NIN-320 — Idempotent Agent Setup

- [x] 3.1 Replace direct setup copying with capability probes and per-harness transaction modules for OpenCode, Copilot, and Cursor; verify probes distinguish missing CLI, static asset support, and unsupported session lifecycle.
- [x] 3.2 Implement source/destination hashing and setup manifests for agents, skills, commands, protocol, and config; verify identical reruns create no write, backup, or timestamp change.
- [x] 3.3 Implement unknown/drifted destination handling, explicit force backups, and transactional rollback; verify unowned files fail closed and forced replacement records recoverable prior content.
- [x] 3.4 Add `setup --check`, target selection, late-arriving harness reruns, and redacted diagnostics; verify no unrelated harness files or project credentials change.
- [x] 3.5 Update setup documentation and command examples; verify the documented static integrations match the tested capability matrix.

## 4. NIN-321 — Watcher Lifecycle and Inventory

- [x] 4.1 Add canonical project identity, project-hash mapping, bounded interval parsing, and strict global/project JSON schemas; verify aliases map to one key and malformed or version-unknown JSON fails closed.
- [x] 4.2 Wrap the existing watcher in detached per-project start with private log redirection, heartbeat, project owner file, and global lifecycle manifest; verify two projects produce isolated PIDs/state/logs.
- [x] 4.3 Implement verified ownership and idempotent start using PID plus platform process-start identity, executable, and canonical CWD; verify healthy reuse, stale PID, reused PID, and wrong-CWD cases never misidentify ownership.
- [x] 4.4 Implement safe stop, starting/running/stopping/stopped/stale/failed reconciliation, and crash recovery; verify uncertain ownership sends no signal and confirmed-dead recovery does not require deleting project state.
- [x] 4.5 Implement `watcher status` and `watchers list` human/JSON output with UTC persistence and requested offset rendering; verify UTC timestamps, ended history, and display conversion.
- [x] 4.6 Preserve exclusive poll locking, exact-folder auth, at-least-once dedupe, and fixed-argv dispatch; verify concurrent poll, auth fallback, shell metacharacter, token-log, and two-project fixtures.
- [x] 4.7 Document watcher lifecycle and troubleshooting; verify every command and recovery path runs as documented on macOS and Linux CI or a recorded equivalent.

## 5. NIN-322 — Coordinator Harness Adapters

- [x] 5.1 Add adapter interfaces and versioned capability records; verify unsupported operations return code 3 before session or process side effects.
- [x] 5.2 Implement OpenCode dispatcher metadata creation/validation bound to canonical CWD and explicit `--session <id>` continuation; verify `--continue` is never used by unattended ADPC paths and wrong-project metadata fails closed.
- [x] 5.3 Implement `pc-start-coordinator` through adapter continuation plus centralized `watcher start`; verify a watcher failure cannot be reported as a complete coordinator start.
- [x] 5.4 Implement `pc-stop-coordinator` through centralized `watcher stop` and dispatcher metadata update; verify the watcher stops but worker session records remain unchanged.
- [x] 5.5 Keep Copilot and Cursor coordinator lifecycle unsupported until capability evidence exists; verify static setup succeeds independently while start/stop creates no session and exits unsupported.
- [x] 5.6 Add adapter docs and manual intervention examples; verify session IDs and protocol routing remain explicit and auditable without exposing session transcripts.

## 6. NIN-323 — Security, E2E, and Documentation

- [ ] 6.1 Run dependency and supply-chain audit for the chosen bootstrap/package dependencies; verify lockfiles, pinned versions, checksum fixtures, and zero unresolved high/critical findings.
- [ ] 6.2 Add adversarial installer/setup suite for symlink swaps, TOCTOU paths, archive traversal, ownership drift, checksum/signature failure, concurrent transactions, interrupted rename, stale temp, and XDG escape; verify each fails closed or rolls back.
- [ ] 6.3 Add adversarial watcher/adapter suite for reused PID, stale lock, forged heartbeat, wrong CWD, path aliases, duplicate start, auth fallback, token-shaped output, hostile identifiers, and session confusion; verify no unauthorized signal, spawn, read, or dispatch.
- [ ] 6.4 Add fresh-user E2E for install/upgrade, setup rerun, two-project watchers, restart/stop/status/list, explicit OpenCode resume, unsupported Copilot/Cursor behavior, rollback, and project-state immutability; verify all acceptance scenarios.
- [ ] 6.5 Produce or update only issue-required Functional, User, Developer, Setup, and `docs/SECURITY.md` content; verify every documented path/command matches the E2E build and full security findings include residual risk.
- [ ] 6.6 Run final OpenSpec strict validation, strict builds/tests, security audit, and changed-file review; verify no unrelated files or embedded credentials are present before parent completion.

## Workflow follow-up

- Stop after NIN-318 artifact review and commit; do not start any checkbox in sections 2–6 without separate explicit implementation approval.
- Apply the change only after that approval, then archive it after NIN-319–NIN-323 are verified and stakeholder review is satisfied.

# Design

## Context

See `proposal.md` for motivation. The repository currently uses `integrations/setup.sh`, harness-specific installers, and a TypeScript Linear watcher. Setup copies a protocol to `~/.project-coordinator`; watcher polling is project-scoped, and OpenCode dispatch already uses `opencode run --session <id>`. There is no release pipeline, no global ADPC CLI, and no lifecycle inventory.

OpenCode 2.4.3 help provides `--continue/-c`, `--session/-s <id>`, scripted `opencode run --session`, and a project-scoped `session list`. No Copilot or Cursor CLI was available in the explored environment; their current repository integrations establish only agent/skill/rule placement. Local `main` has no durable OpenSpec capability inventory, so this change introduces four capability deltas.

## Goals / Non-Goals

**Goals:**
- One no-admin global CLI contract with versioned assets, atomic activation, rollback evidence, and idempotent setup.
- Strict separation of global executable/state from project-local watcher and session state.
- Verified, path-canonical watcher ownership and auditable inventory across multiple projects.
- Explicit OpenCode session continuation and fail-closed unsupported adapters.
- Planning sufficient to implement NIN-318 through NIN-323 without inventing APIs.

**Non-Goals:**
- Runtime implementation, installer publication, process supervisor, or release automation in NIN-318.
- Global credential storage or a daemon/service requiring administrator privileges.
- Copilot/Cursor session continuation without documented and version-tested evidence.
- Exact platform-specific process identity mechanics beyond a portable capability contract; platform probes are implementation work within NIN-321.

## Decisions

### 1. Small bootstrap, versioned immutable payload
Use `install.sh` as a download-and-promote bootstrap; application logic belongs in the TypeScript `adpc` payload. v1 source installation pins a resolved immutable commit because the repository has no current release workflow. When release automation exists, prefer a tarball plus SHA-256 manifest and, when available, signature verification.

Alternatives: clone-and-build on every run (slow and mutable), or one mutable executable file (no rollback). Both weaken auditability. The bootstrap resolves identity, verifies to trusted private staging, validates the payload manifest, and atomically switches a user-local current pointer.

### 2. Exact filesystem boundaries
Global paths:
```text
$HOME/.local/bin/adpc
${XDG_DATA_HOME:-$HOME/.local/share}/adpc/
  current.json
  versions/<version>/
${XDG_STATE_HOME:-$HOME/.local/state}/adpc/
  install.json
  setup/<harness>.json
  watchers/<sha256-realpath>.json
  logs/<sha256-realpath>/watcher.log
```
Project paths:
```text
<project>/.project-coordinator/
  linear-watcher-state.json
  linear-watcher.lock
  watcher-owner.json
  adpc-session.json
<project>/agent-registry.json
```
`agent-registry.json` is read-only watcher input, not watcher state. Global paths are 0700 for directories and 0600 for private metadata/logs; assets may be 0700/0644 but must be owner-controlled. XDG values must be absolute and contained under the permitted user data/state roots. Symlink rejection applies to state/manifest parents and destinations.

### 3. Manifest schemas
`install.json` stores: `schemaVersion`, `activeVersion`, `activeIdentity`, `previousVersion`, `previousIdentity`, `payloadRoot`, `sourceType`, `updatedAt`, and `integrity` (algorithm, digest, optional signature). `current.json` contains only the active version identity and payload directory. Setup manifests store transaction ID, harness/version/capabilities, ADPC version, source/destination/prior/current digests, backup path, and timestamps.

Watcher manifest fields: `schemaVersion`, `projectKey`, `canonicalCwd`, `pid`, `processStartToken`, `executablePath`, `adpcVersion`, `intervalMs`, `startedAt`, `endedAt`, `heartbeatAt`, `status`, `lastError`. `watcher-owner.json` stores the same process identity and token in project state. The process token is platform-derived in NIN-321; PID alone is never accepted as proof. `adpc-session.json` stores `schemaVersion`, `harness`, `sessionId`, `canonicalCwd`, `createdAt`, `updatedAt`, `status`.

JSON is written with owner-only temporary files, sync-before-rename, and atomic replacement. Writes reject symlink destinations. Persisted times are ISO-8601 UTC with `Z`; optional display formatting may use local/UTC-8, but data never stores a presentation offset.

### 4. Installer transaction and rollback
Flow: validate roots/ownership -> resolve immutable requested identity -> acquire global install lock -> stage in private state temp -> verify/check manifest -> validate payload and runtime -> promote version directory -> atomically write `current.json` -> atomically update `install.json` -> self-check -> clean staging. A failed step before pointer activation leaves the old install active; a pointer/manifest discrepancy is reconciled from the retained verified payload. Uninstall removes only paths whose recorded identity and ownership still match.

The published `install.sh` is the explicitly requested bootstrap entrypoint and may be invoked with the one-command curl-to-bash UX. Once that trusted bootstrap is running, no subsequently downloaded script or archive payload is executed as shell source; extraction, verification, and child invocations use fixed argv and no command interpolation. Diagnostics redact environment values, URLs containing credentials, token-like lines, and auth-file content.

### 5. Setup transaction and drift policy
`adpc setup` probes executable version and required capabilities. OpenCode's static integration is supported when its expected config/capability surface is available. Copilot/Cursor static integration installation remains version-gated by documented asset locations; session support is independent.

Identical source/destination hashes are untouched. An unowned existing file is not overwritten. A drifted owned file requires explicit `--force`, which creates a timestamped private backup and records the prior digest. Each harness transaction is staged and manifest-committed atomically; failures roll back destinations or leave a manifest-complete recovery record. Re-running after adding a new harness changes only that harness.

### 6. Watcher command/state machine
`watcher start [--every 5m]`: canonicalize -> create key -> validate exact-folder Linear auth -> acquire no-follow start lock -> load manifest/owner -> prove liveness/identity/cwd -> reuse healthy watcher or recover confirmed-dead state -> detach -> write owner and global manifest -> verify heartbeat.

States are `starting`, `running`, `stopping`, `stopped`, `stale`, and `failed`; `stale` is observational and confers no signal rights. `stop` requires the same process/cwd/token proof used for reuse, then signals, waits, records `endedAt`, and leaves history. `status` evaluates liveness without repairing state. `watchers list` reads global manifests, clearly marks inconsistent or unverifiable entries, and never trusts PID alone.

The invocation project always supplies CWD to the watcher and its child commands. Project-local lock/state are reused from the current watcher; global project-hash logs and lifecycle manifests are separate. Default fixed-delay interval is 5m; parser accepts only bounded duration syntax and rejects accidental sub-second/high-rate polling with a documented minimum.

### 7. OpenCode adapter and unsupported adapters
OpenCode coordinator session identity is project-local and explicit. A first start may create a named dispatcher session and persist its returned ID; all subsequent routing uses `opencode run --session <id>` in the canonical project CWD. `--continue/-c` is allowed for interactive convenience only and is forbidden for ADPC lifecycle because “last session” is ambiguous.

`pc-start-coordinator` capability-checks, resumes the dispatcher, and delegates watcher activation to `adpc watcher start`. `pc-stop-coordinator` delegates watcher termination to `adpc watcher stop`, then marks only the dispatcher inactive; workers remain. Copilot and Cursor `pc-start`/`pc-stop` exit with `UNSUPPORTED_CAPABILITY` until a documented API is identified and version-tested. Static skill installation does not imply session resumption.

### 8. CLI contract
Canonical commands:
```text
adpc setup [--check] [--target opencode|copilot|cursor] [--force]
adpc watcher start [--every 5m]
adpc watcher stop
adpc watcher status [--json]
adpc watchers list [--json] [--timezone UTC|UTC-08:00|local]
adpc pc-start-coordinator opencode
adpc pc-stop-coordinator opencode
adpc doctor [--json]
adpc upgrade [--check] [--version <version>]
adpc uninstall
```
Exit codes: `0` success/no-op, `2` usage, `3` unsupported capability, `4` authentication, `5` state/ownership conflict, `6` integrity/supply-chain failure, `7` process/lifecycle failure, `8` external CLI failure. Human output is concise; `--json` returns stable machine-readable fields and never secrets. Manual `pc-*` commands call the same watcher lifecycle functions; they do not duplicate supervision.

### 9. Release and migration
NIN-319 first introduces the payload package and pinned-source bootstrap. Release publishing may initially be manual but must generate a top-level version and artifact/checksum manifest. Later immutable releases replace source fallback as default; existing source-installed identities remain upgradeable.

Migration from repository-local use is additive: `adpc setup` recognizes existing destinations through hashes only, does not adopt unknown files, and leaves `.project-coordinator`, `.linear/auth.json`, and `agent-registry.json` untouched. Rollback selects the prior verified version and rewrites only global ADPC pointers/assets.

## Risks / Trade-offs

- [Supply-chain compromise of bootstrap or release] -> Pin identity, use HTTPS plus trusted checksums/signatures, no shell evaluation, and verify complete payload before promotion.
- [PID reuse or false ownership] -> Require process start token, executable, and CWD match; never signal on PID alone.
- [Symlink or path-confusion attack] -> Reject symlinks at protected parents/destinations and canonicalize project paths before hashing or spawning.
- [Cross-project auth/session mixing] -> Use exact CWD, project-local auth/state, and session metadata bound to canonical CWD; fail on drift.
- [Crash between process start and manifest write] -> Owner file is created by the child in `starting`; reconciliation verifies token and heartbeat but never assumes ownership.
- [At-least-once dispatch across CLI crash] -> Preserve existing processed state immediately after external acceptance; expose residual duplicate window rather than claim exactly-once delivery.
- [Detached child loses terminal/process group] -> Use a platform-appropriate detached child with redirected stdio and no controlling terminal; validate survival in E2E.
- [Release automation absent] -> Permit pinned source only as explicit v1 fallback and make release integrity artifacts a NIN-319/323 gate.
- [Log leakage] -> Private permissions, redacted diagnostics, fixed argv, and tests for token-shaped output.

## Security and Adversarial Review

Attack assumptions: paths, existing files, JSON manifests, PID values, environment variables, CLI output, downloaded payloads, identifiers, and repository credentials are hostile. Required challenge cases are symlink swaps, traversal/XDG escape, TOCTOU replacement, wrong UID, pre-existing managed paths, concurrent install/setup/start, checksum mismatch, archive traversal, stale/reused PID, stale lock, forged heartbeat, wrong CWD/session, two-project isolation, command substitution, auth fallback, token logging, interrupted rename, and crash after external acceptance.

Security controls are fail-closed rather than “best effort”: no force substitution of unknown content, no global auth fallback, no unproven signaling, no invented adapter API, no shell parsing, and no activation from partial artifacts. Residual risks include platform-dependent process-identity strength and the external-CLI acknowledgment crash window; NIN-323 must measure and document both.

## Migration Plan

1. NIN-319 adds packaging and installer without changing existing repository-local scripts; verify fresh install, rerun, rollback, and project-state immutability.
2. NIN-320 replaces setup as the preferred entry point while retaining compatibility wrappers; verify hashes, force/backups, and harness reruns.
3. NIN-321 introduces lifecycle ownership and global inventory around the existing watcher; preserve existing watcher state and protocol behavior.
4. NIN-322 adds adapters and explicit OpenCode session metadata; Copilot/Cursor remain unsupported for session lifecycle.
5. NIN-323 performs adversarial E2E, documents commands/migration, audits dependencies, and records acceptance evidence before NIN-317 completion.

Rollback is global and per feature: restore the prior verified ADPC payload pointer, stop ADPC-managed watchers by verified ownership, and leave project credentials/state intact. No migration step may require deleting project-local state to recover the global CLI.

## Open Questions

- Exact detached-process and start-token primitive must be proven separately for macOS and Linux in NIN-321; the contract here deliberately requires behavior, not an unverified mechanism.
- The trust distribution for checksums/signatures will follow the repository's eventual release host; v1 pinned-source identity and mandatory digest verification remain the safe default.
- A minimum polling interval must be selected from E2E load evidence; it must be positive, bounded, and default to 5m.

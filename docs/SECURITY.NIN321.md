# Security Audit — NIN-321 ADPC watcher lifecycle

## Scope

- Issue: NIN-321
- Components: detached watcher supervisor, project hashing, PID/start-token/CWD ownership, locks, XDG logs/inventory, stop/restart/status/list, UTC rendering
- Date: 2026-12-02

## Controls and findings

- Project identity is SHA-256 of the canonical real CWD; symlink aliases cannot create duplicate watchers.
- Start reuse requires live PID plus a hash of PID, process start time, and command, matching owner metadata, executable/CWD, and global manifest. A live PID with mismatched token is foreign and never signaled.
- Linux CWD is read from `/proc/<pid>/cwd`; macOS uses `lsof -d cwd`. Spawns use fixed argv and explicit canonical CWD.
- Per-project state/locks remain below `.project-coordinator`; logs and inventory are private XDG state partitions by project hash.
- Exact-folder `.linear/auth.json` must exist before detach; the existing engine retains full folder-local Linear validation. Lifecycle code never opens `agent-registry.json`.
- Stop verifies ownership before SIGTERM and again before optional SIGKILL; force never crosses a stale/reused PID boundary.
- UTC `Z` timestamps are persisted; fixed UTC+8 is display-only (UTC remains available for diagnostics).

No unresolved high or critical finding is known. Residual risks: process-start identity is strong but not cryptographic; a stale lock requires inspection; abrupt power loss may leave `starting` metadata; and a process may exit between readiness and the next inventory read, which then reports stale.

## Adversarial verification

Tests cover aliases, two-project isolation, duplicate start, restart PID change, missing auth, foreign/reused PID, stale ownership, interval bounds, deterministic rendering, log partitioning, and registry immutability.

## Verification

- `npm --prefix packages/adpc run check`
- `npm --prefix integrations/linear-watcher run check`
- lifecycle two-project/duplicate-start/restart E2E
- npm audit for both packages
- OpenSpec strict validation and changed-path review

# Security Audit — NIN-312 Linear automation watcher

## Scope

- Issue: NIN-312, children NIN-313 through NIN-316
- Repository: `nine-ai-2046-1/agent-driven-project-coordinator`
- Branch: `dev/automated-flow`
- Date: 2026-12-02
- Reviewer: project-coordinator worker session

## Method

- [x] Threat surface enumerated: Linear/OpenCode subprocesses, argv, registry, state and lock files.
- [x] Dependencies and pinning checked: only TypeScript and Node types as dev dependencies; `npm audit` reports zero findings.
- [x] Input validation and output handling checked: runtime schemas reject malformed IDs, state, registry, sessions, dates and intervals.
- [x] Secrets and credentials handling checked: watcher requires exact target-folder `.linear/auth.json`; it never reads token contents or searches fallback folders.
- [x] Least privilege checked: child processes use fixed argument arrays; registry and auth files are read-only; state is mode 0600 under an ignored runtime directory.
- [x] Adversarial challenge performed: assumed every external JSON file, identifier and subprocess could be hostile.

## Findings

| Severity | Location | Problem | Impact | Remediation | Status |
| --- | --- | --- | --- | --- | --- |
| High | `src/linear.ts` | A missing local auth file could otherwise fall through to global Linear discovery. | Wrong-account polling or dispatch. | Require the repository's `.linear/auth.json`, validate it with `linear auth status` and `linear me`, and exit before poll/dispatch. | Fixed; tested |
| High | `src/process.ts`, `src/dispatch.ts` | Shell strings could permit identifier/comment command injection. | Arbitrary process execution. | All subprocesses use `spawn` with `shell: false` and fixed argument arrays; exact injection fixture passes. | Fixed; tested |
| Medium | `src/process.ts` | Concurrent runs or partial state writes could duplicate work/corrupt dedupe state. | Duplicate notifications or hard restart. | Exclusive `O_EXCL` lock plus 0600 temp file, fsync, and atomic rename. | Fixed; tested |
| Medium | `src/validate.ts` | Poisoned registry/state JSON could route to an arbitrary session/project. | Incorrect or unauthorized OpenCode message. | Strict schema validation for project IDs, issue IDs, session IDs, status, version, dates and arrays. | Fixed; tested |
| Medium | `src/watcher.ts`, `src/dispatch.ts` | Naive polling could repeatedly push new work to a busy project. | Prompt flooding and dependency order violation. | Read-only registry capacity gate, oldest queued issue, active-as-busy, at-most-one release per poll. | Fixed; tested |
| Medium | `src/dispatch.ts`, `src/watcher.ts` | Crash after OpenCode accepts a command but before state persistence is at-least-once delivery. | Rare duplicate coordinator command after process crash. | Processed state is written immediately after success; exact UUID/issue sets dedupe normal reruns. Transactional acknowledgment is impossible across independent CLIs. | Accepted residual risk |
| Low | `src/process.ts` | A stale lock after SIGKILL prevents a later poll. | Delayed polling until operator removes a stale lock. | The fail-closed behavior avoids overlap; setup docs instruct removal only after verifying no watcher is running. Automatic stale PID removal was intentionally rejected as unsafe. | Accepted residual risk |
| Low | `src/dispatch.ts` | `active` registry state may remain stale, leaving queued work delayed. | New work starvation until registry status updates. | Busy observation is counted and E2E-tested; never bypass active capacity automatically. | Accepted with operator visibility |

## Verification evidence

- `npm audit`: 0 vulnerabilities.
- TypeScript strict build passes.
- Unit/integration/adversarial suite covers exact route mapping, pagination, local auth absence, malformed JSON/state, registry poisoning, shell injection, exclusive locking, active/busy deferral, idle release, and rerun dedupe.
- OpenSpec validation reports all planning artifacts and all tracked tasks complete.
- The implementation never writes `agent-registry.json`; test fixtures provide it as read-only input.

## Adversarial challenge summary

The reviewer attempted command substitution in issue IDs, malformed session statuses, unsupported state versions, missing folder auth, parallel watcher entry, persistent busy projects, and dispatch success followed by a repeat poll. All untrusted command material remained argv data, unsafe schemas stopped execution, concurrent entry was rejected, and normal retries were deduplicated. A cross-process crash between acceptance and acknowledgment remains the only duplicate window and is explicitly accepted.

## Residual risk

- Cross-CLI crash window provides at-least-once rather than exactly-once dispatch semantics.
- A stale lock requires operator inspection; automatic PID takeover could race and violate the single-process guarantee.
- Registry freshness is owned by the existing coordinator; the watcher intentionally treats `active` conservatively.
- Confidence: high for implemented scope, based on strict build, fake-process E2E coverage, and adversarial fixtures.

## Approval

- [x] Findings addressed or explicitly accepted.
- [x] Stakeholder implementation approval was posted on NIN-312 (`approve`).

---

# Security Audit — NIN-319 ADPC installer

## Scope

- Issue: NIN-319
- Branch: `dev/adpc-cli`
- Components: public bootstrap, TypeScript installer, versioned payload, manifests, upgrade/rollback/uninstall, diagnostics
- Date: 2026-12-02

## Threat model

Paths, environment values, downloaded archives, manifests, checksums, PIDs, existing destination files, and CLI output are untrusted. The installer is tested as a supply-chain boundary and must fail closed on path redirection, archive traversal, digest mismatch, symlink payload entries, unknown entrypoint ownership, malformed state, and concurrent installation.

## Controls

- Fixed repository allowlist for network URLs and HTTPS-only remote fetches.
- Immutable 40-character source commit required for fallback installs; branches and `latest` rejected.
- SHA-256 verification of release/source archive checksums when supplied and per-file payload verification before activation.
- No subsequently downloaded shell script is sourced or evaluated; payload is treated as data.
- XDG paths must be absolute, contained in the selected roots, current-user owned, and free of protected symlink ancestors.
- State files and logs use private temporary files and 0700/0600 modes; payload files are regular and non-symlink entries.
- Exclusive install lock, staged payload, atomic pointer/manifest writes, and verified previous-version rollback.
- Entrypoint changes require exact symlink ownership; uninstall preserves drifted user files.
- Child operations use fixed argument boundaries in the TypeScript implementation; diagnostics redact token/secret/password/authorization assignments.
- Installer commands never enumerate or access project `.linear`, `.project-coordinator`, or `agent-registry.json` paths.

## Adversarial verification

Tests challenge:

- custom XDG roots, spaces, relative-root rejection, sibling-prefix confusion;
- symlinked install ancestors and regular-file entrypoint replacement;
- traversal paths, extra/unmanifested payload files, symlink payload entries, malformed versions/digests/manifests;
- corrupted checksums preserving the current installation;
- idempotent reinstall, upgrade, rollback, project-state immutability, and drifted uninstall;
- public bootstrap local-archive E2E, bad checksum preservation, and mutable-ref rejection.

## Findings

No unresolved high or critical findings are known for the implemented scope. Medium residual risks:

1. HTTPS plus checksum controls depend on the distribution host and checksum transport; release signature verification is reserved until a trusted signing-key distribution contract is established.
2. `install.lock` is fail-closed and may require operator inspection after SIGKILL; automatic stale-lock takeover was not added because it could race another installer.
3. Archive extraction is preceded by path-list inspection but remains subject to platform `tar` behavior; per-payload regular-file and symlink validation runs after extraction in private staging before promotion.
4. A first-install failure after replacing the entrypoint but before final manifest commit restores/removes the entrypoint; abrupt power loss remains an operator-diagnosed state requiring `doctor`.

## Verification

- `npm --prefix packages/adpc run check` (strict TypeScript build and Node tests)
- `packages/adpc/test-bootstrap.sh` (fresh install, diagnostics, checksum failure, mutable-ref rejection)
- `npm audit --package-lock-only` / `npm audit`
- OpenSpec strict validation and changed-path review

---

# Security Audit — NIN-320 ADPC setup

## Scope

- Issue: NIN-320
- Components: agent CLI detection, versioned setup assets, destination maps, idempotent writes, setup manifests, diagnostics, drift/force handling
- Date: 2026-12-02

## Threat model

PATH executables, `--version` output, existing global agent configuration, setup manifests, destination symlinks, versioned payload files, and user-owned content are untrusted. Setup may affect global harness configuration and must fail closed without reading project credentials or mutating project runtime state.

## Controls

- Executable discovery uses exact PATH candidates and fixed-argument `--version` probes with `shell: false`.
- Only detected CLIs receive static integration. Missing harnesses are reported without destination creation.
- Copilot/Cursor session lifecycle is never inferred from static file support; manifests record lifecycle unsupported.
- Every payload source and destination is SHA-256 compared. Identical files do not get rewritten, backed up, or re-manifested.
- Unknown and user-modified files fail setup unless explicit force is supplied; force writes a private digest-addressed backup before replacement.
- Destinations are restricted to the exact home protocol and known harness roots. Symlink ancestry is rejected and destination files must be regular files.
- Setup obtains an exclusive global lock and preflights all detected harnesses before writes; failed transactions restore prior bytes or remove newly created files.
- Setup never enumerates project paths and has no installer/worktree references to `.linear`, `agent-registry.json`, or project `.project-coordinator` state.

## Adversarial verification

Tests cover missing CLIs, version probe failure, shell-boundary-safe discovery, late harness addition, exact no-op mtime stability, `--check` write prohibition, unknown/unmanaged files, force backups, same-content reruns, symlinked destinations, global protocol ownership across manifests, and byte-for-byte project credential/registry preservation.

## Findings

No unresolved high or critical finding is known. Accepted residual risks:

1. A process crash after a file rename but before transaction completion is recoverable from backups/restore logic only while the setup process can catch the failure; abrupt power loss may require operator comparison against `--check` and prior backups.
2. Static harness path conventions are version-sensitive. Unknown/unverified Cursor or Copilot capabilities are reported as unsupported rather than simulated, and future path/API evidence must be added with a versioned probe.
3. Executable presence plus successful/failed version probing does not authenticate the binary. The installer trusts the user's PATH by design; diagnostics include the resolved executable path and fixed-argument probe only.

## Verification

- `npm --prefix packages/adpc run check`
- `npm --prefix packages/adpc audit`
- setup unit/integration/security fixtures and packaging E2E
- OpenSpec strict validation and changed-path review

---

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

---

# Security Audit — NIN-322 coordinator adapters

## Scope

- Issue: NIN-322
- Components: OpenCode explicit session discovery/resume, project-local session metadata, watcher start/stop delegation, unsupported Copilot/Cursor lifecycle, CLI exit behavior
- Date: 2026-12-02

## Controls

- OpenCode resume uses fixed argv `opencode run --session <ses_...>` in the canonical project directory; `-c/--continue` and session creation are prohibited.
- `adpc-session.json` must be regular, user-owned, schema-valid, bound to the exact canonical CWD and harness, and refer to an ID returned by project-scoped `opencode session list --format json`.
- No fallback is made to `agent-registry.json`, worker sessions, a global “last” session, or a fresh unrelated session.
- Start calls the single NIN-321 `startWatcher` implementation. Stop calls `stopWatcher` first; session metadata is marked inactive only after watcher stop is confirmed.
- Copilot/Cursor start and stop fail with exit code 3 before any filesystem/process side effect; static setup remains independent.
- Session output diagnostics are redacted and fixed-size; shell interpolation is disabled for all OpenCode subprocesses.
- Displayed timestamps default to fixed UTC+8; persisted timestamps remain ISO UTC. P-NIN-24 monitor behavior is out of scope and absent.

## Adversarial verification

Tests cover explicit resume/no `-c`, missing metadata, malformed IDs, wrong project and harness, non-discoverable session, unsupported adapter side-effect isolation, watcher failure preventing active metadata, stop delegation, and byte-for-byte worker registry preservation.

## Findings

No unresolved high or critical finding is known. Residual risks:

1. OpenCode accepts `--session` as “continue, or create if absent”; ADPC independently requires pre-discovery in the exact project, so an absent ID cannot reach that code path.
2. If OpenCode executes `/pc-start-coordinator` and watcher start subsequently fails, the interactive session may have adopted dispatcher behavior while ADPC reports incomplete activation. Operator action is retry watcher start or run `/pc-stop-coordinator`; no false active metadata is persisted.
3. Stop deliberately performs watcher termination before the session stop prompt; if OpenCode prompt delivery fails after watcher stop, watcher state is stopped and session metadata remains active for operator recovery.

## Verification

- `npm --prefix packages/adpc run check`
- `packages/adpc/test-adapter.sh`
- watcher/setup/installer regression E2E
- both package npm audits
- OpenSpec strict validation and changed-path review

---

# Consolidated Security Review — NIN-323 ADPC delivery

## Scope and method

This review covers the public bootstrap, install/upgrade/rollback/uninstall, versioned setup, detached watcher lifecycle, bundled watcher engine, and coordinator adapters delivered by NIN-318 through NIN-322. Reviewers treated every path, manifest, archive, process identity, PATH executable, session ID, registry file, and environment-derived value as hostile. No monitor behavior from P-NIN-24/NIN-330 was reviewed or implemented.

## Security properties verified

- No-admin install: XDG/user-home destinations only; ownership and symlink ancestry checks; private staging/manifests; immutable source identity or release digest.
- Payload integrity: archive path inspection, SHA-256 release and per-file payload manifests, transactional promotion, previous-version rollback, and project-state immutability.
- Setup isolation: detected-CLI only installation, deterministic hashes, mtime-stable no-op rerun, per-harness manifests, preflight drift checks, force backups, and no project credential/registry access.
- Watcher isolation: canonical real CWD + SHA-256 project key; PID + start-time token + command/executable + CWD proof; per-project lock/state; XDG logs/inventory; no PID-only signaling; safe force boundary and failed-start cleanup.
- Auth isolation: lifecycle requires exact-project `.linear/auth.json`; bundled watcher validates folder-local Linear identity and uses fixed argv for `linear`/`opencode`.
- Adapter isolation: `opencode --session` only after exact project session-list discovery; no `-c`, no new unrelated session, strict `adpc-session.json` binding, and worker registry remains unchanged.
- Fail-closed unsupported behavior: Copilot/Cursor static setup remains available, but coordinator session lifecycle exits 3 before filesystem/process side effects.
- Privacy: token/password/secret/authorization assignment diagnostics are redacted; JSON manifests contain no token contents.
- Time: persisted timestamps remain ISO-8601 UTC; all CLI display defaults to fixed UTC+8, with UTC as an explicit diagnostic override.

## Findings

No unresolved high or critical finding was identified. Medium/low residual risks already recorded in the issue-specific audits remain accepted:

- Distribution signatures are not yet part of the trust chain; HTTPS plus SHA-256 manifest integrity depends on the release host. Add independently distributed signatures before raising production assurance.
- Stale install/setup/watcher locks fail closed and need operator inspection; automatic takeover could race a live process.
- Process identity uses PID + OS start time + command/executable + CWD, which is strong but not cryptographic.
- Power loss can leave interrupted metadata; recovery never signals an uncertain process and `doctor`/`watcher status` are required before repair.
- Watcher dispatch across external CLIs remains at-least-once across a crash window between acceptance and local acknowledgment.
- If OpenCode resumes the dispatcher successfully but watcher start fails, ADPC does not claim active state; the operator retries watcher start or explicitly stops the session. Conversely, a failed OpenCode stop prompt after watcher stop leaves active metadata for recovery.

## Adversarial and E2E evidence

- Dependency audits for ADPC and Linear watcher: 0 vulnerabilities.
- Strict TypeScript builds and unit suites cover malformed/corrupt manifests, path and sibling confusion, symlinks, archive traversal, checksum mismatch, lock contention, duplicate starts, reused PID, stale/foreign token and CWD, watcher stop/force boundaries, session confusion, shell metacharacters, no-op hashes/mtimes, and token-shaped diagnostics.
- Fresh no-admin packaged install plus doctor, setup idempotency, late/static agent behavior, two project watchers, duplicate start, list/status/stop/restart, fixed UTC+8, OpenCode existing-session resume, unsupported Copilot/Cursor exit, and project registry immutability are covered by `packages/adpc/test-*.sh`.
- `agent-registry.json`, `.linear/auth.json`, worker sessions, and unrelated project state are asserted byte-for-byte unchanged by installer/setup/lifecycle/adapter tests.
- OpenSpec strict validation, shell syntax checks, package/release manifest verification, and changed-file review complete the acceptance matrix.

## Adoption evidence

The versioned ADPC payload contains the CLI, coordinator protocol/shared assets, and compiled watcher engine. The public bootstrap installs only global ADPC assets and never project state. Users adopt with one install command, `adpc setup`, project-local existing-session metadata, `adpc pc-start-coordinator opencode`, and the documented watcher commands. See `docs/SETUP.md` for the exact flow and available commands.

---

# Security Audit — NIN-332 monitor config and exclusion

## Scope

- Issue: NIN-332
- Components: `adpc setup --agent-monitor`, XDG config, folder-local Linear project resolution, live config reads, watcher/coordinator monitor exclusion

## Findings

No unresolved high or critical findings are known. The monitor project is treated as control-plane metadata and never as task work.

Controls verified:

- Exact-folder `linear auth status` plus live `linear me` identity check, and fixed-argv project lookup, precede any config write.
- Short `24` and canonical `P-NIN-24` normalize to canonical project/provider UUID.
- Invalid/inaccessible setup preserves prior config; config is schema/owner/symlink checked and atomically replaced.
- Config content is freshly read by each watcher poll and each coordinator start/stop call.
- Monitor backlog/in-progress entries are filtered before queue/capacity/comment dispatch; previously queued monitor IDs are purged when discovered under a live config change.
- Monitor project watcher and coordinator commands are rejected with sanitized project-hash logs and no worker/session/registry mutation.
- No Agent-idle/Agent-working status query/write or status issue ID cache exists in NIN-332.
- Fixed UTC+8 is persisted only as display metadata; host timezone is not used.

## Residual risks

- If config changes during one in-flight operation, that operation uses its single validated snapshot; the next operation always reloads.
- Same-account use across multiple project folders is unsupported and intentionally has no arbitration lock.
- NIN-333 adds current-viewer, exactly-one assigned monitor issue, once-per-recurrent-tick state derivation, and status-only updates after task decisions. Warnings are fail-safe and no monitor issue is routed or cached.

## Verification

- `npm --prefix packages/adpc run check`
- `npm --prefix integrations/linear-watcher run check`
- `bash packages/adpc/test-monitor.sh`
- setup/watcher/adapter/bootstrap regressions
- npm audits and OpenSpec strict validation

---

# Security and Acceptance Review — NIN-334 agent monitor

## Scope

This final monitor review covers NIN-331 design, NIN-332 config/exclusion, and NIN-333 reconciliation. It verifies all NIN-330 acceptance: hard control-plane exclusion, live global config, exact-one status-ticket resolution, fail-safe status transitions, status-only mutation, UTC+8 display, no ticket/cache/project cross-talk, and the supported one-account/one-project-folder topology.

## Verified controls

- Config/setup: short/canonical project normalization, exact-folder auth, UUID/schema/owner/symlink checks, atomic preserve-on-error writes, fixed UTC+8 metadata, and next-invocation live reload.
- Routing: P-NIN-24 issues are filtered before queue/capacity/comment dispatch; stale queued monitor IDs are purged; watcher/adapter monitor-project starts reject; direct rejections log only sanitized identifiers/context.
- Reconciliation: each recurrent tick resolves current viewer from folder-local auth, queries the configured monitor project plus viewer, requires exactly one result, derives state after real dispatch/capacity, and performs at most one status mutation.
- Status safety: exact `Agent-idle` / `Agent-working`; same-state no-op; dry-run/one-shot no status mutation; failed update is warning; no description/comment/assignee/ID cache mutation.
- Process/concurrency: exclusive watcher poll lock prevents overlapping reconciliation; tests assert one fulfilled poll and one overlap rejection rather than two status writes.
- Isolation: two unrelated folders retain separate state/log/registry; no same-account cross-folder arbitration is built or claimed.
- Privacy/injection: fixed argv throughout; config/Linear JSON strict; token-shaped diagnostics bounded/redacted; no auth/session transcript embedded in logs.
- Time: persisted timestamps/configuredAt remain ISO UTC; fixed UTC+8 display covers normal and UTC-midnight rollover.

## Final adversarial evidence

The suites now challenge provider/canonical confusion, invalid/corrupt/symlink config, setup rollback, live add/remove config, monitor items hidden in assigned Backlog/InProgress, stale queue/comment state, direct pc/watcher monitor targeting, current-viewer change, zero/multiple tickets, reassignment, active/idle/no-flap, write failure, dry-run/one-shot behavior, overlapping recurrent polls, command arguments, token text, PID/CWD/process identity regressions, and two-project registry immutability.

No unresolved high or critical finding was identified for the monitor scope.

## Accepted residual risks

- Repeated monitor API failures leave the last operator-visible status potentially stale; the warning is observable, and making task polling depend on monitor availability was explicitly rejected.
- Reusing one Linear account across two project folders is unsupported. No distributed arbitration is attempted; both folders may compete to publish status in that unsupported topology.
- A process/config crash after a successful external status write but before local result logging retains the existing at-least-once observability boundary. Next tick compares status and avoids normal flapping.

## Verification

- ADPC strict build/tests
- watcher strict build/tests, including live transition and concurrent-poll fixtures
- `packages/adpc/test-monitor.sh` and all existing installer/setup/watcher/adapter/full E2E scripts
- npm audits: zero findings
- OpenSpec strict for the monitor change and prior ADPC changes
- shell syntax, package manifest, conflict-marker, diff, and changed-file checks

## Doubao CLI harness — threat surface and acceptance (0.3.0)

Scope: the fourth harness (`adpc watcher --harness doubao`, `integrations/linear-watcher`). Reviewed in NIN-538 (design), NIN-540 (P1), NIN-542 (P2).

### Assumed posture

- **`--permission-mode always_allow` is accepted and is the model.** The worker runs with its own permissions and no interactive approval. The boundary is therefore the workspace (`-C`), not a sandbox: a card that asks for a destructive command can get one. Compensating controls are the brief's scope, the workspace lock and the per-card record — not an OS sandbox. Running the worker under a dedicated OS user or a container remains an operator-level mitigation.
- **One conversation per project workspace.** Any other writer using the same conversation is a supported reality, not a bug: the run is recorded as `contextTrust: external-activity` (listing moved past the baseline within 120 s of the run) and the card is told so once.
- **The brief is the only trusted channel.** All Linear text — title, body, comment, author, status, timestamps — is inside `<linear-data>…</linear-data>`, with `& < >` escaped so a card cannot forge the closing tag, and with one **total** budget (`DEFAULT_MAX_EVIDENCE_CHARS = 20 000` code points, charged for the **escaped** text, so `&` → `&amp;` cannot inflate past the limit; truncated in-band with the original and escaped lengths stated), and a separate 500-character cap on the title so a pathological title cannot starve the body. The brief also states that anything the worker reads from Linear itself is data.
- **Secrets stay in the environment.** The watcher never reads or copies the Linear token into the brief, the registry or a lock file.

### Controls in this release

| Area | Control |
| --- | --- |
| Duplicate work | Per-card brief history (`recentRuns`, bounded to 12 **settled attempts** — an entry is written when an attempt settles, so 12 more attempts on one card can retire the oldest brief) checked for the same sha256 brief hash **and** the same card status; `clear-duplicate` is the recorded human exit, `--hash` matches the whole hash (never a prefix, and a missing value is an error, not "drop the newest"). A pre-0.3 hash (`hash31:`) is treated as *not comparable*, so an upgrade can re-dispatch once rather than refusing forever. Junk entries are dropped but **counted** (`recentRunsDropped`) — including a `recentRuns` field that is not an array, which is damage rather than absence — and logged as `BRIEF_HISTORY_DAMAGED` once per card and count, so a hand-edited file is visible instead of quietly making the guard blind. |
| Double writer | A `pending` is trusted for 60 s before the listing is consulted, including a pending that already names its session, which closes the resume window. A `startedAt` in the future is treated as age 0 only inside a 5-minute clock-skew tolerance; beyond that it reads as *old* and goes through the overdue exits instead of wedging. |
| Lock integrity | The holder records its resolved timeout and heartbeat on the token, and staleness is judged by the larger of the two policies, so a 60-minute run is never reclaimed by a 30-minute backstop; timings validated (`3 × heartbeat ≤ dispatch timeout`, heartbeat shortened for short cards); **both** halves of the judgement are clamped (≤ 8 h, heartbeat ≤ budget/3) — a hand-written `dispatchTimeoutMs: 1e12` on a token cannot make the lock immortal, and neither can a contender that carries the same number in its own config; mutex heartbeat re-reads identity before beating and catches its own failures (an interval callback's rejected promise would otherwise exit the process); an unreadable mutex is broken only if its **inode and** mtime are unchanged across the rename; `LockIoError` is classified separately from `LockBusy` so an IO failure can never be treated as "someone else owns it", and the two `LockBusy` kinds are distinguishable (`LOCK_BUSY` vs `LOCK_UNREADABLE`) so a permissions problem is not logged as a live owner. Both halves of that also reach the caller: `classifyLockFailure` carries the kind through, so an unreadable lock is a **refusal** (named file, one `LOCK_UNREADABLE` prefix) rather than a `workspace busy` deferral, which would have left a permissions error looking like a healthy queue that never moves. |
| Timeout | 60 min default; per-card `timeout:` label, per-workspace runtime file (re-read every tick), CLI/env. Bounds 30 s … 8 h; out-of-range values are logged and skipped. Several `timeout:` labels on one card resolve to the **largest** valid budget (a stray shorter label cannot cut a long run short), and each label that does not parse is reported; `TIMEOUT_CONFIG_IGNORED` is logged once per change, not once per card per tick. |
| Refusal visibility | Refusals are posted once per card (6-hour window) as a comment, so a silently stuck card is visible on the board rather than only in the log. |

### Accepted residual risks

- `always_allow` means a hostile card body is a prompt-injection attempt, and the fence is a mitigation, not a guarantee. The worker still holds the workspace's own authority.
- One conversation per workspace is shared state: a human using the same conversation concurrently is detected (`external-activity`) but not prevented.
- The 60-minute dispatch budget is wall-clock, not progress-aware: a wedged-but-alive run holds the workspace lock until it ends.

### Not claimed

No real-card end-to-end verification has been run against a live Linear project at the time of this writing (OpenSpec task 2.20). Until that is done, `adpc watcher start --harness doubao` should be treated as "merged", not "enabled".

# Security Audit — NIN-625 release write-back

## Scope

- Issue: NIN-625 (should-fix left open by the review of PR #46, `43a3792`)
- Repository: `nine-ai-2046-1/agent-driven-project-coordinator`, branches `fix/release-write-back-guard` (PR #47) and `test/reader-dropped-record-contract` (PR #48)
- Date: 2026-12-18
- Reviewer: project-coordinator worker session (doubao harness)

## Method

- [x] Threat surface enumerated: `agent-registry.json` as a shared, operator-writable file; the read → decide → write
      sequence in `releaseClaim`; the log line the refusal prints.
- [x] Dependencies and pinning checked: no dependency added or changed.
- [x] Input validation and output handling checked: the new code reads `schemaVersion` and the raw record count from a
      file it does not own, and prints one of them.
- [x] Secrets and credentials handling checked: no credential, token or `pending` payload is read, printed or copied;
      the refusal path performs no I/O at all.
- [x] Least privilege checked: no new subprocess, no new file, no new path; the change removes writes rather than adding them.
- [x] Adversarial challenge performed: treated the registry as hostile, the log as an output channel, and the two writers
      (OpenCode release, Doubao adapter) as concurrent.

## Findings

| Severity | Location | Problem | Impact | Remediation | Status |
| --- | --- | --- | --- | --- | --- |
| Medium | `src/release.ts` (was `:78`, `:84-91`) | The v1 parsed view was written back over the raw file, so any record the reader dropped was deleted with its `pending` intent and the `schemaVersion` marker plus every v2-only field were stripped. Reachable since #46 turned the drop into a non-throwing path. | Permanent loss of an in-flight dispatch's intent, and a registry the v2 store then refuses to read — a card can be re-dispatched by a second writer, i.e. duplicate work. | Refuse the write-back when a `schemaVersion` marker is present or the raw record count exceeds the parsed one; the file is left byte-identical and the refusal is logged with its reason. | Fixed; tested |
| Low | `src/release.ts` (`detail`) | The refusal printed `schemaVersion` raw, and that value comes from a file anyone in the workspace can write. | Log-line forgery (`"2\nlinear-watcher: REGISTRY_RELEASED …"`) or log flooding with a multi-megabyte value. | `label()` renders it through `JSON.stringify`, capped at 40 characters, so the line stays one bounded line. | Fixed; tested |
| Low | `src/release.ts` (`releaseClaim`) | Read → decide → write is not a compare-and-swap: a Doubao adapter write landing between the read and the rename is lost. | Lost update on a shared file — the class of bug this card is about, one layer down. | Out of scope here. The guard removes the destructive *content* of the write, not the window; closing it needs an mtime/inode or content precondition before the rename. | Accepted residual risk in this change; closed by NIN-627 (`atomicWriteJsonIf`, see the audit below) |
| Info | `src/release.ts` (`writeBackRefusal`) | A local writer could keep the marker present and make every release refuse. | Claims are cleared by the busy TTL (30 min) instead of immediately, i.e. slower, not wrong. | Nothing to do: a writer inside the 0600 workspace file is already inside the trust boundary and could write the registry directly. | Accepted |

## Residual risk

- The harness-switch case now costs time, not data: a claim that cannot be released is cleared by the busy TTL, so a card may wait one TTL (30 min default). Bounded, and the correctness of the file wins.
- A hand-edited v1 file whose records all parse is still rewritten from the parsed view (v1 fields only) — intended, unchanged, and no longer able to delete a record the reader returned.
- The read-modify-write window above is unchanged here. It is closed one layer down by NIN-627 — see the next audit.
- Confidence: high for the destructive-write path (before/after measured on the same fixture, both directions asserted byte-for-byte); medium for the concurrency note, which is reasoned, not reproduced.

## Verification

- `npm --prefix integrations/linear-watcher run build` → exit 0.
- `node --test dist/*.test.js` → 257 tests, 257 pass, 0 fail (baseline 249 on `43a3792`).
- `openspec validate watcher-release-write-back-guard --strict` → valid.
- Before/after on the same v2 fixture: `43a3792` released and left one record with no marker; the branch refuses and leaves two records, marker `2`, `pending` intact.

# Security Audit — NIN-627 release write-back CAS

## Scope

- Issue: NIN-627 (the window NIN-625 declined to close: PR #47's review left it as a residual risk and filed this card)
- Repository: `nine-ai-2046-1/agent-driven-project-coordinator`, branch `fix/release-claim-cas`, stacked on
  `fix/release-write-back-guard` (PR #47) because #47 had not merged when this card was picked up
- Date: 2026-12-18
- Reviewer: project-coordinator worker session (doubao harness)

## Method

- [x] Threat surface enumerated: `agent-registry.json` as a file with two independent writers (this release, and the
      harness adapter behind `registry-store.ts`), and the release's read → decide → write sequence over it.
- [x] Dependencies and pinning checked: no dependency added or changed; only `node:fs` / `node:fs/promises` calls the
      module already used.
- [x] Input validation and output handling checked: the only new operation on a value from the file is a byte
      comparison against what was read. The new log line prints two `Date`-derived timestamps and two integers — no
      file content, so no second forgery channel next to the one NIN-625 closed.
- [x] Secrets and credentials handling checked: nothing new is read, printed or copied; the comparison keeps the
      bytes in memory for the length of one call and does not persist them.
- [x] Least privilege checked: no new subprocess, no new path, no new file beyond the temporary `atomicWriteJson`
      already wrote; the change can only make the release write *less*.
- [x] Adversarial challenge performed: treated the registry as a file an in-workspace writer controls, and asked
      what an active adversary can still do to the release.

## Findings

| Severity | Location | Problem | Impact | Remediation | Status |
| --- | --- | --- | --- | --- | --- |
| Medium (closed) | `src/release.ts` (`releaseClaim`, was `atomicWriteJson(path, next)`) | Read → decide → write had no precondition, so any writer landing in the window was replaced by the release's older view of the file. | Lost update: the adapter's record, its `pending` intent or a refreshed `lastRun` disappear, and (before #47) the file could be left in a state the v2 store refuses. | `atomicWriteJsonIf(path, next, snapshot)` compares `ino` + `mtime` + `size` and then the bytes, immediately before the rename; a mismatch abandons the write and logs `registry-raced` with both identities. | Fixed; tested (race, deletion, no-contention, missing file) |
| Low | `src/process.ts` (`stillCurrent`) | The comparison runs one syscall before `rename`, which replaces whatever is at the path; a write landing in that gap is still lost. | Same class as the finding above, narrowed from the whole read→write path to one syscall. Not closable without a lock both writers take. | Recorded as residual risk below; the card lists cross-process locking as out of scope. | Accepted residual risk |
| Low | `src/process.ts` (`stillCurrent`) | The byte comparison re-reads the file, so a hostile writer can make one release read the file twice. | A second read of a file whose size already matched the first read; the FIFO/type guard from `readRegularFile` still applies, so no hang and no new class of file. | Nothing to do: the size is pinned by the identity check before the read, and the read keeps the `FS_DEADLINE_MS` guard. | Accepted |
| Info | `src/release.ts` (`ReleaseOptions.beforeWrite`) | The test seam runs an arbitrary function between the decision and the write. | Only reachable from code inside the process, which already holds the workspace's authority. | Documented as test-injectable, production passes nothing; the CAS does not depend on it being absent. | Accepted |

## Residual risk

- **One-syscall window.** The precondition is checked as late as `rename` allows and not later. A writer that lands
  between the check and the rename still wins the file; the release's write is then lost, not the other writer's —
  which is the direction that matters, and the opposite of the pre-NIN-627 behaviour.
- **The claim is not necessarily released.** A raced release returns `skipped`, so the claim waits for the v2 owner
  or the busy TTL (30 min default). Time, not data — the same trade NIN-625 made.
- **`writeRegistry` has the same shape.** The adapter side writes without a precondition too; this card does not touch
  it (the card lists it as out of scope), so a race the other way round — the adapter overwriting a release — is still
  possible. `registry-store.ts`'s `.bak` is the recovery, not a fix.
- Confidence: high for the closed window (the race is reproduced deterministically and asserted byte-for-byte in both
  directions); high for "no behaviour change without contention" (the pre-existing release tests are untouched and
  green); the one-syscall residue is reasoned from `rename` semantics, not measured.

## Verification

- `npm --prefix integrations/linear-watcher run build` → exit 0.
- `node --test dist/*.test.js` → 262 tests, 262 pass, 0 fail (baseline 255 on `fix/release-write-back-guard`; 7 new).
- `openspec validate watcher-release-write-back-cas --strict` → `Change 'watcher-release-write-back-cas' is valid`.
- Real execution on the built output, second writer placed in the window: `RELEASE_SKIPPED … reason=registry-raced …
  read=[mtime=… size=318] now=[mtime=… size=514]`, `{"raced":"skipped","fileIsTheAdapterVersion":true,
  "recordsAfter":2,"healthyRecordStatus":"active"}`; the control call with no second writer still releases
  (`statusAfter: "idle"`).

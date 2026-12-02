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
| High | `src/linear.ts` | A missing local auth file could otherwise fall through to global Linear discovery. | Wrong-account polling or dispatch. | Require the repository's `.linear/auth.json`, validate it with `linear auth status` and `whoami`, and exit before poll/dispatch. | Fixed; tested |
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

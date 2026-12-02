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

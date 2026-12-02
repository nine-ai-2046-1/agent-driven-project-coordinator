# Tasks

## 1. Tooling and contracts

- [x] 1.1 Create the dependency-light TypeScript project, build scripts, CLI wrapper, and verify `npm test` and `npm run build` execute successfully
- [x] 1.2 Add strict runtime parsers for CLI arguments, Linear results, registry records, and versioned state; verify malformed fixtures fail closed

## 2. Linear polling and durable state

- [x] 2.1 Implement folder-local auth preflight and paginated assigned issue/comment polling; verify missing auth, pagination, and newest-comment author cases with subprocess fixtures
- [x] 2.2 Implement atomic state reads/writes and processed-comment/pending-new-issue deduplication; verify reruns and corrupt state behavior
- [x] 2.3 Document target-folder auth and state behavior in setup documentation; verify commands match `linear --help`

## 3. Capacity-aware dispatch

- [x] 3.1 Implement read-only registry capacity evaluation and deterministic deferred queue behavior; verify busy, idle, deactivated, malformed, and stale registry fixtures
- [x] 3.2 Implement `NEW-ISSUE`, `CHECK-PROGRESS`, `FEEDBACK`, and `AGENT-LIST` routing through fixed-argument `opencode run --session`; verify exact message/ID behavior with a fake executable
- [x] 3.3 Document the supported OpenCode contact and no-registry-mutation invariant; verify documented invocations against local CLI help

## 4. Scheduling

- [x] 4.1 Implement one-shot mode, `--every` duration parsing, fixed-delay recurrence, and exclusive locking; verify invalid durations and overlapping invocation behavior
- [x] 4.2 Add watcher usage to user/setup documentation and verify examples run in dry/mock fixtures

## 5. Security and end-to-end verification

- [x] 5.1 Run threat modeling and adversarial fixtures for auth-path confusion, command injection, poisoned JSON, write failure, dispatch/state crash windows, capacity races, and queue starvation; verify every case has an expected safe outcome
- [x] 5.2 Run an end-to-end fake Linear/OpenCode integration and verify new-work deferral/release plus comment deduplication
- [x] 5.3 Write `docs/SECURITY.md` with findings, residual risk, and verification evidence; verify every raised issue is fixed or explicitly accepted

## Workflow follow-up

- Archive the OpenSpec change only after implementation review and stakeholder acceptance.

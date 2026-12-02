# Design

## Context

The repository has a shell-based installer and shared OpenCode coordinator protocol but no package runtime. The public `linear` and `opencode` CLIs expose the required JSON and scripted interfaces. NIN-313–NIN-316 define strict folder-local auth, deduplication, registry capacity gating, recurrence, security, and verification constraints; see proposal.md and the capability specs.

## Goals / Non-Goals

**Goals:**
- Keep behavior testable and dependency-light on macOS/Linux with Node.js.
- Separate pure event-state decisions from subprocess I/O.
- Fail safely on auth, malformed JSON/state, ambiguous sessions, or write failures.
- Prevent repeated `NEW-ISSUE` delivery while a matching project worker is active.

**Non-Goals:**
- Replacing the coordinator registry or dispatcher protocol.
- Running Linear CLI with credentials outside the target project folder.
- Using an OpenCode private API, daemon API, or shell interpolation.
- Managing OS service installation; recurrence is process-local through argv.

## Decisions

### TypeScript core with a thin executable shell launcher
The core uses strict TypeScript compiled to dependency-free JavaScript and Node's test runner. A shell wrapper locates the built output. Alternatives such as pure shell were rejected because JSON schema checks and atomic state logic would be error-prone; running TypeScript directly would add a runtime dependency.

### Fixed-argument subprocess boundary
Linear and OpenCode commands use `spawn`/`spawnSync` with argument arrays, fixed executables, inherited environment limited to normal operation, and an explicit validated CWD. Shell execution is disabled. JSON is parsed and shape-checked before decisions. This prevents identifiers/comments from becoming command injection input.

### Local auth gate before any state or dispatch work
`linear auth status --json` and `linear auth whoami --json` run in the target project folder. The optional `--project-dir` must be an existing directory, is resolved canonically, and must contain the local `.linear/auth.json`; no `linear --cwd` fallback or parent traversal is used. Any failure exits before runtime state changes or OpenCode calls.

### Versioned atomic watcher state
State is stored outside tracked source in a configurable runtime path, defaulting under the target coordinator workspace's `.project-coordinator/` data location rather than `agent-registry.json`. It contains schema version, processed comment IDs, queued pending project issues, and last dispatch timestamps. Writes use temp-file fsync, rename, and restrictive permissions. Corrupt/unknown state is a hard stop.

### Registry is a read-only capacity source
Each poll reads `agent-registry.json`, validates records, and selects the active matching `projectId` records. `active` is conservative busy; `idle`/`deactivated` does not claim capacity. No session or registry mutation occurs. Missing, malformed, or ambiguous records defer new work; issue-level `CHECK-*`/feedback routes remain eligible because they target existing work.

### Queue at most one project notification per eligible poll
Assigned Backlog issues are sorted by `createdAt` and numeric identifier. A busy project leaves the oldest issue pending without dispatching. Capacity release dispatches only the oldest pending project item. The item is removed only after `opencode run` exits successfully. This satisfies pstack-style prioritized, sequential progress and prevents every interval from adding more main-agent prompts.

### OpenCode main-session contact
The watcher locates the unique active dispatcher/main registry record for the matching project and executes `opencode run --session <sessionId> <notification>`. The public CLI is preferred over server APIs. Feedback routes `CHECK-PROGRESS`, `FEEDBACK`, and `AGENT-LIST` with issue IDs; new work routes `NEW-ISSUE` with canonical project ID.

### Fixed-delay recurrence and lock
`--every 5m` parses units `s/m/h/d` with a positive upper bound. A lock file acquired with `O_EXCL` prevents overlapping processes; stale-lock checks are conservative. Recurrence schedules the next poll only after the previous completes.

## Risks / Trade-offs

- [Registry status can be stale] → treat active as busy, provide stale-session-safe deferral and log the reason; require a future feedback event to make progress for control traffic.
- [A continuously active worker can starve queued work] → NIN-316 verifies bounded observations and an explicit no-starvation warning after a documented threshold; implementation never duplicates or bypasses capacity.
- [Crash after OpenCode accepts but before state write causes a retry] → minimize the window and record dispatch preparation; at-least-once acceptance is documented, while UUID-level dedupe removes steady-state repeats.
- [State location is user-local] → configurable path and setup docs avoid tracked secrets; permissions are restrictive.

## Migration Plan

1. Initialize OpenSpec and complete the change artifacts.
2. Add the package/tooling and tests, with no installer changes first.
3. Add the watcher launcher and document invocation/auth/state paths.
4. Run unit, integration, and adversarial verification; then archive only after all tasks and security findings are accepted.

Rollback is removal of the new executable/package/docs; the existing coordinator and registry remain unchanged.

## Open Questions

None. The approved safe defaults resolve registry status semantics and interval syntax for this iteration.

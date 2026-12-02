# Design

## Context

See `proposal.md` for motivation and the four monitor specs for behavior contracts. The completed ADPC CLI already centralizes global setup, detached watcher lifecycle, folder-local Linear auth, polling engine, coordinator adapters, and XDG state. The Linear monitor project is a control plane whose issues must never enter that task pipeline.

Current important boundaries:

- The watcher resolves assigned Backlog/InProgress work and dispatches notifications from a project CWD.
- `agent-registry.json` is read-only scheduling input for watcher capacity; monitor integration must not mutate it.
- `adpc setup` installs detected-agent assets and can be extended without duplicating installer ownership rules.
- Every `pc-*` command currently has its own entrypoint behavior, but monitor exclusion must be applied through one shared routing guard.
- One Linear identity corresponds to one coding-agent instance/project folder. Same-account multi-folder contention is outside the deployment model.

## Goals / Non-Goals

**Goals:**
- Persist one validated canonical monitor project globally and make its value authoritative on the next tick/command.
- Prevent monitor issues from reaching any normal task route, queue, capacity calculation, or worker session.
- Reconcile exactly one assigned user monitor ticket once per recurrent poll with minimal status writes.
- Keep reconciliation fail-safe so monitor errors never become real task work or suppress safe ordinary polling.
- Make config changes, missing ambiguity, update errors, and direct exclusions observable without secrets.

**Non-Goals:**
- Same-account multi-project locking, leader election, cross-folder status arbitration, or distributed ownership.
- Caching a monitor status issue ID across ticks.
- Mutating monitor issue assignee, title, description, comments, labels, priority, or project membership.
- Implementing P-NIN-24 monitoring assignment workflows, P-NIN-24 scheduling UI, or unrelated NIN-330+ behavior in NIN-331.
- Polling all configured monitor projects; this design supports exactly one configured monitor project.

## Decisions

### 1. Global configuration is the control-plane source of truth
Use `${XDG_CONFIG_HOME:-$HOME/.config}/adpc/config.json` with:

```json
{
  "schemaVersion": 1,
  "agentMonitor": {
    "projectNumber": 24,
    "projectId": "P-NIN-24",
    "providerProjectId": "Linear-project-UUID",
    "configuredAt": "2026-12-02T00:00:00.000Z",
    "displayTimezone": "UTC+8"
  }
}
```

`projectNumber`, `projectId`, and `providerProjectId` are persisted only after Linear resolution from the current project CWD succeeds. `configuredAt` is ISO UTC. `displayTimezone` is fixed to `UTC+8`; it is not host inferred and does not alter storage ordering.

The file is user-private, atomically replaced, owner-checked, and symlink-rejected. `adpc setup --agent-monitor 24` validates and then writes; a failed resolution leaves the prior config byte-for-byte unchanged. `--agent-monitor P-NIN-24` follows the same canonicalization path. Alternatives such as env-only config or per-project config were rejected because they could diverge between watcher and `pc-*` commands.

### 2. Fresh read at every decision boundary
Introduce one config loader used directly at:

- the beginning of every recurrent watcher poll,
- direct watcher-driven route construction,
- every `pc-*` command before issue/project resolution,
- every monitor reconciliation entry point.

The loader must parse from disk on every call. It may reuse a parsed object only within that single tick/command; it must not be stored in watcher constructor or adapter session state. This makes config enable/change/remove effective on the next invocation. Invalid config is fail-safe: no monitor status write and no monitor-derived routing; an ordinary task route may continue only where exclusion safety is preserved.

If config becomes unavailable after a monitor project was known in the same invocation, the invocation must prefer fail-safe rejection for ambiguous project references rather than continuing from stale monitor identity. This is deliberate: live reconfiguration is more important than availability of an uncertain route.

### 3. Exclusion is a shared guard, not scattered filters
Resolve one `MonitorBoundary` per tick/command from fresh config. Apply it:

1. before Linear assigned/Backlog issue candidates enter state queues,
2. before NEW-ISSUE candidate selection,
3. before project busy/capacity calculations,
4. before comment/FEEDBACK/CHECK-PROGRESS discovery,
5. before dispatcher route validation and worker/session append,
6. before any generic issue mutation helper.

A candidate is monitor-owned when either its canonical project ID or provider project ID equals the configured boundary. Issue-only direct commands resolve project once, compare, then reject. The guard returns a typed control-plane rejection and a bounded sanitized reason for global ADPC logs. This avoids inconsistent “filter every call site” implementations and makes monitor bypass tests table-driven.

### 4. Monitor status is tick-end reconciliation
Each recurrent watcher tick follows this order:

```text
read live config -> validate auth/viewer -> poll/rank ordinary work
-> apply monitor guard -> dispatch/capacity decisions -> derive desired state
-> resolve exactly one assigned monitor issue -> compare status -> at most one write
-> persist safe tick diagnostic
```

Non-recurrent one-shot behavior does not publish status unless the caller explicitly uses recurrent watcher semantics; “each recurrent tick” is the locked boundary. The tick resolves the current viewer every time from folder-local auth. It queries the monitor project and assignee each time. It never stores a status issue ID in watcher state or config.

Desired state is `Agent-working` when that tick routed/claimed relevant real work or the matching project worker record is active. Otherwise it is `Agent-idle`. A status transition is attempted once at tick end. If already equal, no Linear mutation occurs. A status write changes only `state`; it never rewrites comments, description, assignee, labels, priority, or project.

### 5. Linear operation boundaries
Setup uses a project-resolution capability that accepts short `24` or canonical `P-NIN-24` but persists canonical provider identities. Reconciliation uses explicit fixed-argv Linear commands or the existing Linear process abstraction; it must run with the project CWD so local auth is selected.

Query shape is project + current viewer assignee. The result parser requires zero, one, or multiple without silently choosing. Status lookup must use the exact names `Agent-idle` and `Agent-working`; unknown state values are diagnostics, not mapped by approximation.

The monitor issue is resolved on each tick because control tickets may be reassigned, archived, recreated, or duplicated. Caching would mask operator repair and create stale-write risk.

### 6. Error and state policy
- Config/setup validation failure: setup command non-zero; prior config preserved; no status mutation.
- Tick config/auth/viewer failure: one sanitized monitor warning; do not monitor-write. Ordinary polling may continue only if no monitor exclusion ambiguity exists.
- Zero/multiple assigned monitor tickets: no write; warning with count and current canonical project, not descriptions or personal data.
- Linear read failure: no write; warning; real task polling may continue only when the monitor guard can still establish exclusion safely.
- Status update failure: ordinary task dispatch remains completed; warning records failure; no retry loop in the same tick.
- Direct monitor route: reject/log; no spawn, append, resume, comment, or registry mutation.

No same-account multi-folder lock is created. If two folders misuse the same Linear identity, the design explicitly treats it as unsupported deployment; both may report status and later policy must address that separately.

### 7. Observability and timestamps
Global ADPC watcher logs remain partitioned by canonical project hash. Monitor warnings include event kind, canonical project, project CWD hash, issue ID when safe, count/outcome, and ISO UTC stored time. Logs omit auth content, token values, session transcripts, issue descriptions, and full environment.

All monitor-facing and diagnostic display time is formatted `YYYY-MM-DD HH:mm:ss UTC+8`. State and log ordering remain ISO-8601 UTC, preserving deterministic comparisons. Host-local timezone is never consulted.

### 8. Delivery sequence and compatibility
NIN-332 owns config + exclusion and is a prerequisite for status writes. NIN-333 owns reconciliation after NIN-332’s guards are proven. NIN-334 owns adversarial/E2E/docs and must include live config change, zero/multiple status tickets, direct route rejection, auth/update failures, no-flap transition, token redaction, UTC+8 midnight, and project cross-talk.

No change removes existing ADPC setup, watcher, or session-adapter entrypoints. `setup --agent-monitor` is additive. Existing users without monitor config continue ordinary operations; monitor reconciliation simply reports “not configured” at most once per safe diagnostic policy and performs no monitor write.

## Risks / Trade-offs

- [Stale/malformed config could omit exclusion] -> Fail closed on ambiguous routes and never retain a cached monitor value across invocations.
- [Monitor query error could leave old availability state] -> Warn; do not claim success; availability may be stale by design and operator tooling must surface warning.
- [Status flapping from busy-state timing] -> Derive once after dispatch/capacity and write only on difference.
- [Cross-project data leak through global config/logs] -> Store only canonical project metadata; partition logs by CWD hash; never store auth, issue text, or tokens.
- [Same Linear account in multiple folders causes competing status writes] -> Declare unsupported topology; no locking/arbitration in scope.
- [Direct monitor issue can bypass via legacy registry/command path] -> Central typed guard is required before every route and mutation, with adversarial bypass fixtures.
- [Config-write partial failure] -> Atomic private temp + rename and preserve prior valid config; setup must verify post-write schema.
- [Host timezone drift] -> UTC internal storage and deterministic fixed UTC+8 formatter.

## Security and Adversarial Review

Assume config files, Linear JSON, IDs, PATH executables, viewer identity, registry state, and monitor issue sets are hostile. Required challenges: short/canonical project confusion, provider ID spoofing, symlink/wrong-owner config, missing/stale/changed config, monitor issue hidden in backlog/registry/comments, direct monitor notification, capacity poisoning, zero/multiple/reassigned status tickets, auth-account change, status-write failure, token-shaped CLI errors, duplicate ticks/concurrency, and same process reading config twice across a live change.

Fail-closed invariants: monitor issues never reach normal task routing; no generic task helper mutates monitor state; no status ID or token is cached; no unsupported cross-folder lock exists; unsupported/malformed config never authorizes a route; and observer errors do not enqueue control tickets. Residual risk is stale operator availability after repeated monitor API failures, which is observable but cannot be eliminated without making real task polling depend on monitor availability.

## Migration Plan

1. NIN-332 adds XDG config schema, `--agent-monitor`, shared live loader, and central exclusion guard. Existing ADPC config without `agentMonitor` remains valid.
2. NIN-332 proves monitor issues cannot appear in queues, capacity, direct routes, or worker append paths before enabling writes.
3. NIN-333 adds tick-end viewer/status-ticket reconciliation, write-difference check, and warnings.
4. NIN-334 consolidates security tests, full E2E, UTC+8 transition fixtures, and docs; it must demonstrate config rollback and no project cross-talk.

Rollback removes the `agentMonitor` config field using the existing atomic config writer. No monitor issue is enqueued or deleted. If disabling monitor while a watcher runs, the next fresh read stops reconciliation; ordinary tasks remain under their existing lifecycle.

## Open Questions

None. The monitor project, canonicalization inputs, current-viewer lookup, once-per-tick semantics, fixed UTC+8 display, fail-safe policy, and unsupported multi-folder topology are locked by NIN-330–334.

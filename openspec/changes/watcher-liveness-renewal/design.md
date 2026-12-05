# Design

## Context

The watcher is a long-lived process that polls Linear and sends events to a single OpenCode main session.
Its only capacity signal is a local `agent-registry.json` written by the worker. Live evidence
(NIN-389, 2026-12-05) shows the signal has no expiry, so a worker that stops updating it — because it
finished, crashed, or simply forgot — holds capacity forever. The process also had no failure containment:
a single rejected promise ended polling while the heartbeat kept lying.

Constraint carried over from `coordinator-dispatch`: the watcher MUST NOT mutate the agent registry.
That rules out "expire the record in place", so freshness has to be evaluated at read time.

## Goals

- A stale `active` record must never starve the new-work queue.
- A stale `active` record must not keep the monitor stuck on `Agent-working`.
- No single poll failure may end the process.
- No dispatch may hold a poll open indefinitely: the poll stops waiting at a deadline and the child is
  signalled. (A deadline bounds waiting, not the kernel call, so this is a liveness guarantee for the loop,
  not a claim that every syscall returns.)
- Every guarantee must be provable by a test that fails on the pre-fix commit.

## Non-Goals

- Restart supervision in `watcher-child.ts` (separate concern; would change the manifest contract).
- Rewriting registry ownership so the worker heartbeats its own record (that is a worker-side change).
- Changing `mainSession()` selection semantics: a stale `active` record is still a valid dispatch target,
  which is exactly what routed `NIN-388` to the existing worker in the live run.

## Decisions

### 1. Read-time freshness, not registry mutation

`projectBusy(registry, projectId, nowMs, ttlMs)` counts a record only when `status === 'active'` **and**
`updatedAt` is within the TTL. `nowMs` and `ttlMs` are parameters so tests are deterministic. The
registry file is never written; the spec's non-mutation requirement still holds, which is why the delta
uses `MODIFIED Requirements` on the deferral clause only.

### 2. Fail open on corrupt timestamps — schema included

`Date.parse('not-a-timestamp')` is `NaN`. A `NaN` comparison would be false for "fresh", which would
silently unblock — but if implemented as `!(age > ttl)` it would silently block forever. The predicate is
written so an unparseable or missing `updatedAt` is **stale**: an unusable signal must never be the reason
work stops.

The predicate alone was not enough. `parseRegistry()` still required `updatedAt` to be ISO, so a corrupt
value threw before any freshness decision was made, and the whole poll aborted — fail-closed through a
different door. One independent review caught this by tracing `validate.ts` rather than trusting the
predicate test. `updatedAt` is therefore validated only as a non-empty string; `createdAt` on Linear
payloads keeps its strict ISO check because it is used for ordering, not liveness.

### 3. Staleness is observable

`staleActiveAgents()` lists the records the policy refused, and the poll logs one
`REGISTRY_STALE agent=<id> issues=<ids> updatedAt=<t> ttlMs=<n>` line per record. A silent unblock would
make the fix indistinguishable from a race; the log line is the operator's evidence that expiry fired.

### 4. Bounded dispatch instead of an unbounded child

`runWithTimeout(command, args, cwd, timeoutMs, graceMs)` resolves `{code, stdout, stderr, timedOut}`
instead of throwing, so callers can decide. On timeout it sends `SIGTERM`, waits `graceMs`, then
`SIGKILL`, and reports `code: 124`. `dispatchOpenCode` converts `timedOut` into
`DISPATCH_TIMEOUT: opencode dispatch exceeded <n>ms; child was terminated` so the poll fails loudly
instead of hanging and the loop's error containment takes over.

The dispatch path has three children, not one: `session list`, `session export`, and `run`. The first two
were initially left on the unbounded `checked()`, which an independent review rejected as a remaining hang
path. All three now go through `bounded()`, which shares `runWithTimeout` and maps expiry to
`DISPATCH_TIMEOUT`.

A second, subtler hang path came out of the same review: killing only the direct child leaves `opencode`'s
own descendants holding the inherited stdout/stderr pipes, so `close` never fires and the timeout never
resolves. The child is therefore spawned detached (its own process group), signalled by group
(`process.kill(-pid)`), and, if `close` still has not arrived after SIGKILL, the streams are destroyed and
the promise resolves on a short settle timer.

### 5. Loop with injected clock and tick budget

`runIntervalLoop({everyMs, worker, wait?, maxTicks?, log?})` is a separate module so it can be tested
without real sleeps: `wait` and `maxTicks` are injection points, and no trailing sleep happens after the
last allowed tick. Production passes only `everyMs` and `worker`. Failures increment a counter and print
`POLL_ERROR count=N ...`; the first success afterwards prints `POLL_RECOVERED after N consecutive failure(s)`
exactly once.

### 6. Configuration surface without manifest churn

`--busy-ttl` / `--dispatch-timeout` use the existing `parseDuration` grammar (`^\d+(s|m|h|d)$`, 1s–30d).
Because `watcher-child.ts` spawns the engine with a fixed argument list, `parseArgs` also reads
`ADPC_BUSY_TTL` / `ADPC_DISPATCH_TIMEOUT` from the environment, which the child inherits. Defaults live in
`dispatch.ts` as `DEFAULT_BUSY_TTL_MS` (30m) and `DEFAULT_DISPATCH_TIMEOUT_MS` (15m) so reconcile and
watcher cannot drift apart.

### 7. Every child on the poll path is bounded, not just `opencode`

`linear.ts` (auth check, `me`, issue list pagination, comment list) and `reconcile.ts` (monitor list and
status write) also spawn CLIs from inside the poll. A hung `linear issue list` froze the tick while the
lock file stayed held, so the loop never reached a next iteration — the same shape as the original bug.
`runLinear()` wraps every Linear call (default 120s, overridable with `ADPC_LINEAR_TIMEOUT`), and reconcile
reuses it. Monitor failures remain warnings, so a monitor hiccup still cannot stop dispatch.

Bounding each child is not sufficient on its own: `listPages()` follows `endCursor`, so a stub or a broken
API that keeps returning `hasNextPage: true` with the same cursor loops forever while every individual
child exits in time. The cursor is therefore tracked, a repeat throws
`Linear returned a repeated pagination cursor`, and the listing is capped at `MAX_LIST_PAGES = 20`
(5000 issues at 250 per page) so a pathological API returning a *new* cursor every page also terminates.

An empty `updatedAt` is corrupt rather than fatal — it is accepted as a string and treated as stale — so
there is no path where a present-but-unusable freshness signal is converted into a parse failure.

### 8. A dead session must not outrank a live coordinator

`mainSessionForIdle()` used `mainSession()`, which returns the *single* `active` record even when it is stale.
If that worker session was deleted, every dispatch threw `does not exist ... refusing to auto-create`, so the
poll failed before either queued work or the monitor update happened — starvation with a heartbeat, the same
shape as the original bug. Dispatch targets are now ordered: fresh-active owner (or fresh active records),
then `.project-coordinator/adpc-session.json`, then other non-deactivated records, then a stale record; each
candidate is tried in turn and a `SessionMissingError` logs `SESSION_MISSING` and moves to the next one. When
nothing is live the poll defers the issue instead of throwing.

For the same reason every poll-path read is descriptor-checked: `readFile` on a FIFO blocks before its own
error appears and that read happens under the poll lock, while a `stat` → `readFile` pair leaves a window in
which the path can be swapped for a FIFO. `readRegularFile()` opens with `O_NONBLOCK` and `fstat`s the
descriptor it then reads, so neither the block nor the window survives; the registry, the state file and the
coordinator session file all go through it, and an unreadable coordinator session simply drops out of the
candidate list.

### 9. One clock and one TTL everywhere

Candidate ordering must use the same `nowMs` and `busyTtlMs` as the deferral decision, otherwise a
`--busy-ttl` or `ADPC_BUSY_TTL` setting would silently stop applying to the very ordering it was meant to
control. Both are passed into `dispatchCandidates()` instead of being re-derived from defaults.

### 10. Ordering buckets, not one "stale or idle" list

Keeping expired `active` records in the same list as idle records preserved registry order, so without a
configured coordinator an expired worker could be tried before a live idle agent — the very starvation this
change removes, just moved one step. Idle and expired records are separate buckets with idle first, and every
*read or resolution* on the poll path (`realpath`/`stat` for the workspace, the project directory, the folder
auth file and the opencode session directory, plus the registry/state/session/monitor reads) goes through
`fsGuard()`, a 30s deadline.

The line is drawn by whether late completion is harmless. A deadline bounds *waiting*; it does not cancel the
call, and the work continues after the tick has given up. For reads, `stat` and `realpath` that is exactly what
is wanted — the answer is either there or the tick moves on. For the state write and the lock create it is
not: a tick that abandoned the write at the deadline while the rename landed afterwards would let the next
tick read pre-dispatch state and dispatch the same issue twice, and a create that landed after the deadline
would leave a lock nobody owns, which every later tick refuses. Those three are therefore unbounded on purpose
(§11) instead of pretending the deadline cancels them. Exhaustively, the unbounded set is:

1. the state write (`atomicWriteJson`: temp write, fsync, rename);
2. lock acquisition (`acquireLock`: create, write, close, and the cleanup unlink of the file just created);
3. lock release (`unlink` in the poll's `finally`).

Release is unbounded for the same reason as the other two: a deadline cannot cancel the call, and an abandoned
release would leave a lock every later tick refuses, which is the strand this change exists to avoid. A release
that is merely late is harmless — the file is gone either way — but a release that is *stuck* holds the tick,
and that is the price of never stranding.

Two residuals are accepted rather than fixed, and are stated here so no reader assumes they are handled:

- A descendant that calls `setsid` leaves the child's process group and therefore survives `kill(-pgid)`. The
  tick still records that dispatch as unconfirmed and does not deliver it again, so the symptom is a delegate
  finishing late, not a duplicate dispatch.
- `fsGuard` bounds waiting, not the syscall, so a read left running after its deadline can occupy a libuv
  thread-pool slot that a later write waits on. The lock is released in `finally` and reads are idempotent, so
  the next tick's work is delayed, not corrupted.
- External Linear writes (`issue status`, done by a bounded child) can land after the tick that gave up on
  them, so the monitor may briefly show a status one tick behind. The next tick re-derives it from the
  registry, so the correction is a tick away, not permanent.

### 11. The lock has one owner, and ownership is never inferred

Lock acquisition is `O_EXCL` plus a synchronous in-process reservation, and removes only the file it created
itself when initialisation fails. It does not decide from outside that an existing lock is stale.

Cross-process reclamation was built during review and then removed. "The owner is dead" is check-then-act over
a file another watcher may be re-creating at the same instant, and because a fired deadline does not cancel the
operation it raced, the verdict could be reached while the owner was still starting up — two polls, duplicate
dispatches. That is a different bug from NIN-389 (registry capacity, not lock ownership) and is tracked as
NIN-394. The cost is stated plainly: a lock orphaned by a killed watcher still needs an operator, exactly as on
`main`.

The create deliberately carries no deadline: a create that never returns leaves no lock behind, so the worst
case is one stuck tick and a visible `POLL_ERROR`-free hang, never two owners. A deadline that cannot cancel
the create would trade that for a permanent, ownerless lock.

### 12. At-most-once dispatch, and a clock that cannot lease forever

Two failure modes only appear once dispatch is time-bounded, and both were found by review rather than by the
original repro.

A timeout is not proof that nothing happened. `opencode run` may have delivered the work before the deadline
killed it; throwing would leave the issue pending and the next tick would deliver it a second time. So a
`DISPATCH_TIMEOUT` on the dispatch child is recorded as a dispatch and logged as `DISPATCH_UNCONFIRMED`. The
choice is deliberate and stated: at-most-once, because a duplicate runs a worker against an issue that is
already being handled, while an unconfirmed dispatch is visible in the log and on the issue.

Session discovery is different: `session export` timing out means "we could not find out", so it propagates
instead of being swallowed as "no such session" — otherwise a slow CLI would route the work to a stale
candidate.

Finally, freshness is bounded on both sides. `nowMs - updatedAt <= ttlMs` alone accepts a timestamp dated in
the future, whose age stays negative however much wall time passes: a corrupt clock would restore the exact
starvation this change removes. Claims more than `MAX_CLOCK_SKEW_MS` (60s) ahead are treated as stale, which
still tolerates a concurrent heartbeat written by a machine whose clock is slightly ahead.

## Risks / Trade-offs

- **A worker that legitimately runs longer than the TTL loses its capacity claim.** It must touch the
  registry record, or the deployment must raise `busyTtlMs`. Documented here rather than hidden; 30m is
  above the observed dispatch duration (9m27s for a 35-file delivery).
- **Fail-open could in theory over-dispatch** if a real worker is busy but its timestamp is corrupt. The
  registry is validated on parse, so a corrupt timestamp is already an anomaly; the alternative
  (fail-closed) is the exact bug being fixed.
- **`runWithTimeout` resolves rather than rejects**, so a caller that ignores `timedOut` would treat a
  timeout as a normal exit. `dispatchOpenCode` is the only caller and it checks the flag.

## Migration

No data migration. Existing registries keep working: a fresh `active` record behaves exactly as before;
a stale one now unblocks. Operators who want the old behaviour set a very large `--busy-ttl`.

## Verification

Falsifiable by construction, run on both the pre-fix commit and the branch:

- Harness seeds a workspace with one `active` record stamped `2026-01-01T00:00:00Z` — a fixed literal,
  not `now`-relative, so both runs start from byte-identical state — one queued new issue, and stub
  `linear`/`opencode` binaries. Pre-fix: `{"dispatches":0,"queued":1,"deferred":true}`, zero `opencode`
  calls. Fixed: `REGISTRY_STALE` + `{"dispatches":1,"queued":0,"deferred":false}`, two `opencode` calls.
- Unit tests: 14 new cases across `dispatch` (stale/fresh/boundary/corrupt), `reconcile` (stale →
  `Agent-idle` write), `process` (timeout kill + pass-through), `loop` (failure containment, recovery,
  tick budget), `watcher` (end-to-end stale dispatch, no double dispatch).
- `openspec validate --all --strict` and `npm test` in `integrations/linear-watcher`.
- Independent review by ten distinct models over the same evidence set.

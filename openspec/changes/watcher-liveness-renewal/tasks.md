# Tasks

## 1. Capacity freshness (dispatch)

- [x] 1.1 Add `LivenessPolicy` to `types.ts` and `busyTtlMs` / `dispatchTimeoutMs` to `Options`; verify `tsc` still compiles every existing call site
- [x] 1.2 Add `DEFAULT_BUSY_TTL_MS`, `DEFAULT_DISPATCH_TIMEOUT_MS`, `isFreshActive()`, `staleActiveAgents()`, and make `projectBusy()` / `nextNewIssueDispatch()` TTL-aware with `nowMs` parameters; verify a 45-minute-old `active` record yields `false` and a 1-minute-old one yields `true`
- [x] 1.3 Treat an unparseable `updatedAt` as stale; verify `projectBusy()` returns `false` for `updatedAt: 'not-a-timestamp'`
- [x] 1.4 Relax `parseRegistry()` so a non-ISO `updatedAt` is a non-empty string rather than a hard failure, and verify a poll with `updatedAt: 'garbage-timestamp'` still logs `REGISTRY_STALE` and dispatches
- [x] 1.5 Verify the TTL boundary is inclusive at the ceiling and exclusive one millisecond beyond it

## 2. Monitor convergence (reconcile)

- [x] 2.1 Thread `busyTtlMs` into `reconcileMonitor()` and switch its status decision to the freshness-aware `projectBusy()`
- [x] 2.2 Verify a stale `active` worker makes the monitor project write `Agent-idle` via `issue status NIN-200 Agent-idle --json`

## 3. Bounded dispatch and observable expiry (watcher)

- [x] 3.1 Add `runWithTimeout()` to `process.ts` (SIGTERM → grace → SIGKILL, `code: 124`, `timedOut` flag, resolves instead of throwing); verify a 60s child is killed under a 400ms budget
- [x] 3.1b Spawn detached, signal the process group, and settle the promise after SIGKILL when a descendant keeps the pipes open; verify a pipe-holding grandchild cannot stall the timeout
- [x] 3.2 Route every `dispatchOpenCode()` child through `runWithTimeout()` and raise `DISPATCH_TIMEOUT` on expiry, including the `session list` / `session export` discovery calls
- [x] 3.3 Log one `REGISTRY_STALE agent=<id> issues=<ids> updatedAt=<t> ttlMs=<n>` line per refused record during each poll
- [x] 3.4 Pass `busyTtlMs` into the monitor reconcile from the poll
- [x] 3.5 Verify end-to-end: a queued issue plus a stale `active` record produces exactly one `NEW-ISSUE` and does not re-dispatch on the following poll

## 4. Poll loop survives failures (cli)

- [x] 4.1 Add `loop.ts` with `runIntervalLoop({everyMs, worker, wait?, maxTicks?, log?})`; verify a throwing first tick still reaches the third tick
- [x] 4.2 Log `POLL_ERROR count=N` per failure and `POLL_RECOVERED` exactly once on recovery; verify with two consecutive failures
- [x] 4.3 Verify no trailing sleep after the last permitted tick and that one-shot (`--every` absent) behaviour is unchanged
- [x] 4.4 Replace the bare `for (;;)` in `cli.ts` with `runIntervalLoop()` and extend the usage string with `--busy-ttl` / `--dispatch-timeout`

## 5. Configuration surface

- [x] 5.1 Add `--busy-ttl` and `--dispatch-timeout` using the existing `parseDuration` grammar; verify invalid values are rejected
- [x] 5.2 Read `ADPC_BUSY_TTL` / `ADPC_DISPATCH_TIMEOUT` from the environment so the fixed `watcher-child` argument list can tune liveness without a manifest change
- [x] 5.3 Verify no `agent-registry.json` write is introduced anywhere in the watcher path

## 6. Evidence and independent verification

- [x] 6.1 Capture a pre-fix / post-fix repro pair on a byte-identical seeded workspace (fixed literal timestamp, not `now`-relative): pre-fix `{"dispatches":0,"queued":1,"deferred":true}` with zero `opencode` calls; post-fix `REGISTRY_STALE` + `{"dispatches":1,"queued":0,"deferred":false}`
- [x] 6.2 Update the nine legacy fixtures whose `updatedAt: '2026-01-01T00:00:00Z'` encoded "stale active blocks forever" as correct behaviour, and document why
- [x] 3.7 Throw on a repeated pagination cursor so per-child timeouts cannot be defeated by an endless page loop
- [x] 3.7b Cap listings at 20 pages so an ever-advancing cursor also terminates; verify the page-ceiling test
- [x] 1.6 Accept an empty `updatedAt` as corrupt-but-stale rather than a parse failure; verify empty and non-string cases
- [x] 3.8 Order dispatch targets (fresh active → configured coordinator → other records → stale record), log `SESSION_MISSING` and try the next candidate, and defer instead of throwing when nothing is live
- [x] 3.9 Require `agent-registry.json` to be a regular file before reading so a FIFO cannot block the poll under the lock
- [x] 3.10 Read every poll-path file through one descriptor-checked reader (non-blocking open + fstat) so FIFOs and check/read swaps cannot block the poll
- [x] 3.12 Route the monitor config through the same reader with `O_NOFOLLOW`, so a FIFO or a swapped-in symlink cannot reach validation
- [x] 3.13 Separate idle records from expired `active` records so a live idle agent is always tried first
- [x] 3.15 Never leave a half-initialised lock behind (unlink the file we just created) and refuse same-process concurrency synchronously; cross-process stale-lock reclaim is deliberately out of scope (NIN-394), because "the owner is dead" cannot be decided without racing that owner
- [x] 3.14 Bound every *read or resolution* on the poll path (`realpath`/`stat` in `linear.ts`, `dispatch.ts`, registry/state/session/monitor reads, handle closes) with a deadline; 3.14a state in design §10 that a deadline bounds waiting rather than cancelling the call, and that the state write and the lock create are deliberately unbounded because their late completion would duplicate work
- [x] 3.11 Pass the configured `busyTtlMs` and a single `nowMs` into candidate ordering instead of re-deriving defaults
- [x] 3.6 Bound every Linear CLI call (`runLinear`, default 120s, `ADPC_LINEAR_TIMEOUT` override) and reuse it in the monitor reconcile; verify a hung `linear me` surfaces `LINEAR_TIMEOUT` instead of freezing the tick
- [x] 6.3 Run `npm run build` and `npm test` in `integrations/linear-watcher`; verify 60/60 pass
- [x] 6.4 Run `openspec validate --all --strict`; verify the change validates
- [x] 6.5 Collect ten independent reviews from ten distinct models over the diff, tests, and repro transcript, recording each verdict with its evidence
- [x] 7.4 Record a timed-out dispatch as dispatched (`DISPATCH_UNCONFIRMED`) so the next tick cannot deliver it twice; test with two polls over a sleeping `opencode run`
- [x] 7.5 Propagate a `session export` timeout instead of reading it as a missing session
- [x] 7.6 Treat a claim dated more than 60s in the future as stale, with a boundary test

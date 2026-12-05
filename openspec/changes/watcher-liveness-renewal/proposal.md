# Proposal

## Why

A live run on a real Mac against a real Linear workspace (project `P-NIN-27`, 2026-12-05) showed the
coordinator dispatches exactly one job and then stops dispatching forever, while every health signal
still looks green:

- Poll #1 `{"dispatches":1,"queued":0,"deferred":false}` — `NIN-382` was sent, worker spawned, work delivered.
- Poll #2 `{"dispatches":0,"queued":1,"deferred":true}` — a new issue `NIN-388` was queued and never sent.
- The registry entry for that worker still said `status: active` with an `updatedAt` from 8 hours earlier.
- Manually flipping that one record `active → deactivated` made Poll #3 dispatch immediately, and `NIN-388` was answered. The pipeline was healthy the whole time; only the stale busy signal was wrong.

Three root causes, all of them "the watcher looks alive but is not working":

1. `projectBusy()` treated `status === 'active'` as busy with no expiry. The worker only clears the
   record when it remembers to; when an LLM forgets, capacity is never released and `NIN-388` starves.
2. `reconcileMonitor()` reused the same predicate, so the monitor project stayed `Agent-working` from
   01:04 until the manual registry edit — a second, permanently-wrong status.
3. The poll loop in `cli.ts` was a bare `for (;;) { await once(); await sleep(); }`. One transient
   `Fetch failed`, or one `no single active session` throw, exited the process. `watcher-child.ts` only
   recorded `status: 'failed'` and never restarted, and the heartbeat `setInterval` is decoupled from
   polling, so a dead watcher kept reporting a healthy heartbeat.

## What Changes

- Treat `active` as **fresh-only capacity**: a record blocks dispatch only while its `updatedAt` is
  within `busyTtlMs` (default 30m). Older records are logged as `REGISTRY_STALE` and dispatched past.
- An unparseable `updatedAt` is treated as stale, so a corrupt timestamp can never permanently block.
- Make the monitor reconcile use the same freshness rule, so `Agent-working` falls back to `Agent-idle`
  without human intervention.
- Bound `opencode run` with `dispatchTimeoutMs` (default 15m) via SIGTERM → 2s → SIGKILL, and surface a
  `DISPATCH_TIMEOUT` error instead of hanging a poll forever.
- Wrap the recurrent loop so a throwing tick is logged as `POLL_ERROR count=N` and the loop keeps
  scheduling; `POLL_RECOVERED` is logged once when it succeeds again.
- Expose `--busy-ttl` / `--dispatch-timeout` (and `ADPC_BUSY_TTL` / `ADPC_DISPATCH_TIMEOUT`) so a
  deployment can tune liveness without changing the manifest argument list.

## Capabilities

### New Capabilities
- `watcher-liveness`: Freshness-based capacity, bounded dispatch, and a poll loop that survives
  transient failures, each with falsifiable evidence requirements.

### Modified Capabilities
- `coordinator-dispatch` (from `linear-automation-cli`): "active status = busy" becomes "active within
  TTL = busy"; the deferral and no-starvation requirements gain an expiry bound and the registry
  non-mutation rule is preserved.

## Impact

- `integrations/linear-watcher/src/{dispatch,reconcile,process,watcher,validate,cli,types}.ts` plus a new
  `loop.ts`; `watcher.test.ts`, `dispatch.test.ts`, `reconcile.test.ts`, `process.test.ts`, new
  `loop.test.ts`; no change to `watcher-child.ts`, the watcher manifest schema, or `agent-registry.json`.
- Behaviour change for operators: a worker that silently dies no longer blocks the queue indefinitely.
  A genuinely long-running worker must touch its registry record (or raise `busyTtlMs`) to keep capacity.

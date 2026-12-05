# Spec Delta

## Purpose

Keep the coordinator's capacity signal honest: an `active` registry record is a claim with a shelf life,
not a permanent lock, and a poll failure is a logged event, not the end of the watcher.

## ADDED Requirements

### Requirement: Capacity claims expire
The watcher SHALL treat a registry record with `status: active` as claiming capacity only while its
`updatedAt` is within the configured busy TTL (default 30 minutes). Records older than the TTL SHALL NOT
block new-work dispatch.

#### Scenario: Stale active record no longer blocks
- **WHEN** a poll finds a pending new issue and the only matching record is `active` with an `updatedAt` older than the TTL
- **THEN** the watcher dispatches at most the oldest pending `NEW-ISSUE` and SHALL NOT queue behind that record

#### Scenario: Claim dated in the future
- **WHEN** an `active` record's `updatedAt` is more than a minute ahead of the poll's clock
- **THEN** the record is treated as stale and logged as `REGISTRY_STALE`, because its age can never grow and it
  would otherwise hold capacity forever

#### Scenario: Fresh active record still blocks
- **WHEN** the matching record is `active` and its `updatedAt` is within the TTL
- **THEN** the watcher queues the issue as pending and sends no `NEW-ISSUE`

#### Scenario: Corrupt timestamp fails open
- **WHEN** an `active` record's `updatedAt` cannot be parsed as a timestamp
- **THEN** the record SHALL be treated as stale, and the watcher SHALL NOT use it as a reason to stop dispatching

#### Scenario: Corrupt timestamp does not abort the poll
- **WHEN** the registry contains an `active` record whose `updatedAt` is not an ISO timestamp, including an empty string
- **THEN** the registry SHALL still parse, the poll SHALL run to completion, log `REGISTRY_STALE`, and dispatch its pending work; only a non-string value SHALL be rejected

### Requirement: Stale capacity is observable
The watcher SHALL emit one diagnosable log line per refused record on each poll, identifying the agent,
its issues, its timestamp, and the TTL in force.

#### Scenario: Stale record logged
- **WHEN** an `active` record exceeds the TTL during a poll
- **THEN** the log contains `REGISTRY_STALE` with the agent session id, issue ids, `updatedAt`, and `ttlMs`

### Requirement: Monitor status follows the same freshness rule
The monitor reconcile SHALL derive its `Agent-working` vs `Agent-idle` decision from the same freshness
predicate as dispatch, so an expired claim cannot leave the monitor project reporting work in progress.

#### Scenario: Expired claim converges to idle
- **WHEN** the monitor project is `Agent-working` and every matching `active` record exceeds the TTL
- **THEN** the watcher writes `Agent-idle` to the monitor issue without operator intervention

### Requirement: Dispatch targets outlive their records
Session resolution SHALL use the same `busyTtlMs` and clock as the deferral decision, and SHALL prefer a fresh capacity claim, then the configured coordinator session, then other
non-deactivated records, and SHALL fall back when a target session no longer exists rather than failing the
poll.

#### Scenario: Stale record points at a deleted session
- **WHEN** the only `active` record is stale and its session is gone while `.project-coordinator/adpc-session.json` names a live session
- **THEN** the poll routes the event to the configured coordinator, logs `SESSION_MISSING` for the skipped
  record, and does not throw

#### Scenario: Idle agent versus expired claim
- **WHEN** one record is merely idle and another holds an expired `active` status
- **THEN** the idle record is tried first regardless of registry order

#### Scenario: No live target
- **WHEN** no candidate session exists
- **THEN** the issue stays queued and the poll reports the deferral instead of failing

### Requirement: Every poll-path read is descriptor-checked
The watcher SHALL open every poll-path file (`agent-registry.json`, the state file,
`.project-coordinator/adpc-session.json`, the monitor config) non-blocking and type-check the open descriptor
before reading its bytes, refusing symbolic links for the monitor config, so no path in the poll can block it while the lock is held and no path can be swapped between check
and read.

#### Scenario: FIFO at a required file
- **WHEN** `agent-registry.json` or the state file is a FIFO or directory
- **THEN** the poll fails immediately with a message naming the path, instead of blocking

#### Scenario: FIFO at the coordinator session file
- **WHEN** `.project-coordinator/adpc-session.json` is a FIFO
- **THEN** that candidate is ignored, the poll completes, and the work is still dispatched or left queued

#### Scenario: Monitor config is not a regular file
- **WHEN** the monitor config path is a FIFO or a symbolic link
- **THEN** the poll fails fast with a message naming the path, and a missing config still means "no monitor"

#### Scenario: Unresponsive read or resolution
- **WHEN** a read or path resolution on the poll path does not return — resolving a path (workspace, project
  directory, folder auth, session directory) or reading the registry/state/session/monitor files
- **THEN** the tick fails with a deadline error that the loop contains, instead of freezing with the lock held.
  A deadline bounds waiting; it does not cancel the call, so only operations whose late completion is harmless
  (reads, `stat`, `realpath`, reads of state) carry one.

#### Scenario: A write that matters is not given a deadline
- **WHEN** the poll writes watcher state or creates the poll lock
- **THEN** that write blocks until it completes or throws, because a deadline there cannot cancel the write: a
  tick that gave up at the deadline while the write landed afterwards would either re-dispatch work already
  dispatched (stale state read by the next tick) or leave a lock nobody owns

#### Scenario: Path swapped between check and read
- **WHEN** a path is replaced after being opened
- **THEN** the type check still applies to the descriptor being read, so the swap cannot reach the poll

### Requirement: The poll lock has one owner at a time

Lock acquisition SHALL create the lock with an exclusive create, SHALL refuse a lock that already exists or is
being acquired by this process, and SHALL remove only the file it created itself when initialisation fails.
It SHALL NOT decide from outside that an existing lock is stale and take it over: "the owner is dead" is
check-then-act on a file another watcher may be re-creating, and a lock that is taken over while its owner
still runs produces two concurrent polls and duplicate dispatches. A lock orphaned by a killed watcher
therefore still requires an operator, exactly as before this change; safe reclamation is out of scope and
tracked separately (NIN-394). Lock creation is deliberately outside the deadline policy, because a deadline
there cannot cancel the create and would leave an ownerless lock.

#### Scenario: Lock already exists
- **WHEN** the lock file exists, whoever owns it
- **THEN** acquisition fails with the existing-file error and the tick is skipped; the file is left untouched

#### Scenario: Two concurrent ticks in one process
- **WHEN** a second acquire is attempted while this process holds the lock or is between create and write
- **THEN** it is refused synchronously, without touching the filesystem

#### Scenario: Initialisation fails after the create
- **WHEN** writing the pid into a lock this process just created fails
- **THEN** that file is removed (the descriptor is ours, so no live owner can be affected) and the error surfaces

#### Scenario: Lock orphaned by a kill
- **WHEN** a watcher is killed while holding the lock
- **THEN** later ticks skip and log the existing-file error; clearing it is an operator action and no automatic
  takeover is attempted

#### Scenario: A dispatch that times out after starting
- **WHEN** `opencode run` is terminated for exceeding the dispatch timeout
- **THEN** the issue is recorded as dispatched, `DISPATCH_UNCONFIRMED` is logged, and the next tick does not run
  it again; the alternative — leaving it pending — delivers the same work twice

#### Scenario: Session discovery times out
- **WHEN** `session export` exceeds the dispatch timeout while checking whether a candidate exists
- **THEN** the timeout propagates instead of being read as "the session does not exist", so the poll cannot fall
  through to a stale candidate

### Requirement: Dispatch is bounded in time
Each `opencode run` dispatch SHALL be terminated when it exceeds the configured dispatch timeout
(default 15 minutes), using a graceful signal followed by a forced kill, and the poll SHALL report the
timeout as an error rather than blocking.

#### Scenario: Hung dispatch is killed
- **WHEN** any dispatch child (`session list`, `session export`, or `run`) outlives the dispatch timeout
- **THEN** that child is terminated and the poll raises `DISPATCH_TIMEOUT`

#### Scenario: Pagination cannot loop forever
- **WHEN** a Linear list page reports `hasNextPage: true` with a cursor already seen in this listing
- **THEN** the listing SHALL fail with `repeated pagination cursor` instead of looping while holding the poll lock

#### Scenario: Pagination is page-capped
- **WHEN** a Linear listing returns a new cursor on every page past the page ceiling
- **THEN** the listing SHALL fail with `pagination exceeded` rather than holding the poll lock open

#### Scenario: Hung Linear call is bounded
- **WHEN** a `linear` child on the poll path (auth check, issue list, comment list, monitor read or status write) outlives its ceiling
- **THEN** the child is terminated and the poll surfaces `LINEAR_TIMEOUT` instead of holding the lock forever

#### Scenario: Normal dispatch is unaffected
- **WHEN** a dispatch child exits within the timeout
- **THEN** its exit code, stdout, and stderr are passed through unchanged

### Requirement: A failing poll does not end the watcher
The recurrent poll loop SHALL contain every tick failure, log it with a running failure count, and
continue scheduling. It SHALL log recovery once when a tick subsequently succeeds.

#### Scenario: Transient failure survived
- **WHEN** a poll throws (for example a Linear `Fetch failed`)
- **THEN** the loop logs `POLL_ERROR count=N`, the process stays alive, and the next tick still runs

#### Scenario: Recovery recorded
- **WHEN** a poll succeeds after one or more failures
- **THEN** the loop logs `POLL_RECOVERED` exactly once and resets the failure count

### Requirement: Liveness is tunable without touching the registry
The watcher SHALL accept `--busy-ttl` and `--dispatch-timeout` (and the `ADPC_BUSY_TTL` /
`ADPC_DISPATCH_TIMEOUT` environment variables) using the existing duration grammar, and SHALL NOT modify
`agent-registry.json` to enforce either bound.

#### Scenario: Environment-driven tuning
- **WHEN** the engine is spawned through `watcher-child` with a fixed argument list and `ADPC_BUSY_TTL=10m`
- **THEN** the effective TTL is ten minutes and the registry file is left untouched

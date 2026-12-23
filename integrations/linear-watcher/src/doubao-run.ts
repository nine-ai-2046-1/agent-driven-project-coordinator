import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { DEFAULT_DISPATCH_TIMEOUT_MS, SessionMissingError, type Dispatch } from './dispatch.js';
import { chatNameFor, dispatchDoubao, DoubaoListingDeferred, listDoubaoSessions, renameDoubaoSession, type DoubaoDispatchOutcome, type DoubaoVerdict, type SessionListing } from './doubao-dispatch.js';
import { LockBusy, LockIoError, acquireAll, assertAllHeld, releaseAll, type AcquireOptions } from './locks.js';
import { guardDispatch, isClosedStatus, reopenRecord, resolveUnverified, stateForVerdict, sweepRecord } from './session-lifecycle.js';
import { clearPending, pendingAgeMs, pendingOverdue, readRegistry, recordForIdentifier, rememberRun, withPending, writeRegistry, type RegistryPending, type RegistryRecordV2, type RegistryRun, type RegistryV2 } from './registry-store.js';

/**
 * One card, one dispatch — the piece that puts the record, the lock and the CLI call in the order §4.1
 * requires:
 *
 *   (cheap read) → workspace lock → issue lock → **read the registry again** → host rule → evidence →
 *   intent → call → verdict
 *
 * The workspace lock is taken **before** the issue lock and held for the whole call, so two issues in one
 * workspace serialise and the loser is `deferred: workspace busy` rather than silently dropped (task 2.7).
 * No Linear call happens inside the lock: the caller fetches the issue and the comments first.
 *
 * The registry is read twice on purpose. The first read only decides whether it is worth taking a lock; the
 * second happens **inside** both locks, because a record read before the lock is a snapshot of a different
 * moment: writing it back is a lost update, and dispatching on it is a second dispatch for a card that
 * another tick already started.
 */
export interface DoubaoRunRequest {
  /** Watcher workspace: holds `locks/` and `agent-registry.json`. */
  workspaceDir: string;
  /** The repo the worker runs in (`-C`). */
  projectWorkspace: string;
  projectId: string;
  dispatch: Dispatch;
  /** The identifier being worked, e.g. `NIN-123`. */
  identifier: string;
  cliVersion?: string;
  dryRun?: boolean;
  timeoutMs?: number;
  binary?: string;
  now?: () => number;
  host?: string;
  /** The card's status at tick time: closed cards past the grace window are swept before the guard runs. */
  cardStatus?: string;
  lockOptions?: AcquireOptions;
  /** Injected in tests; defaults to the real adapter. */
  run?: (options: { message: string; workspaceDir: string; sessionId?: string; dryRun?: boolean; timeoutMs?: number; binary?: string }) => Promise<DoubaoDispatchOutcome>;
  /** Injected in tests; defaults to `doubao --list --all --json`. */
  listing?: () => Promise<SessionListing>;
  /** Injected in tests; defaults to `doubao rename <id> "<card>"` (§2.1 rule 4). */
  rename?: (options: { sessionId: string; title: string; cwd: string; binary?: string }) => Promise<{ ok: boolean; reason?: string }>;
}

export type DoubaoRunOutcome =
  | { outcome: 'dispatched'; verdict: DoubaoVerdict; mode: 'spawn' | 'resume'; sessionId: string | null; attempt: number; note?: string }
  | { outcome: 'deferred'; reason: string }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'dry-run'; mode: 'spawn' | 'resume'; command: string[]; decision: string[] };

const REGISTRY_FILE = 'agent-registry.json';
/**
 * The window in which a `pending` marker is believed rather than resolved. Shorter than the dispatch timeout
 * by orders of magnitude: it only covers "the child has not reached its first listing yet".
 */
/**
 * §2.4.1: the second axis. `contextTrust` answers "was the context still ours when this run started", which is
 * a different question from "did the run succeed" — a successful run on a conversation a human has been using
 * is still a clean delivery, but the reader of the card deserves to know.
 *
 * 120 s matches the design: a listing's `updated_at` has second granularity and a run's own tail can land a
 * little after our baseline, so a tighter window would flag our own work.
 */
export const CONTEXT_DRIFT_MS = 120_000;

export const SETTLING_GRACE_MS = 60_000;
/**
 * Cards whose damaged brief history has already been reported, so one damaged registry logs once, not per tick.
 * Per-process on purpose: a restart re-reports once, which is acceptable for a line that names a registry defect
 * an operator has to fix anyway, and persisting it would need its own state key for one log line.
 */
const damagedHistoryWarned = new Set<string>();

function blankRecord(request: DoubaoRunRequest, host: string, at: string): RegistryRecordV2 {
  return {
    projectId: request.projectId,
    projectRef: '',
    issueIds: [request.identifier],
    sessionId: null,
    previousSessionId: null,
    previousSessionAt: null,
    title: `[${request.projectId}] ${request.identifier} — NEW-ISSUE`,
    // A record that has never run is not `active`: nothing may resume into it yet.
    state: 'unverified',
    status: 'idle',
    harness: 'doubao',
    cliVersion: request.cliVersion ?? '',
    host,
    workspace: request.projectWorkspace,
    createdAt: at,
    updatedAt: at,
    lastRun: null,
    contextBaselineAt: null,
    pending: null,
    consecutivePreempted: 0,
    lastCardStatus: null
  };
}

function runRecord(pending: RegistryPending, outcome: DoubaoDispatchOutcome, at: string): RegistryRun {
  const result = outcome.result;
  return {
    dispatchId: pending.dispatchId,
    attempt: pending.attempt,
    briefHash: pending.briefHash,
    startedAt: pending.startedAt,
    endedAt: at,
    exitCode: outcome.executed ? 0 : null,
    isError: result === null ? null : result.verdict !== 'success' && result.verdict !== 'degraded',
    subtype: result === null ? null : (result.reason === undefined ? 'success' : result.verdict),
    denials: result?.denials.length ?? 0,
    verdict: outcome.verdict,
    // Context trust is a second axis (§2.4.1): a clean exit says nothing about whether the transcript
    // still belongs to this card, so anything short of success is recorded as unknown rather than clean.
    contextTrust: outcome.verdict === 'success' ? 'clean' : 'unknown',
    errorCode: result?.codes[0] ?? null
  };
}

function briefHashOf(message: string): string {
  // A collision here would silently refuse a *new* brief, so it is a real digest, not a 32-bit fold.
  return `sha256:${createHash('sha256').update(message).digest('hex')}`;
}

/**
 * Only a hash written by this version can be compared. 0.2.x stored a 32-bit fold, and a legacy digest never
 * equals a sha256 one, so before the migration every delivered brief looked new: the upgrade could re-dispatch
 * one card once. That is why the guard ignores foreign-format history *explicitly* instead of pretending the
 * card never ran — the honest reading of "cannot compare" is "not a duplicate proof", not "same".
 */
export function isCurrentBriefHash(hash: string | null | undefined): hash is string {
  return typeof hash === 'string' && /^sha256:[0-9a-f]{64}$/.test(hash);
}

interface DeliveredBrief { briefHash: string; verdict: string; cardStatus: string | null; at: string }

/**
 * Everything this card is known to have delivered, from the bounded history plus the last run. `lastRun` is
 * folded in because a record written by an older version has no history at all, and `recentRuns` is the fix for
 * A→B→A: with only `lastRun`, running A, then B, then A again re-dispatched A.
 */
function deliveredBriefs(record: RegistryRecordV2): DeliveredBrief[] {
  // `lastRun` is folded into the history once, on read (see `normaliseRecord`), not here: folding it on every
  // call made `clear-duplicate` impossible, because the entry it had just removed came straight back.
  // A legacy hash is not comparable to a sha256 one; comparing them would only ever say "different".
  return (record.recentRuns ?? [])
    .filter((run) => isCurrentBriefHash(run.briefHash))
    .map((run) => ({ briefHash: run.briefHash, verdict: run.verdict, cardStatus: run.cardStatus, at: run.at }));
}

/** Lock failures are three different operator conversations, so the caller has to be able to tell them apart. */
export function classifyLockFailure(error: unknown): { kind: 'busy' | 'io' | 'other'; reason: string } {
  if (error instanceof LockBusy) {
    // `LockBusy` covers two different situations and only one of them is an owner. An unreadable lock file is a
    // deployment problem (permissions, disk, a directory where a file should be), so it takes the same treatment
    // as `LockIoError`: a refusal that names the file, never a silent "workspace busy" deferral — which is
    // precisely how a permissions error was able to look like a healthy queue that never moves. Its message
    // already carries the `LOCK_UNREADABLE` prefix, so the downstream formatter must not prefix it again.
    if (error.kind === 'unreadable') return { kind: 'io', reason: error.message };
    return { kind: 'busy', reason: error.message };
  }
  if (error instanceof LockIoError) {
    // A permission/IO failure is *not* another owner: releasing the lock and letting the next process in is
    // the one reaction that is unsafe, so it becomes a refusal that names the file and the errno.
    return { kind: 'io', reason: `LOCK_IO: ${error.file} (${error.code}) — the lock cannot be read on this host; fix permissions/disk before the next tick` };
  }
  return { kind: 'other', reason: error instanceof Error ? error.message : String(error) };
}

type EvidenceStep =
  | { step: 'ready'; record: RegistryRecordV2; note?: string }
  /** A refusal may still be a *fact about the record*: `updated_at` moved, so the record must be rewritten. */
  | { step: 'refused'; reason: string; record?: RegistryRecordV2 };

/**
 * §2.3.1 before any run: a `pending` or an `unverified` record is resolved against the listing first, never
 * retried on the assumption that the last attempt did nothing. The comment/git half of the retry row is
 * passed as `null` (not observed here), so the only auto-retry this adapter grants is the one the evidence
 * actually proves.
 */
async function resolveBeforeDispatch(record: RegistryRecordV2, listing: () => Promise<SessionListing>, at: string): Promise<EvidenceStep> {
  const sessionId = record.pending?.sessionId ?? record.sessionId;
  let evidence: SessionListing;
  try {
    evidence = await listing();
  } catch (error) {
    if (error instanceof DoubaoListingDeferred) evidence = { complete: false, reason: error.detail };
    else throw error;
  }
  const exit = resolveUnverified({
    sessionId,
    listing: evidence,
    baselineUpdatedAt: record.contextBaselineAt,
    // Not observed by this adapter: `null` is not `false`, so it can never authorise a retry.
    cardCommentAfterPending: null,
    gitActivityAfterPending: null
  });
  switch (exit.outcome) {
    case 'active': {
      const updatedAt = exit.sessionId === null ? null : (evidence.complete ? evidence.sessions.find((entry) => entry.sessionId === exit.sessionId)?.updatedAt ?? null : null);
      const settled = clearPending({ ...record, state: 'active', status: 'idle', sessionId: exit.sessionId, contextBaselineAt: updatedAt ?? record.contextBaselineAt }, at);
      // `updated-at-moved` is a *positive* statement that the run happened (design §2.3.1: `retry: false`).
      // Dispatching the same brief again would be a second run for work that already produced output, so this
      // path only records the finding and asks the card to report progress.
      if (exit.via === 'updated-at-moved') {
        return { step: 'refused', record: settled, reason: `PROGRESS_UNREPORTED: ${exit.sessionId} has moved past the baseline, so the last run did work; post CHECK-PROGRESS on the card instead of dispatching the same brief again` };
      }
      return { step: 'ready', record: settled };
    }
    case 'orphaned':
      // The id is gone from the listing: keep it for audit and let the guard spawn a replacement.
      return { step: 'ready', record: clearPending({ ...record, state: 'orphaned', sessionId: null, previousSessionId: sessionId, previousSessionAt: at }, at) };
    case 'unverified': {
      // §3.2 gives `preempted` one reconcile retry: the conversation was taken by another writer, so the brief
      // has to be sent again — but only while the consecutive count says so. Beyond that the card escalates
      // instead of colliding a third time.
      const preempted = record.lastRun?.verdict === 'preempted';
      const streak = record.consecutivePreempted ?? 0;
      if (preempted && streak < 2) {
        return {
          step: 'ready',
          record: clearPending({ ...record, state: 'active', status: 'idle' }, at),
          note: `PREEMPTED_RECONCILE: dispatch ${String(streak)} of 2 lost the conversation to another writer; resending the brief once`
        };
      }
      return { step: 'refused', reason: `UNVERIFIED: ${exit.reason}` };
    }
  }
}

/**
 * `contextBaselineAt` is defined as the session's `updated_at` **re-read after the run** (§2.1 rule 3), never
 * `lastRun.startedAt`: comparing the listing against our own clock is the tautology round 2 caught. When the
 * listing cannot be read, the baseline is `null` — "no baseline" is honest, and it makes the next unverified
 * resolution say "cannot compare" instead of "unchanged".
 */
async function baselineAfter(listing: () => Promise<SessionListing>, sessionId: string | null): Promise<string | null> {
  if (sessionId === null) return null;
  try {
    const evidence = await listing();
    if (!evidence.complete) return null;
    return evidence.sessions.find((entry) => entry.sessionId === sessionId)?.updatedAt ?? null;
  } catch {
    return null;
  }
}

export async function runDoubaoCard(request: DoubaoRunRequest): Promise<DoubaoRunOutcome> {
  const now = request.now ?? Date.now;
  const host = request.host ?? hostname();
  const timeoutMs = request.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
  const registryPath = `${request.workspaceDir}/${REGISTRY_FILE}`;
  const listing = request.listing ?? (async () => await listDoubaoSessions(request.binary ?? 'doubao', request.projectWorkspace, timeoutMs));

  // A cheap pre-lock read, only for `--dry-run`: it writes nothing, so it needs no lock.
  if (request.dryRun === true) {
    const read = await readRegistry(registryPath);
    if (!read.ok) return { outcome: 'refused', reason: `REGISTRY_${read.reason.toUpperCase()}: ${read.detail}` };
    const found = recordForIdentifier(read.registry, request.projectId, request.identifier, request.dispatch.kind);
    const guard = guardDispatch(found, host);
    const mode: 'spawn' | 'resume' = guard.allowed ? guard.mode : 'spawn';
    const outcome = await (request.run ?? dispatchDoubao)({ message: request.dispatch.message, workspaceDir: request.projectWorkspace, ...(mode === 'resume' && found?.sessionId ? { sessionId: found.sessionId } : {}), dryRun: true, timeoutMs, ...(request.binary === undefined ? {} : { binary: request.binary }) });
    return {
      outcome: 'dry-run',
      mode: outcome.mode,
      command: outcome.command,
      decision: [
        `scope: ${request.projectId} / ${request.identifier}`,
        `record: ${found === null ? 'none (first dispatch)' : `${found.state}, session ${found.sessionId ?? '(none)'}`}`,
        `guard: ${guard.allowed ? `allowed → ${guard.mode}` : `refused → ${guard.reason}`}`,
        `session: ${mode === 'resume' ? `resume ${found?.sessionId ?? ''} after a --list --all preflight` : 'spawn (no resumable record)'}`,
        `lock: would take locks/workspace.lock then locks/${request.identifier}.lock`,
        `transport: brief on stdin (-p -), always_allow, -C ${request.projectWorkspace}`,
        `chat name: ${mode === 'resume' ? `kept (resume ${found?.sessionId ?? ''})` : `"${chatNameFor(request.identifier)}" after the run (doubao rename)`}`,
        `record: ${read.existed ? 'rewrite' : 'create'} ${REGISTRY_FILE}`
      ]
    };
  }

  // The lock host must be the same identity the record uses: a mismatched host makes a live lock look stale.
  const locks = await acquireAll(request.workspaceDir, [request.identifier], { host, ...request.lockOptions }).catch((error: unknown) => {
    const failure = classifyLockFailure(error);
    if (failure.kind === 'other') throw error;
    return failure;
  });
  if (!Array.isArray(locks)) {
    // Deferred, never dropped: the workspace lock is the one that makes a serial second issue wait its turn.
    // An IO failure is a refusal instead, because "cannot read the lock" is not "someone else is running".
    if (locks.kind === 'busy') return { outcome: 'deferred', reason: `workspace busy: ${locks.reason}` };
    return { outcome: 'refused', reason: locks.reason };
  }

  try {
    // Inside both locks: this read is the one that may be written back.
    const read = await readRegistry(registryPath);
    if (!read.ok) return { outcome: 'refused', reason: `REGISTRY_${read.reason.toUpperCase()}: ${read.detail}` };
    const registry: RegistryV2 = read.registry;
    const at = new Date(now()).toISOString();

    const found = recordForIdentifier(registry, request.projectId, request.identifier, request.dispatch.kind);
    let record: RegistryRecordV2 | null = found;
    if (record !== null && request.cardStatus !== undefined) {
      // Retirement is decided by the status at sweep time, so a card closed and reopened inside the window
      // keeps its session (§2.3).
      record = sweepRecord(record, request.cardStatus, { nowMs: now() }).record;
      if (!isClosedStatus(request.cardStatus)) record = reopenRecord(record, now());
    }

    // A record that never reached a run has no conversation to be unverified about: `lastRun` is missing because
    // nothing has run yet, not because the record is damaged. Refusing on it deadlocked the card forever — no
    // amount of evidence can supply a field that only a finished run writes, so the first failed spawn bricked
    // the issue (NIN-846, 2026-12-23). Every other defect still refuses.
    const blockingDefects = (record?.defects ?? []).filter((defect) => !(
      defect === 'lastRun' && record?.lastRun === null && record?.sessionId === null && record?.pending?.pid == null
    ));
    if (blockingDefects.length > 0) {
      return { outcome: 'refused', reason: `RECORD_DEFECTIVE: ${request.identifier} is missing ${blockingDefects.join(', ')}; it is unverified, not a hit` };
    }

    // A `pending` this fresh is still settling: the child may be inside its first `--list`, and resolving it
    // now would read "not in the listing yet" as "never started". Deferring one tick costs nothing and is the
    // only reading that is honest at t+2s.
    //
    // This used to apply only to a pending with **no** session id. That left the resume window open: a run
    // that had just ended could be judged `unverified` on a listing whose `updated_at` had not advanced yet,
    // and the reconcile retry then started a second writer on a conversation the first one may still have been
    // flushing. The grace applies to every pending; a settled run is unaffected because it has none.
    if (record !== null && record.pending !== null && pendingAgeMs(record.pending, now()) < SETTLING_GRACE_MS) {
      return { outcome: 'deferred', reason: `PENDING_SETTLING: attempt ${String(record.pending.attempt)} started ${String(record.pending.startedAt)}; waiting for it to report before reading the listing` };
    }

    // A pending past the timeout with no id is the crash window (§2.3.1): retrying would start a second
    // conversation for a card that may already be running.
    //
    // ...unless the intent never reached a process at all. A spawn writes its pid as soon as the child exists, so
    // `pid: null` on an overdue intent is a spawn that failed before a conversation was opened — there is no
    // second writer to fear, and refusing kept the card out of service until a human edited the registry by hand.
    // Clear the dead intent and let the evidence read below decide, which is exactly its job for an unverified card.
    if (record !== null && pendingOverdue(record, now(), timeoutMs) && record.pending?.sessionId == null) {
      const deadIntent = record.pending;
      // Only a *known* age can prove a spawn died; a future `startedAt` is clock skew, and guessing that it is
      // old is exactly the blind retry the overdue refusal exists to stop.
      const intentAgeMs = deadIntent === null ? 0 : pendingAgeMs(deadIntent, now());
      if (deadIntent !== null && deadIntent.pid == null && Number.isFinite(intentAgeMs) && intentAgeMs > timeoutMs) {
        const cleared: RegistryRecordV2 = { ...record, pending: null, status: 'idle' };
        record = cleared;
        await assertAllHeld(locks);
        await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, cleared) });
      } else {
        return { outcome: 'refused', reason: `PENDING_OVERDUE: attempt ${String(record.pending?.attempt)} started ${String(record.pending?.startedAt)} and never reported a session; not retrying blindly` };
      }
    }

    // The gate runs before the evidence read: once a card has lost the same conversation twice, no amount of
    // evidence makes a third dispatch safe, and resolving first would only spend a `--list` to say so.
    const preemptedSoFar = record?.consecutivePreempted ?? 0;
    if (preemptedSoFar >= 2) {
      return { outcome: 'refused', reason: `PREEMPTED_ESCALATE: ${String(preemptedSoFar)} consecutive preemptions; a human has to close or re-session the card before another dispatch` };
    }

    // Any `pending` (overdue or not) or any `unverified` record goes through the evidence exit first: a
    // resume of an unproven conversation is the exact blind retry §2.3.1 forbids.
    let note: string | undefined;
    if (record !== null && (record.pending !== null || record.state === 'unverified')) {
      const resolved = await resolveBeforeDispatch(record, listing, at);
      if (resolved.step === 'refused') {
        // The refusal itself can be the verdict: persist what the evidence proved (e.g. the run happened),
        // then refuse. Writing it makes the next tick agree with this one instead of rediscovering it.
        if (resolved.record !== undefined) {
          await assertAllHeld(locks);
          await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, resolved.record) });
        }
        return { outcome: 'refused', reason: resolved.reason };
      }
      record = resolved.record;
      note = resolved.note;
    }


    const guard = guardDispatch(record, host);
    if (!guard.allowed) return { outcome: 'refused', reason: guard.reason };
    // A history that lost entries is a guard that lost proofs. It is said out loud once per dispatch run
    // instead of disappearing inside `parseRecentRuns`, because the symptom of the loss is "the same brief ran
    // again" — which looks like a bug in the guard, not like a damaged registry.
    if (record !== null && (record.recentRunsDropped ?? 0) > 0) {
      // Once per card per count, not once per dispatch attempt: the guard's verdict does not change between
      // ticks, so repeating the line would bury the log under a fact that has already been reported.
      const damageKey = `${request.identifier}:${String(record.recentRunsDropped)}`;
      if (!damagedHistoryWarned.has(damageKey)) {
        damagedHistoryWarned.add(damageKey);
        console.error(`linear-watcher: BRIEF_HISTORY_DAMAGED ${request.identifier} — ${String(record.recentRunsDropped)} unreadable entr(ies) in recentRuns were dropped; the duplicate guard is that much blinder`);
      }
    }
    // The same brief that already delivered, on the same card status, is not work: a resumed session would be
    // asked to do the same card twice. Both qualifiers matter — a real instruction changes the message
    // (REVISION/FEEDBACK) and a reopened or re-queued card changes the status, so only the "nobody touched it,
    // the tick came round again" case is refused.
    const briefHash = briefHashOf(request.dispatch.message);
    // Both statuses must be *known* to be equal: an unknown status cannot prove the card is unchanged, and a
    // guard that fires on "unknown" would refuse legitimate work. The history is checked, not just `lastRun`,
    // so A → B → A is refused instead of re-running A.
    if (typeof request.cardStatus === 'string') {
      const duplicate = record === null ? undefined : deliveredBriefs(record).find((entry) => entry.briefHash === briefHash && entry.cardStatus === request.cardStatus && (entry.verdict === 'success' || entry.verdict === 'degraded'));
      if (duplicate !== undefined) {
        return { outcome: 'refused', reason: `DUPLICATE_BRIEF: ${request.identifier} already ran this exact brief (${briefHash}) at ${duplicate.at ?? 'an earlier tick'} with the card still at ${request.cardStatus}; move the card or run \`watcher.sh clear-duplicate ${request.identifier} --hash ${briefHash}\` if the retry is intentional` };
      }
    }
    const mode: 'spawn' | 'resume' = guard.mode;
    const resumeId = mode === 'resume' ? record?.sessionId ?? undefined : undefined;
    // Before the run, not after: after it, the listing has moved because of us. Only meaningful for a resume
    // with a recorded baseline — a spawn has no conversation to have been used by anyone else.
    const baselineAt = record?.contextBaselineAt ?? null;
    const drift = mode === 'resume' && resumeId !== undefined && baselineAt !== null
      ? await (async (): Promise<string | null> => {
        try {
          const evidence = await listing();
          if (!evidence.complete) return null;
          const entry = evidence.sessions.find((candidate) => candidate.sessionId === resumeId);
          if (!entry) return null;
          const moved = Date.parse(entry.updatedAt ?? '');
          // `?? ''` keeps the closure type-safe; an unparseable baseline is `NaN`, which the finite check rejects.
          const baseline = Date.parse(baselineAt ?? '');
          return Number.isFinite(moved) && Number.isFinite(baseline) && moved > baseline + CONTEXT_DRIFT_MS
            ? `session ${resumeId} moved to ${entry.updatedAt} after baseline ${baselineAt}`
            : null;
        } catch { return null; }
      })()
      : null;
    const attempt = (record?.lastRun?.attempt ?? 0) + 1;
    const dispatchId = `${request.identifier}-${String(attempt)}-${String(now())}`;
    const pending: RegistryPending = {
      phase: mode === 'spawn' ? 'intent' : 'spawned',
      kind: mode,
      dispatchId,
      attempt,
      briefHash,
      // The wall clock, not the tick's frozen `now()`: this is the instant the attempt starts, and the settle
      // writes `finishedAt` from the same clock, so a recorded duration means something.
      startedAt: new Date(Date.now()).toISOString(),
      host,
      pid: null,
      sessionId: resumeId ?? null
    };

    const base = record ?? blankRecord(request, host, at);
    const withIntent = withPending(base, pending);
    // Fence before the intent marker: an intent written by a process that already lost the lock is a phantom
    // pending that the next tick has to resolve.
    await assertAllHeld(locks);
    await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, withIntent) });

    // Fence again immediately before the call: this is the one side effect that cannot be undone.
    await assertAllHeld(locks);
    let outcome: DoubaoDispatchOutcome;
    try {
      outcome = await (request.run ?? dispatchDoubao)({
        message: request.dispatch.message,
        workspaceDir: request.projectWorkspace,
        ...(resumeId === undefined ? {} : { sessionId: resumeId }),
        timeoutMs,
        ...(request.binary === undefined ? {} : { binary: request.binary })
      });
    } catch (error) {
      // A listing we could not read is a deferred tick with no side effect: the intent marker is removed,
      // because leaving it behind turns a listing outage into an `overdue` record that refuses the card.
      if (error instanceof DoubaoListingDeferred) {
        await assertAllHeld(locks);
        await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, clearPending(base, at)) });
        return { outcome: 'deferred', reason: error.detail };
      }
      if (error instanceof SessionMissingError) {
        await assertAllHeld(locks);
        // The run's own finishing time, not the tick's: `now()` is frozen at tick start, so a two-minute run
        // was recorded as started and finished in the same millisecond.
        const finishedAt = new Date(Date.now()).toISOString();
        const orphaned = clearPending({ ...withIntent, state: 'orphaned', previousSessionId: resumeId ?? null, previousSessionAt: resumeId === null ? (withIntent.previousSessionAt ?? null) : finishedAt, sessionId: null }, finishedAt);
        await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, orphaned) });
        return { outcome: 'refused', reason: `SESSION_MISSING: ${error.message}` };
      }
      throw error;
    }

    const finishedAt = new Date(Date.now()).toISOString();
    const sessionId = outcome.result?.sessionId ?? resumeId ?? null;
    const verdict: DoubaoVerdict = outcome.verdict === 'dry-run' ? 'unverified' : outcome.verdict;
    const settledRun = runRecord(pending, outcome, finishedAt);
    const clean = verdict === 'success' || verdict === 'degraded';
    // `suspect` is the echo check failing: we asked for one conversation and the CLI answered with another,
    // which means the brief landed somewhere we do not have a baseline for.
    const echoMismatch = outcome.requestedSessionId !== null && outcome.result !== null && outcome.result.sessionId !== outcome.requestedSessionId;
    settledRun.contextTrust = drift !== null ? 'external-activity' : echoMismatch ? 'suspect' : clean ? 'clean' : 'unknown';
    if (drift !== null) note = `CONTEXT_EXTERNAL_ACTIVITY: ${drift}; the brief was delivered, but the context is shared with someone else`;
    const settled: RegistryRecordV2 = rememberRun({
      ...withIntent,
      sessionId,
      state: stateForVerdict(verdict),
      status: 'idle',
      lastRun: settledRun,
      // The counter has to survive a preemption for the gate above to mean anything: `pending` is kept, so
      // `lastRun.attempt` alone cannot say whether the last two runs both lost the conversation.
      // Only a *definite* verdict clears the streak: an `unverified` run says nothing about whether the
      // conversation was taken, so resetting there would let "preempted, unverified, preempted" loop forever.
      consecutivePreempted: verdict === 'preempted' ? preemptedSoFar + 1 : verdict === 'unverified' ? preemptedSoFar : 0,
      lastCardStatus: request.cardStatus ?? null,
      ...(clean ? { contextBaselineAt: await baselineAfter(listing, sessionId) } : {})
    },
    // The history the duplicate guard reads. It has to be written on every settled run, including the
    // failures: a `preempted` brief that later succeeds must still be visible as "already sent".
    { briefHash, verdict, at: finishedAt, cardStatus: request.cardStatus ?? null });
    // An `unverified` verdict is the evidence chain, not the end of it: the pending marker stays so the next
    // tick resolves §2.3.1 against the listing instead of spawning a second conversation for this card.
    const next = verdict === 'unverified' || verdict === 'preempted' ? { ...settled } : clearPending(settled, finishedAt);
    // Fencing: every lock is re-read, not just remembered, before the verdict becomes a fact on disk.
    await assertAllHeld(locks);
    await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, next) });

    // §2.1 rule 4, second half: a card owns its conversation, so the conversation carries the card's name. It
    // runs after the registry write on purpose — the run and the session id are already facts, and a rename
    // that fails must never turn a delivered brief into a failed dispatch. Only a spawn needs it: a resume is
    // already in the conversation the spawn named.
    if (mode === 'spawn' && sessionId !== null) {
      const rename = request.rename ?? (async (options: { sessionId: string; title: string; cwd: string; binary?: string }) => await renameDoubaoSession(options));
      const renamed = await rename({ sessionId, title: chatNameFor(request.identifier), cwd: request.projectWorkspace, ...(request.binary === undefined ? {} : { binary: request.binary }) });
      if (!renamed.ok) {
        console.error(`linear-watcher: CHAT_UNNAMED ${request.identifier} — session ${sessionId} keeps its generated name (${renamed.reason ?? 'rename failed'}); rename it by hand with \`doubao rename ${sessionId} "${request.identifier}"\``);
      }
    }
    return { outcome: 'dispatched', verdict, mode: outcome.mode, sessionId, attempt, ...(note === undefined ? {} : { note }) };
  } finally {
    await releaseAll(locks);
  }
}

function upsert(agents: RegistryRecordV2[], record: RegistryRecordV2): RegistryRecordV2[] {
  const identifier = record.issueIds[0] ?? '';
  const index = agents.findIndex((agent) => agent.issueIds.includes(identifier) || (record.sessionId !== null && agent.sessionId === record.sessionId));
  if (index < 0) return [...agents, record];
  return agents.map((agent, at) => (at === index ? record : agent));
}

/**
 * The human exit from `DUPLICATE_BRIEF`. The refusal is derived from history, so the only way out used to be
 * hand-editing `agent-registry.json` — the same dead end `PREEMPTED_ESCALATE` had before `clear-streak`.
 *
 * It forgets delivered briefs and nothing else: the session, the state, the baseline and the attempt trail stay,
 * because "somebody decided to send it again" is not "this card is new". `all` clears the whole history; without
 * it only the **last** entry is dropped, which is the narrow case an operator usually means.
 */
export async function clearDuplicateBrief(workspaceDir: string, identifier: string, options: { host?: string; now?: () => number; all?: boolean; hash?: string } = {}): Promise<{ changed: boolean; reason: string }> {
  const host = options.host ?? hostname();
  const now = options.now ?? Date.now;
  const locks = await acquireAll(workspaceDir, [identifier], { host }).catch((error: unknown) => {
    const failure = classifyLockFailure(error);
    if (failure.kind === 'other') throw error;
    return failure;
  });
  if (!Array.isArray(locks)) return { changed: false, reason: failureReason(locks) };
  try {
    const path = `${workspaceDir}/${REGISTRY_FILE}`;
    const read = await readRegistry(path);
    if (!read.ok) return { changed: false, reason: `REGISTRY_${read.reason.toUpperCase()}: ${read.detail}` };
    const record = read.registry.agents.find((agent) => agent.issueIds.includes(identifier));
    if (!record) return { changed: false, reason: `NOT_FOUND: no record for ${identifier}` };
    const history = record.recentRuns ?? [];
    if (history.length === 0) return { changed: false, reason: `NO_HISTORY: ${identifier} has no recorded briefs` };
    const at = new Date(now()).toISOString();
    // `--hash` exists because "drop the last one" was the wrong default for the case the refusal is about: on
    // A → B → A the newest entry is B, so clearing it did not release A and the operator had to reach for
    // `--all`. The refusal message prints the exact hash, so the exit it names now actually works.
    //
    // The match is **exact**. It used to be `startsWith`, which made the flag quietly destructive: an empty
    // value or a bare `sha256:` prefix matched every entry and cleared the whole history — an unannounced
    // `--all` on the command that is supposed to be the narrow exit.
    let kept: typeof history;
    if (options.hash !== undefined) {
      const wanted = options.hash.trim();
      kept = history.filter((entry) => entry.briefHash !== wanted);
      if (kept.length === history.length) return { changed: false, reason: `NOT_FOUND: ${identifier} has no recorded brief matching ${wanted}` };
    } else if (options.all === true) {
      kept = [];
    } else {
      kept = history.slice(0, -1);
    }
    const dropped = history.length - kept.length;
    // `lastRun` is left alone on purpose: it is the audit trail (`REQUIRE`d by `normaliseRecord`), and nulling
    // it turned a cleared card into `RECORD_DEFECTIVE`. The guard reads `recentRuns` only.
    const next: RegistryRecordV2 = { ...record, recentRuns: kept, updatedAt: at };
    await assertAllHeld(locks);
    await writeRegistry(path, { ...read.registry, workspace: workspaceDir, agents: read.registry.agents.map((agent) => (agent === record ? next : agent)) });
    return { changed: true, reason: `CLEARED: ${identifier} forgot ${String(dropped)} brief(s); the next tick may dispatch the same brief again` };
  } finally {
    await releaseAll(locks);
  }
}

function failureReason(failure: { kind: 'busy' | 'io' | 'other'; reason: string }): string {
  if (failure.kind === 'busy') return `LOCK_BUSY: ${failure.reason}`;
  if (failure.kind === 'io') return failure.reason;
  return `LOCK_ERROR: ${failure.reason}`;
}

/**
 * The human exit from `PREEMPTED_ESCALATE` (§4.3.1 step 3 ends with "a human decided"). It only clears the
 * counter — the conversation, the state and the attempt trail stay, because the point of the escalation was
 * that somebody looked, not that the card was reset to "new".
 */
export async function clearPreemptionStreak(workspaceDir: string, identifier: string, options: { host?: string; now?: () => number } = {}): Promise<{ changed: boolean; reason: string }> {
  const host = options.host ?? hostname();
  const now = options.now ?? Date.now;
  const locks = await acquireAll(workspaceDir, [identifier], { host }).catch((error: unknown) => {
    const failure = classifyLockFailure(error);
    if (failure.kind === 'other') throw error;
    return failure;
  });
  if (!Array.isArray(locks)) return { changed: false, reason: failureReason(locks) };
  try {
    const path = `${workspaceDir}/${REGISTRY_FILE}`;
    const read = await readRegistry(path);
    if (!read.ok) return { changed: false, reason: `REGISTRY_${read.reason.toUpperCase()}: ${read.detail}` };
    const record = read.registry.agents.find((agent) => agent.issueIds.includes(identifier));
    if (!record) return { changed: false, reason: `NOT_FOUND: no record for ${identifier}` };
    const streak = record.consecutivePreempted ?? 0;
    if (streak === 0) return { changed: false, reason: `NO_STREAK: ${identifier} is already at 0` };
    const at = new Date(now()).toISOString();
    const next = { ...record, consecutivePreempted: 0, updatedAt: at };
    await assertAllHeld(locks);
    await writeRegistry(path, { ...read.registry, workspace: workspaceDir, agents: read.registry.agents.map((agent) => (agent === record ? next : agent)) });
    return { changed: true, reason: `CLEARED: ${identifier} ${String(streak)} → 0` };
  } finally {
    await releaseAll(locks);
  }
}

import { hostname } from 'node:os';
import { DEFAULT_DISPATCH_TIMEOUT_MS, SessionMissingError, type Dispatch } from './dispatch.js';
import { dispatchDoubao, DoubaoListingDeferred, listDoubaoSessions, type DoubaoDispatchOutcome, type DoubaoVerdict, type SessionListing } from './doubao-dispatch.js';
import { LockBusy, acquireAll, releaseAll, type AcquireOptions } from './locks.js';
import { guardDispatch, isClosedStatus, reopenRecord, resolveUnverified, stateForVerdict, sweepRecord } from './session-lifecycle.js';
import { adoptIdentifier, clearPending, pendingOverdue, readRegistry, recordForIdentifier, withPending, writeRegistry, type RegistryPending, type RegistryRecordV2, type RegistryRun, type RegistryV2 } from './registry-store.js';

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
}

export type DoubaoRunOutcome =
  | { outcome: 'dispatched'; verdict: DoubaoVerdict; mode: 'spawn' | 'resume'; sessionId: string | null; attempt: number; note?: string }
  | { outcome: 'deferred'; reason: string }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'dry-run'; mode: 'spawn' | 'resume'; command: string[]; decision: string[] };

const REGISTRY_FILE = 'agent-registry.json';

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
    pending: null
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
  // A cheap, stable fingerprint: the point is "same brief as last time", not cryptographic strength.
  let hash = 0;
  for (let index = 0; index < message.length; index++) hash = (hash * 31 + message.charCodeAt(index)) | 0;
  // 31-multiply, not FNV-1a: the label has to name what the code does, or the next reader "fixes" it.
  return `hash31:${(hash >>> 0).toString(16)}`;
}

type EvidenceStep =
  | { step: 'ready'; record: RegistryRecordV2; note?: string }
  | { step: 'refused'; reason: string };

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
      return {
        step: 'ready',
        record: clearPending({ ...record, state: 'active', status: 'idle', sessionId: exit.sessionId, contextBaselineAt: updatedAt ?? record.contextBaselineAt }, at),
        ...(exit.via === 'updated-at-moved' ? { note: `CHECK-PROGRESS: ${exit.sessionId} moved since the baseline; ask the card for a progress comment` } : {})
      };
    }
    case 'orphaned':
      // The id is gone from the listing: keep it for audit and let the guard spawn a replacement.
      return { step: 'ready', record: clearPending({ ...record, state: 'orphaned', sessionId: null, previousSessionId: sessionId, previousSessionAt: at }, at) };
    case 'unverified':
      return { step: 'refused', reason: `UNVERIFIED: ${exit.reason}` };
  }
}

export async function runDoubaoCard(request: DoubaoRunRequest): Promise<DoubaoRunOutcome> {
  const now = request.now ?? Date.now;
  const host = request.host ?? hostname();
  const timeoutMs = request.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
  const registryPath = `${request.workspaceDir}/${REGISTRY_FILE}`;
  const listing = request.listing ?? (async () => await listDoubaoSessions(request.binary ?? 'doubao', request.projectWorkspace, timeoutMs));
  const title = `[${request.projectId}] ${request.identifier} — NEW-ISSUE`;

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
        `record: ${read.existed ? 'rewrite' : 'create'} ${REGISTRY_FILE}`
      ]
    };
  }

  // The lock host must be the same identity the record uses: a mismatched host makes a live lock look stale.
  const locks = await acquireAll(request.workspaceDir, [request.identifier], { host, ...request.lockOptions }).catch((error: unknown) => {
    if (error instanceof LockBusy) return error;
    throw error;
  });
  if (locks instanceof LockBusy) {
    // Deferred, never dropped: the workspace lock is the one that makes a serial second issue wait its turn.
    return { outcome: 'deferred', reason: `workspace busy: ${locks.message}` };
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
    if (record !== null) record = adoptIdentifier(record, request.identifier, title, at);

    if (record?.defects?.length) {
      return { outcome: 'refused', reason: `RECORD_DEFECTIVE: ${request.identifier} is missing ${record.defects.join(', ')}; it is unverified, not a hit` };
    }

    // A pending past the timeout with no id is the crash window (§2.3.1): retrying would start a second
    // conversation for a card that may already be running.
    if (record !== null && pendingOverdue(record, now(), timeoutMs) && record.pending?.sessionId == null) {
      return { outcome: 'refused', reason: `PENDING_OVERDUE: attempt ${String(record.pending?.attempt)} started ${String(record.pending?.startedAt)} and never reported a session; not retrying blindly` };
    }

    // Any `pending` (overdue or not) or any `unverified` record goes through the evidence exit first: a
    // resume of an unproven conversation is the exact blind retry §2.3.1 forbids.
    let note: string | undefined;
    if (record !== null && (record.pending !== null || record.state === 'unverified')) {
      const resolved = await resolveBeforeDispatch(record, listing, at);
      if (resolved.step === 'refused') return { outcome: 'refused', reason: resolved.reason };
      record = resolved.record;
      note = resolved.note;
    }

    const guard = guardDispatch(record, host);
    if (!guard.allowed) return { outcome: 'refused', reason: guard.reason };
    const mode: 'spawn' | 'resume' = guard.mode;
    const resumeId = mode === 'resume' ? record?.sessionId ?? undefined : undefined;
    const attempt = (record?.lastRun?.attempt ?? 0) + 1;
    const dispatchId = `${request.identifier}-${String(attempt)}-${String(now())}`;
    const pending: RegistryPending = {
      phase: mode === 'spawn' ? 'intent' : 'spawned',
      kind: mode,
      dispatchId,
      attempt,
      briefHash: briefHashOf(request.dispatch.message),
      startedAt: at,
      host,
      pid: null,
      sessionId: resumeId ?? null
    };

    const base = record ?? blankRecord(request, host, at);
    const withIntent = withPending(base, pending);
    await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, withIntent) });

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
        await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, clearPending(base, at)) });
        return { outcome: 'deferred', reason: error.detail };
      }
      if (error instanceof SessionMissingError) {
        const finishedAt = new Date(now()).toISOString();
        const orphaned = clearPending({ ...withIntent, state: 'orphaned', previousSessionId: resumeId ?? null, previousSessionAt: resumeId === null ? (withIntent.previousSessionAt ?? null) : finishedAt, sessionId: null }, finishedAt);
        await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, orphaned) });
        return { outcome: 'refused', reason: `SESSION_MISSING: ${error.message}` };
      }
      throw error;
    }

    const finishedAt = new Date(now()).toISOString();
    const sessionId = outcome.result?.sessionId ?? resumeId ?? null;
    const verdict: DoubaoVerdict = outcome.verdict === 'dry-run' ? 'unverified' : outcome.verdict;
    const settledRun = runRecord(pending, outcome, finishedAt);
    const settled: RegistryRecordV2 = {
      ...withIntent,
      sessionId,
      state: stateForVerdict(verdict),
      status: 'idle',
      lastRun: settledRun,
      ...(verdict === 'success' || verdict === 'degraded' ? { contextBaselineAt: settledRun.startedAt } : {})
    };
    // An `unverified` verdict is the evidence chain, not the end of it: the pending marker stays so the next
    // tick resolves §2.3.1 against the listing instead of spawning a second conversation for this card.
    const next = verdict === 'unverified' || verdict === 'preempted' ? { ...settled } : clearPending(settled, finishedAt);
    // Fencing: if the beat found a different owner at this path, this process no longer speaks for the card.
    locks[0]?.assertHeld();
    await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, next) });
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

import { hostname } from 'node:os';
import { DEFAULT_DISPATCH_TIMEOUT_MS, SessionMissingError, type Dispatch } from './dispatch.js';
import { dispatchDoubao, DoubaoListingDeferred, type DoubaoDispatchOutcome, type DoubaoVerdict } from './doubao-dispatch.js';
import { LockBusy, acquireAll, releaseAll, type AcquireOptions } from './locks.js';
import { guardDispatch, isClosedStatus, reopenRecord, stateForVerdict, sweepRecord } from './session-lifecycle.js';
import { clearPending, pendingOverdue, readRegistry, recordForIdentifier, withPending, writeRegistry, type RegistryPending, type RegistryRecordV2, type RegistryRun, type RegistryV2 } from './registry-store.js';

/**
 * One card, one dispatch — the piece that puts the record, the lock and the CLI call in the order §4.1
 * requires:
 *
 *   read record → host rule → overdue pending → workspace lock → issue lock → intent → call → verdict
 *
 * The workspace lock is taken **before** the issue lock and held for the whole call, so two issues in one
 * workspace serialise and the loser is `deferred: workspace busy` rather than silently dropped (task 2.7).
 * No Linear call happens inside the lock: the caller fetches the issue and the comments first.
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
}

export type DoubaoRunOutcome =
  | { outcome: 'dispatched'; verdict: DoubaoVerdict; mode: 'spawn' | 'resume'; sessionId: string | null; attempt: number }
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
    exitCode: result?.verdict === 'success' || result?.verdict === 'degraded' ? 0 : null,
    isError: result === null ? null : result.verdict !== 'success',
    subtype: result?.verdict === 'success' ? 'success' : (result?.verdict ?? null),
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
  return `fnv1a:${(hash >>> 0).toString(16)}`;
}

export async function runDoubaoCard(request: DoubaoRunRequest): Promise<DoubaoRunOutcome> {
  const now = request.now ?? Date.now;
  const host = request.host ?? hostname();
  const timeoutMs = request.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
  const registryPath = `${request.workspaceDir}/${REGISTRY_FILE}`;

  const read = await readRegistry(registryPath);
  if (!read.ok) return { outcome: 'refused', reason: `REGISTRY_${read.reason.toUpperCase()}: ${read.detail}` };

  const registry: RegistryV2 = read.ok ? read.registry : { version: 1, schemaVersion: 2, workspace: request.workspaceDir, agents: [] };
  const found = recordForIdentifier(registry, request.projectId, request.identifier);
  const swept = found !== null && request.cardStatus !== undefined ? sweepRecord(found, request.cardStatus, { nowMs: now() }) : null;
  // A swept record whose card is open again is reopened here: retirement is decided by the status at sweep
  // time, so a card closed and reopened inside the window keeps its session (§2.3).
  const base = swept?.record ?? found;
  const existing = base !== null && request.cardStatus !== undefined && !isClosedStatus(request.cardStatus) ? reopenRecord(base, now()) : base;
  const at = new Date(now()).toISOString();

  if (existing?.defects?.length) {
    return { outcome: 'refused', reason: `RECORD_DEFECTIVE: ${request.identifier} is missing ${existing.defects.join(', ')}; it is unverified, not a hit` };
  }

  // A pending past the timeout is the crash window (§2.3.1). With no id, retrying would start a second
  // conversation for a card that may already be running: refuse and let a human read the evidence.
  if (existing && pendingOverdue(existing, now(), timeoutMs) && existing.pending?.sessionId == null) {
    return { outcome: 'refused', reason: `PENDING_OVERDUE: attempt ${String(existing.pending?.attempt)} started ${String(existing.pending?.startedAt)} and never reported a session; not retrying blindly` };
  }

  // Every forbidden arrow in §2.3 is one guard: another host (§7.2), `unverified` (blocks the issue),
  // `retired` (reopen the card instead), `orphaned` with a stale id, or a plain resume.
  const guard = guardDispatch(existing, host);
  if (!guard.allowed) return { outcome: 'refused', reason: guard.reason };
  const mode: 'spawn' | 'resume' = guard.mode;
  const resumeId = mode === 'resume' ? existing?.sessionId ?? undefined : undefined;
  const attempt = (existing?.lastRun?.attempt ?? 0) + 1;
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

  if (request.dryRun === true) {
    const outcome = await (request.run ?? dispatchDoubao)({ message: request.dispatch.message, workspaceDir: request.projectWorkspace, ...(resumeId === undefined ? {} : { sessionId: resumeId }), dryRun: true, timeoutMs, ...(request.binary === undefined ? {} : { binary: request.binary }) });
    return {
      outcome: 'dry-run',
      mode: outcome.mode,
      command: outcome.command,
      decision: [
        `scope: ${request.projectId} / ${request.identifier}`,
        `session: ${resumeId === undefined ? 'spawn (no record)' : `resume ${resumeId} after a --list --all preflight`}`,
        `attempt: ${String(attempt)}`,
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
    const record = existing ?? blankRecord(request, host, at);
    const withIntent = withPending(record, pending);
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
      // A listing we could not read is a deferred tick; a missing session is a fact about the record.
      if (error instanceof DoubaoListingDeferred) return { outcome: 'deferred', reason: error.detail };
      if (error instanceof SessionMissingError) {
        const orphaned = clearPending({ ...withIntent, state: 'orphaned', previousSessionId: resumeId ?? null, sessionId: null }, new Date(now()).toISOString());
        await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, orphaned) });
        return { outcome: 'refused', reason: `SESSION_MISSING: ${error.message}` };
      }
      throw error;
    }

    const finishedAt = new Date(now()).toISOString();
    const sessionId = outcome.result?.sessionId ?? resumeId ?? null;
    const settled = clearPending(
      {
        ...withIntent,
        sessionId,
        state: stateForVerdict(outcome.verdict),
        status: 'idle',
        lastRun: runRecord(pending, outcome, finishedAt)
      },
      finishedAt
    );
    await writeRegistry(registryPath, { ...registry, workspace: request.workspaceDir, agents: upsert(registry.agents, settled) });
    // `dry-run` never reaches here (it returns above), so narrowing is safe.
    const verdict: DoubaoVerdict = outcome.verdict === 'dry-run' ? 'unverified' : outcome.verdict;
    return { outcome: 'dispatched', verdict, mode: outcome.mode, sessionId, attempt };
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

import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_BUSY_TTL_MS, DEFAULT_DISPATCH_TIMEOUT_MS, SessionMissingError, commentDispatch, dispatchOpenCode, isFreshActive, nextNewIssueDispatch, queueNewIssues, revisionDispatch, staleActiveAgents, type Dispatch } from './dispatch.js';
import { getLatestComment, getProjectIssues, validateProjectAuth } from './linear.js';
import { acquireLock, atomicWriteJson, readJsonFile, readRegularFile, withDeadline } from './process.js';
import { DEFAULT_STATUS_POLICY, type Options, type Registry, type WatcherState } from './types.js';
import { loadValidatedState, parseRegistry } from './validate.js';
import { releaseClaim } from './release.js';
import { filterMonitorIssues, loadMonitorBoundary } from './monitor.js';
import { reconcileMonitor, type ReconcileResult } from './reconcile.js';

export interface PollResult { dispatches: number; queued: number; deferred: boolean; monitor?: ReconcileResult }

async function loadRegistry(workspaceDir: string): Promise<Registry> {
  const path = join(workspaceDir, 'agent-registry.json');
  // Reading a FIFO (or a directory) can block forever before the read's own error surfaces, and this
  // happens under the poll lock, so every poll-path read goes through the descriptor-checked reader.
  try {
    return parseRegistry(await readJsonFile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { version: 1, workspace: workspaceDir, agents: [] };
    }
    throw error;
  }
}

function removeDispatched(state: WatcherState, projectId: string, issueId: string): void {
  state.pendingNewIssues[projectId] = (state.pendingNewIssues[projectId] ?? []).filter((id) => id !== issueId);
  if (!state.dispatchedNewIssues.includes(issueId)) state.dispatchedNewIssues.push(issueId);
  state.backlogDispatched[issueId] = true;
}

/**
 * Installing 0.1.4 over 0.1.3: `dispatchedNewIssues` already holds every card ever queued, but the new
 * `backlogDispatched` gate starts empty, which would re-dispatch the whole Backlog once. Seeding it from the
 * legacy audit trail on the first tick keeps the upgrade silent; afterwards the two fields diverge on purpose
 * (the map is cleared when a card leaves the queue, the array never is).
 */
function seedLegacyDispatched(state: WatcherState): void {
  // `backlogSeeded` is the one-shot marker, not "the map happens to be empty": the map empties again
  // whenever the last queued card leaves Backlog, and re-seeding there would resurrect the old gate.
  if (state.backlogSeeded) return;
  for (const issueId of state.dispatchedNewIssues) state.backlogDispatched[issueId] = true;
  state.backlogSeeded = true;
}

/**
 * A dispatch child that times out has already been started, so it may well have delivered the work before the
 * deadline killed it. Retrying on the next tick would then run the same issue twice, which is the failure mode
 * that matters to an operator. So a `DISPATCH_TIMEOUT` on `opencode run` counts as dispatched and is logged as
 * unconfirmed; every other failure still propagates and leaves the state untouched.
 */
async function dispatchOrRecordUnconfirmed(
  candidates: string[],
  event: Dispatch,
  workspaceDir: string,
  dryRun: boolean,
  dispatchTimeoutMs: number
): Promise<boolean> {
  try {
    return await dispatchToFirstLiveSession(candidates, event, workspaceDir, dryRun, dispatchTimeoutMs) !== null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/^DISPATCH_TIMEOUT: opencode dispatch/.test(message)) throw error;
    console.error(`linear-watcher: DISPATCH_UNCONFIRMED ${event.issueId ?? event.projectId} — ${message}; recorded as dispatched so the next tick does not run it twice`);
    return true;
  }
}

export async function poll(options: Options): Promise<PollResult> {
  const auth = await validateProjectAuth(options.projectDir);
  // Path resolution is a syscall too: bound it so an unresponsive mount cannot freeze the tick.
  const workspaceDir = await withDeadline(realpath(options.workspaceDir), 30_000, 'realpath workspace');
  const projectDir = auth.dir;
  const viewer = auth.viewer;
  const registry = await loadRegistry(workspaceDir);
  const state = await loadValidatedState(options.statePath);
  const issues = await getProjectIssues(projectDir, options.projectId);
  const policy = options.statusPolicy ?? DEFAULT_STATUS_POLICY;
  const monitor = await loadMonitorBoundary(options.monitorConfigPath);
  const monitorIds = new Set(issues.filter((issue) => monitor && (issue.projectId === monitor.projectId || issue.projectId === monitor.providerProjectId)).map((issue) => issue.identifier));
  if (monitorIds.size > 0) {
    for (const [projectId, queue] of Object.entries(state.pendingNewIssues)) state.pendingNewIssues[projectId] = queue.filter((id) => !monitorIds.has(id));
    for (const issueId of monitorIds) { delete state.processedComments[issueId]; delete state.lastSeenStatus[issueId]; }
  }
  const visible = filterMonitorIssues(issues, monitor);
  if (monitor?.projectId === options.projectId) {
    state.pendingNewIssues[options.projectId] = [];
    await atomicWriteJson(options.statePath, state);
    return { dispatches: 0, queued: 0, deferred: false };
  }
  let dispatches = 0;
  const nowMs = Date.now();
  const busyTtlMs = options.busyTtlMs ?? DEFAULT_BUSY_TTL_MS;
  const dispatchTimeoutMs = options.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;

  for (const stale of staleActiveAgents(registry, options.projectId, nowMs, busyTtlMs)) {
    console.error(`linear-watcher: REGISTRY_STALE agent=${stale.sessionId} issues=${stale.issueIds.join(',')} updatedAt=${stale.updatedAt} ttlMs=${busyTtlMs} — treated as not busy so the queue keeps moving`);
  }

  seedLegacyDispatched(state);
  queueNewIssues(state, options.projectId, visible, policy);

  for (const issue of visible) {
    const previousStatus = state.lastSeenStatus[issue.identifier];
    const revision = revisionDispatch(issue, previousStatus, policy);
    // A comment is only an instruction on a status we accept feedback for; on a `Todo`, `Done` or
    // `Canceled` card a comment must stay inert, or every closed card becomes a work ticket.
    if (!revision && !policy.feedback.includes(issue.status)) continue;
    const comment = await getLatestComment(projectDir, issue.identifier);
    let event = revision;
    if (event) {
      // The rejection usually carries the "why" as a comment. Consume it now so the same instruction is
      // not delivered a second time as FEEDBACK on the next tick.
      if (comment && comment.author.id !== viewer.id) state.processedComments[issue.identifier] = comment.id;
    } else {
      event = commentDispatch(issue.identifier, viewer.id, comment, state.processedComments[issue.identifier]);
    }
    if (!event) continue;
    const candidates = await dispatchCandidates(registry, options.projectId, workspaceDir, issue.identifier, nowMs, busyTtlMs);
    if (candidates.length === 0) throw new Error(`no worker session is assigned to ${issue.identifier}`);
    if (await dispatchOrRecordUnconfirmed(candidates, event, workspaceDir, options.dryRun, dispatchTimeoutMs)) {
      if (comment && comment.author.id !== viewer.id) state.processedComments[issue.identifier] = comment.id;
      // Record the observed status together with the dispatch it caused: a throw later in the tick must not
      // leave the transition unrecorded, or the same REVISION is delivered twice.
      state.lastSeenStatus[issue.identifier] = issue.status;
      dispatches++;
      // Persist immediately: a later failure in this poll (comment fetch, monitor
      // reconcile) must not lose the record of a dispatch that already happened,
      // or the next tick will deliver the same issue twice.
      await atomicWriteJson(options.statePath, state);
    }
  }

  const event = nextNewIssueDispatch(registry, state, options.projectId, nowMs, busyTtlMs);
  if (event?.issueId) {
    const candidates = await dispatchCandidates(registry, options.projectId, workspaceDir, undefined, nowMs, busyTtlMs);
    if (await dispatchOrRecordUnconfirmed(candidates, event, workspaceDir, options.dryRun, dispatchTimeoutMs)) {
      removeDispatched(state, options.projectId, event.issueId);
      dispatches++;
      await atomicWriteJson(options.statePath, state);
    } else {
      console.error(`linear-watcher: deferring ${event.issueId} — no live coordinator/worker session in agent-registry.json or .project-coordinator/adpc-session.json`);
    }
  }

  const visibleIds = new Set(visible.map((issue) => issue.identifier));
  for (const issue of visible) state.lastSeenStatus[issue.identifier] = issue.status;
  for (const issueId of Object.keys(state.lastSeenStatus)) if (!visibleIds.has(issueId)) delete state.lastSeenStatus[issueId];
  await atomicWriteJson(options.statePath, state);
  const result: PollResult = { dispatches, queued: state.pendingNewIssues[options.projectId]?.length ?? 0, deferred: (state.pendingNewIssues[options.projectId]?.length ?? 0) > 0 };
  if (options.everyMs) result.monitor = monitor
    ? await reconcileMonitor(projectDir, viewer, monitor, registry, options.projectId, dispatches, options.dryRun, busyTtlMs)
    : { attempted: false, changed: false, issueId: null, status: null, warning: 'monitor not configured' };
  return result;
}

/**
 * Ordered dispatch targets. A *fresh* active record wins, then the configured coordinator session,
 * then any other non-deactivated record, and only then a stale active record.
 *
 * The ordering matters: a stale active record is no longer a capacity claim, so it must not outrank the
 * configured coordinator to the point where a deleted worker session makes every poll throw before any
 * work or monitor update happens (observed shape of NIN-389).
 */
export async function dispatchCandidates(
  registry: Registry,
  projectId: string,
  workspaceDir: string,
  issueId?: string,
  nowMs: number = Date.now(),
  busyTtlMs: number = DEFAULT_BUSY_TTL_MS
): Promise<string[]> {
  const agents = registry.agents.filter((agent) => agent.projectId === projectId);
  const freshActive = agents.filter((agent) => isFreshActive(agent, nowMs, busyTtlMs));
  // Idle records and expired `active` records are kept apart on purpose: an expired claim is *not* a live
  // target, so it must never be tried ahead of an agent that is merely idle and still exists.
  const idleAgents = agents.filter((agent) => agent.status !== 'deactivated' && agent.status !== 'active');
  const staleActive = agents.filter((agent) => agent.status === 'active' && !isFreshActive(agent, nowMs, busyTtlMs));
  const ordered: string[] = [];
  const push = (sessionId: string | undefined): void => { if (sessionId && !ordered.includes(sessionId)) ordered.push(sessionId); };
  if (issueId) {
    const owner = agents.find((agent) => agent.issueIds.includes(issueId) && agent.status !== 'deactivated');
    if (owner && agentFresh(owner, nowMs, busyTtlMs)) push(owner.sessionId);
  }
  for (const agent of freshActive) push(agent.sessionId);
  push(await readCoordinatorSession(workspaceDir));
  for (const agent of idleAgents) push(agent.sessionId);
  for (const agent of staleActive) push(agent.sessionId);
  if (issueId) {
    const owner = agents.find((agent) => agent.issueIds.includes(issueId) && agent.status !== 'deactivated');
    if (owner && !agentFresh(owner, nowMs, busyTtlMs)) push(owner.sessionId);
  }
  return ordered;
}

function agentFresh(agent: Registry['agents'][number], nowMs: number, busyTtlMs: number): boolean { return isFreshActive(agent, nowMs, busyTtlMs); }

async function readCoordinatorSession(workspaceDir: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readRegularFile(join(workspaceDir, '.project-coordinator', 'adpc-session.json'))) as { sessionId?: unknown };
    return typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : undefined;
  } catch { return undefined; }
}

async function dispatchToFirstLiveSession(candidates: string[], event: ReturnType<typeof nextNewIssueDispatch>, workspaceDir: string, dryRun: boolean, timeoutMs: number): Promise<string | null> {
  if (!event) return null;
  const dispatchEvent: NonNullable<ReturnType<typeof nextNewIssueDispatch>> = event;
  for (const sessionId of candidates) {
    // The claim this run owns is released the moment the run ends, so the next tick can move immediately
    // instead of waiting out the whole busy TTL. The agent's own heartbeat still wins: the release is a CAS
    // that only touches a claim written at or after this run started.
    const runStartedAtMs = Date.now();
    try {
      const exitCode = await dispatchOpenCode(sessionId, dispatchEvent, workspaceDir, dryRun, timeoutMs);
      await releaseClaim(workspaceDir, dispatchEvent.projectId, sessionId, runStartedAtMs, { kind: 'completed', exitCode }, dispatchEvent.issueId);
      return sessionId;
    } catch (error) {
      if (error instanceof SessionMissingError) {
        console.error(`linear-watcher: SESSION_MISSING ${error.sessionId} — trying the next candidate`);
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      const timedOut = message.startsWith('DISPATCH_TIMEOUT:');
      await releaseClaim(workspaceDir, dispatchEvent.projectId, sessionId, runStartedAtMs, timedOut ? { kind: 'timeout', exitCode: 124 } : { kind: 'error' }, dispatchEvent.issueId);
      throw error;
    }
  }
  return null;
}

export async function pollWithLock(options: Options): Promise<PollResult> {
  const release = await acquireLock(options.lockPath);
  try { return await poll(options); }
  finally { await release(); }
}

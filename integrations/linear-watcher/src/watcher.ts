import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { commentDispatch, dispatchOpenCode, mainSession, nextNewIssueDispatch, queueNewIssues } from './dispatch.js';
import { getAssignedIssues, getLatestComment, getViewer, validateProjectAuth } from './linear.js';
import { acquireLock, atomicWriteJson, readJsonFile } from './process.js';
import type { Options, Registry, WatcherState } from './types.js';
import { loadValidatedState, parseRegistry } from './validate.js';
import { filterMonitorIssues, loadMonitorBoundary } from './monitor.js';
import { reconcileMonitor, type ReconcileResult } from './reconcile.js';

export interface PollResult { dispatches: number; queued: number; deferred: boolean; monitor?: ReconcileResult }

async function loadRegistry(workspaceDir: string): Promise<Registry> {
  try {
    return parseRegistry(await readJsonFile(join(workspaceDir, 'agent-registry.json')));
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
}

export async function poll(options: Options): Promise<PollResult> {
  const projectDir = await validateProjectAuth(options.projectDir);
  const workspaceDir = await realpath(options.workspaceDir);
  const viewer = await getViewer(projectDir);
  const registry = await loadRegistry(workspaceDir);
  const state = await loadValidatedState(options.statePath);
  const assigned = await getAssignedIssues(projectDir, options.projectId);
  const monitor = await loadMonitorBoundary(options.monitorConfigPath);
  const monitorIds = new Set([...assigned.backlog, ...assigned.inProgress].filter((issue) => monitor && (issue.projectId === monitor.projectId || issue.projectId === monitor.providerProjectId)).map((issue) => issue.identifier));
  if (monitorIds.size > 0) {
    for (const [projectId, queue] of Object.entries(state.pendingNewIssues)) state.pendingNewIssues[projectId] = queue.filter((id) => !monitorIds.has(id));
    for (const issueId of monitorIds) delete state.processedComments[issueId];
  }
  const backlog = filterMonitorIssues(assigned.backlog, monitor);
  const inProgress = filterMonitorIssues(assigned.inProgress, monitor);
  if (monitor?.projectId === options.projectId) {
    state.pendingNewIssues[options.projectId] = [];
    await atomicWriteJson(options.statePath, state);
    return { dispatches: 0, queued: 0, deferred: false };
  }
  let dispatches = 0;

  queueNewIssues(state, options.projectId, backlog);

  for (const issue of inProgress) {
    const comment = await getLatestComment(projectDir, issue.identifier);
    const event = commentDispatch(issue.identifier, viewer.id, comment, state.processedComments[issue.identifier]);
    if (!event || !comment) continue;
    const controlSession = registry.agents.find((agent) => agent.projectId === options.projectId && agent.issueIds.includes(issue.identifier) && agent.status !== 'deactivated')?.sessionId
      ?? await mainSessionForIdle(registry, options.projectId, workspaceDir);
    if (!controlSession) throw new Error(`no worker session is assigned to ${issue.identifier}`);
    await dispatchOpenCode(controlSession, event, workspaceDir, options.dryRun);
    state.processedComments[issue.identifier] = comment.id;
    dispatches++;
  }

  const event = nextNewIssueDispatch(registry, state, options.projectId);
  if (event?.issueId) {
    const sessionId = await mainSessionForIdle(registry, options.projectId, workspaceDir);
    if (sessionId) {
      await dispatchOpenCode(sessionId, event, workspaceDir, options.dryRun);
      removeDispatched(state, options.projectId, event.issueId);
      dispatches++;
    } else {
      console.error(`linear-watcher: deferring ${event.issueId} — no coordinator/worker session configured in agent-registry.json or .project-coordinator/adpc-session.json`);
    }
  }
  await atomicWriteJson(options.statePath, state);
  const result: PollResult = { dispatches, queued: state.pendingNewIssues[options.projectId]?.length ?? 0, deferred: (state.pendingNewIssues[options.projectId]?.length ?? 0) > 0 };
  if (options.everyMs) result.monitor = monitor
    ? await reconcileMonitor(projectDir, viewer, monitor, registry, options.projectId, dispatches, options.dryRun)
    : { attempted: false, changed: false, issueId: null, status: null, warning: 'monitor not configured' };
  return result;
}

async function mainSessionForIdle(registry: Registry, projectId: string, workspaceDir: string): Promise<string | null> {
  try { return mainSession(registry, projectId); }
  catch {
    const nonDeactivated = registry.agents.filter((agent) => agent.projectId === projectId && agent.status !== 'deactivated');
    if (nonDeactivated.length === 1) return nonDeactivated[0]!.sessionId;
    if (nonDeactivated.length > 1) throw new Error(`expected one active main session for ${projectId}, found ${nonDeactivated.length}`);
    try {
      const raw = JSON.parse(await readFile(join(workspaceDir, '.project-coordinator', 'adpc-session.json'), 'utf8')) as { sessionId?: unknown };
      if (typeof raw.sessionId === 'string' && raw.sessionId.length > 0) return raw.sessionId;
    } catch { /* fall through */ }
    return null;
  }
}

export async function pollWithLock(options: Options): Promise<PollResult> {
  const release = await acquireLock(options.lockPath);
  try { return await poll(options); }
  finally { await release(); }
}

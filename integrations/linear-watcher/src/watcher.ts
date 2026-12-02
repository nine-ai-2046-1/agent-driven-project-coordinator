import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { commentDispatch, dispatchOpenCode, mainSession, nextNewIssueDispatch, queueNewIssues } from './dispatch.js';
import { getAssignedIssues, getLatestComment, getViewer, validateProjectAuth } from './linear.js';
import { acquireLock, atomicWriteJson, readJsonFile } from './process.js';
import type { Options, Registry, WatcherState } from './types.js';
import { loadValidatedState, parseRegistry } from './validate.js';

export interface PollResult { dispatches: number; queued: number; deferred: boolean }

async function loadRegistry(workspaceDir: string): Promise<Registry> {
  return parseRegistry(await readJsonFile(join(workspaceDir, 'agent-registry.json')));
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
  const { backlog, inProgress } = await getAssignedIssues(projectDir, options.projectId);
  let dispatches = 0;

  queueNewIssues(state, options.projectId, backlog);

  for (const issue of inProgress) {
    const comment = await getLatestComment(projectDir, issue.identifier);
    const event = commentDispatch(issue.identifier, viewer.id, comment, state.processedComments[issue.identifier]);
    if (!event || !comment) continue;
    const controlSession = registry.agents.find((agent) => agent.projectId === options.projectId && agent.issueIds.includes(issue.identifier) && agent.status !== 'deactivated')?.sessionId;
    if (!controlSession) throw new Error(`no worker session is assigned to ${issue.identifier}`);
    await dispatchOpenCode(controlSession, event, workspaceDir, options.dryRun);
    state.processedComments[issue.identifier] = comment.id;
    dispatches++;
  }

  const event = nextNewIssueDispatch(registry, state, options.projectId);
  if (event?.issueId) {
    const sessionId = mainSessionForIdle(registry, options.projectId);
    await dispatchOpenCode(sessionId, event, workspaceDir, options.dryRun);
    removeDispatched(state, options.projectId, event.issueId);
    dispatches++;
  }
  await atomicWriteJson(options.statePath, state);
  return { dispatches, queued: state.pendingNewIssues[options.projectId]?.length ?? 0, deferred: (state.pendingNewIssues[options.projectId]?.length ?? 0) > 0 };
}

function mainSessionForIdle(registry: Registry, projectId: string): string {
  try { return mainSession(registry, projectId); }
  catch (error) {
    const nonDeactivated = registry.agents.filter((agent) => agent.projectId === projectId && agent.status !== 'deactivated');
    if (nonDeactivated.length !== 1) throw error;
    return nonDeactivated[0]!.sessionId;
  }
}

export async function pollWithLock(options: Options): Promise<PollResult> {
  const release = await acquireLock(options.lockPath);
  try { return await poll(options); }
  finally { await release(); }
}

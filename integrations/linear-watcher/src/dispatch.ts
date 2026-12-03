import { realpath } from 'node:fs/promises';
import { checked } from './process.js';
import type { LinearComment, LinearIssue, Registry, RegistryAgent, WatcherState } from './types.js';

export interface Dispatch { issueId?: string; projectId: string; message: string; kind: 'new-issue' | 'control' }

export function compareIssues(a: LinearIssue, b: LinearIssue): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || numericIdentifier(a.identifier) - numericIdentifier(b.identifier) || a.identifier.localeCompare(b.identifier);
}
function numericIdentifier(id: string): number { return Number(id.split('-').at(-1)) || 0; }

export function matchingAgents(registry: Registry, projectId: string): RegistryAgent[] {
  return registry.agents.filter((agent) => agent.projectId === projectId);
}
export function projectBusy(registry: Registry, projectId: string): boolean {
  return matchingAgents(registry, projectId).some((agent) => agent.status === 'active');
}
export function mainSession(registry: Registry, projectId: string): string {
  const active = matchingAgents(registry, projectId).filter((agent) => agent.status === 'active');
  if (active.length !== 1) throw new Error(`expected one active main session for ${projectId}, found ${active.length}`);
  return active[0]!.sessionId;
}

export function commentDispatch(issueId: string, viewerId: string, comment: LinearComment | undefined, processedId: string | undefined): Dispatch | undefined {
  if (!comment || comment.author.id === viewerId || comment.id === processedId) return undefined;
  const body = comment.body.trim();
  const command = body === '[CHECK-PROGRESS]' ? 'CHECK-PROGRESS' : body === '[CHECK-AGENTS]' ? 'AGENT-LIST' : 'FEEDBACK';
  return { issueId, projectId: '', message: `${command} ${issueId}`, kind: 'control' };
}

export function queueNewIssues(state: WatcherState, projectId: string, issues: LinearIssue[]): void {
  const queued = new Set(state.pendingNewIssues[projectId] ?? []);
  const dispatched = new Set(state.dispatchedNewIssues);
  for (const issue of [...issues].sort(compareIssues)) if (!queued.has(issue.identifier) && !dispatched.has(issue.identifier)) queued.add(issue.identifier);
  state.pendingNewIssues[projectId] = [...queued].sort((a, b) => numericIdentifier(a) - numericIdentifier(b));
}

export function nextNewIssueDispatch(registry: Registry, state: WatcherState, projectId: string): Dispatch | undefined {
  if (projectBusy(registry, projectId)) {
    state.observedBusyCounts[projectId] = (state.observedBusyCounts[projectId] ?? 0) + 1;
    return undefined;
  }
  state.observedBusyCounts[projectId] = 0;
  const queue = state.pendingNewIssues[projectId] ?? [];
  if (queue.length === 0) return undefined;
  return { projectId, message: `NEW-ISSUE ${projectId}`, kind: 'new-issue', issueId: queue[0]! };
}

export async function dispatchOpenCode(sessionId: string, dispatch: Dispatch, workspaceDir: string, dryRun: boolean): Promise<void> {
  if (dryRun) return;
  const rawSessions = await checked('opencode', ['session', 'list', '--format', 'json'], workspaceDir, 'opencode session discovery');
  let entries: unknown;
  try { entries = JSON.parse(rawSessions); } catch { throw new Error('opencode session list returned invalid JSON'); }
  const canonical = await realpath(workspaceDir);
  let exists = false;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (rec['id'] !== sessionId) continue;
      if (rec['directory'] === undefined) { exists = true; break; }
      if (typeof rec['directory'] === 'string') {
        const entryDir = await realpath(rec['directory']).catch(() => rec['directory'] as string);
        if (entryDir === canonical) { exists = true; break; }
      }
    }
  }
  if (!exists) {
    try {
      const exported = await checked('opencode', ['session', 'export', sessionId], workspaceDir, 'opencode session export');
      const data = JSON.parse(exported) as { info?: { id?: unknown; directory?: unknown } };
      if (data?.info?.id === sessionId) {
        if (typeof data.info.directory !== 'string') {
          exists = true;
        } else {
          const entryDir = await realpath(data.info.directory).catch(() => data.info!.directory as string);
          if (entryDir === canonical) exists = true;
        }
      }
    } catch { /* session export failed -> does not exist */ }
  }
  if (!exists) throw new Error(`OpenCode session ${sessionId} does not exist in ${canonical}; refusing to auto-create`);
  await checked('opencode', ['run', '--session', sessionId, dispatch.message], workspaceDir, 'opencode dispatch');
}

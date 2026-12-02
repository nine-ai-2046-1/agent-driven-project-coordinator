import type { Registry, LinearIssue, LinearViewer } from './types.js';
import type { MonitorBoundary } from './monitor.js';
import { checked } from './process.js';
import { parseIssues, parseJson } from './validate.js';
import { projectBusy } from './dispatch.js';

export type MonitorStatus = 'Agent-idle' | 'Agent-working';
export interface ReconcileResult { attempted: boolean; changed: boolean; issueId: string | null; status: MonitorStatus | null; warning: string | null }

export async function reconcileMonitor(cwd: string, viewer: LinearViewer, boundary: MonitorBoundary, registry: Registry, projectId: string, dispatched: number, dryRun: boolean): Promise<ReconcileResult> {
  let issues: LinearIssue[];
  try {
    const raw = await checked('linear', ['issue', 'list', '--assignee', viewer.id, '--project', boundary.projectId, '--limit', '250', '--sort', 'created', '--json'], cwd, 'linear monitor issue list');
    issues = parseIssues(parseJson(raw, 'linear monitor issue list')).filter((issue) => issue.projectId === boundary.projectId || issue.projectId === boundary.providerProjectId);
  } catch (error) { return warning(redact(error)); }
  if (issues.length !== 1) return warning(`expected exactly one monitor issue for current viewer, found ${issues.length}`);
  const issue = issues[0]!;
  const status: MonitorStatus = dispatched > 0 || projectBusy(registry, projectId) ? 'Agent-working' : 'Agent-idle';
  if (issue.status === status) return { attempted: true, changed: false, issueId: issue.identifier, status, warning: null };
  if (dryRun) return { attempted: true, changed: true, issueId: issue.identifier, status, warning: null };
  try {
    await checked('linear', ['issue', 'status', issue.identifier, status, '--json'], cwd, 'linear monitor status update');
    return { attempted: true, changed: true, issueId: issue.identifier, status, warning: null };
  } catch (error) { return warning(redact(error), issue.identifier, status); }
}
function warning(message: string, issueId: string | null = null, status: MonitorStatus | null = null): ReconcileResult { return { attempted: true, changed: false, issueId, status, warning: message }; }
function redact(error: unknown): string { const text = error instanceof Error ? error.message : 'unknown monitor error'; return text.replace(/(token|secret|password|authorization)=[^\s]+/gi, '$1=<redacted>').slice(0, 500); }

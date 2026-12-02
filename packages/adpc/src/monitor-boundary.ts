import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir } from './fs.js';
import type { AdpcPaths } from './paths.js';
import { loadMonitorBoundary, type MonitorBoundary } from './monitor-config.js';

export interface MonitorCandidate { identifier?: string; projectId?: string; providerProjectId?: string }
export class MonitorIssueError extends Error { readonly code = 5; constructor(message: string) { super(`MONITOR_CONTROL_TICKET: ${message}`); } }

export async function currentMonitorBoundary(paths?: Pick<AdpcPaths, 'home'>): Promise<MonitorBoundary | null> {
  return await loadMonitorBoundary();
}
export async function assertTaskAllowed(candidate: MonitorCandidate, boundary: MonitorBoundary | null, context: string, paths?: AdpcPaths, cwd = process.cwd()): Promise<void> {
  if (!boundary || !isMonitorCandidate(candidate, boundary)) return;
  if (paths) await logMonitorRejection(paths, cwd, context, candidate.identifier);
  throw new MonitorIssueError(`issue ${safeIssue(candidate.identifier)} is excluded from task routing`);
}
export function isMonitorCandidate(candidate: MonitorCandidate, boundary: MonitorBoundary | null): boolean {
  if (!boundary) return false;
  return candidate.projectId === boundary.projectId || candidate.providerProjectId === boundary.providerProjectId;
}
export async function logMonitorRejection(paths: AdpcPaths, cwd: string, context: string, issueId?: string): Promise<void> {
  const projectHash = createHash('sha256').update(cwd).digest('hex');
  const directory = join(paths.state, 'logs', projectHash);
  await ensurePrivateDir(directory);
  const record = { at: new Date().toISOString(), kind: 'monitor-rejection', context: context.replace(/[\r\n]/g, ' ').slice(0, 100), issueId: safeIssue(issueId), projectHash };
  await appendFile(join(directory, 'monitor.log'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}
function safeIssue(value?: string): string { return value && /^[A-Z]+-\d+$/.test(value) ? value : '<unknown>'; }

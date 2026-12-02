import { readFile, lstat } from 'node:fs/promises';
import type { LinearIssue } from './types.js';

export interface MonitorBoundary { projectId: string; providerProjectId: string }
export class MonitorRouteError extends Error { constructor(message: string) { super(`MONITOR_CONTROL_TICKET: ${message}`); } }

export async function loadMonitorBoundary(path: string): Promise<MonitorBoundary | null> {
  let info;
  try { info = await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`monitor config is not a regular file: ${path}`);
  let value: unknown;
  try { value = JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error instanceof SyntaxError) throw new Error('monitor config contains invalid JSON'); throw error; }
  const root = record(value, 'ADPC config');
  if (root.schemaVersion !== 1) throw new Error('unsupported ADPC config schema');
  if (root.agentMonitor === undefined) return null;
  const monitor = record(root.agentMonitor, 'agentMonitor');
  const projectId = text(monitor.projectId, 'agentMonitor.projectId');
  const providerProjectId = text(monitor.providerProjectId, 'agentMonitor.providerProjectId');
  if (!/^P-[A-Z]+-\d+$/.test(projectId) || !/^[0-9a-f-]{36}$/i.test(providerProjectId)) throw new Error('monitor config project identity is invalid');
  if (monitor.displayTimezone !== 'UTC+8') throw new Error('monitor config displayTimezone must be UTC+8');
  return { projectId, providerProjectId };
}
export function isMonitorIssue(issue: Pick<LinearIssue, 'projectId'>, boundary: MonitorBoundary | null): boolean {
  return boundary !== null && (issue.projectId === boundary.projectId || issue.projectId === boundary.providerProjectId);
}
export function filterMonitorIssues<T extends Pick<LinearIssue, 'projectId'>>(issues: T[], boundary: MonitorBoundary | null): T[] { return issues.filter((issue) => !isMonitorIssue(issue, boundary)); }
export function assertMonitorIssueAllowed(issue: Pick<LinearIssue, 'identifier'|'projectId'>, boundary: MonitorBoundary | null): void {
  if (isMonitorIssue(issue, boundary)) throw new MonitorRouteError(`issue ${issue.identifier} is excluded from task routing`);
}
function record(value: unknown, label: string): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`); return value as Record<string, unknown>; }
function text(value: unknown, label: string): string { if (typeof value !== 'string' || !value) throw new Error(`${label} must be text`); return value; }

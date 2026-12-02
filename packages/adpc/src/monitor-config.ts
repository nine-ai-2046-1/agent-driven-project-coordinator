import { isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { lstat } from 'node:fs/promises';
import { atomicJson, readJson } from './fs.js';
import { assertOwned, assertSafeParent } from './paths.js';

export interface AgentMonitorConfig { projectNumber: number; projectId: string; providerProjectId: string; configuredAt: string; displayTimezone: 'UTC+8' }
export interface AdpcConfig { schemaVersion: 1; agentMonitor?: AgentMonitorConfig }
export interface MonitorBoundary { projectId: string; providerProjectId: string }

export function monitorConfigPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const raw = env.XDG_CONFIG_HOME;
  const root = raw === undefined || raw === '' ? join(home, '.config') : raw;
  if (!isAbsolute(root)) throw new Error('XDG_CONFIG_HOME must be an absolute path');
  return join(resolve(root), 'adpc', 'config.json');
}

export async function loadAdpcConfig(path = monitorConfigPath()): Promise<AdpcConfig> {
  assertSafeParent(path, [resolve(path, '..')]);
  assertOwned(path);
  try {
    const item = await lstat(path).catch(() => null);
    if (!item) return { schemaVersion: 1 };
    if (!item.isFile() || item.isSymbolicLink()) throw new Error(`ADPC config is not a regular file: ${path}`);
    return parseAdpcConfig(await readJson(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1 };
    throw error;
  }
}
export async function loadMonitorBoundary(path = monitorConfigPath()): Promise<MonitorBoundary | null> {
  const monitor = (await loadAdpcConfig(path)).agentMonitor;
  return monitor ? { projectId: monitor.projectId, providerProjectId: monitor.providerProjectId } : null;
}
export async function saveAgentMonitor(monitor: AgentMonitorConfig, path = monitorConfigPath()): Promise<void> {
  const current = await loadAdpcConfig(path).catch((error) => { if (error instanceof SyntaxError) throw error; throw error; });
  const next = parseAdpcConfig({ ...current, schemaVersion: 1, agentMonitor: monitor });
  await atomicJson(path, next);
}
export function parseAdpcConfig(value: unknown): AdpcConfig {
  const root = object(value, 'ADPC config');
  if (root.schemaVersion !== 1) throw new Error('unsupported ADPC config schema');
  if (root.agentMonitor === undefined) return { schemaVersion: 1 };
  const input = object(root.agentMonitor, 'agentMonitor');
  const projectNumber = positiveInt(input.projectNumber, 'agentMonitor.projectNumber');
  const projectId = text(input.projectId, 'agentMonitor.projectId');
  if (!new RegExp(`^P-[A-Z]+-${projectNumber}$`).test(projectId)) throw new Error('agentMonitor.projectId does not match projectNumber');
  const providerProjectId = uuid(input.providerProjectId, 'agentMonitor.providerProjectId');
  const configuredAt = utc(input.configuredAt, 'agentMonitor.configuredAt');
  if (input.displayTimezone !== 'UTC+8') throw new Error('agentMonitor.displayTimezone must be UTC+8');
  return { schemaVersion: 1, agentMonitor: { projectNumber, projectId, providerProjectId, configuredAt, displayTimezone: 'UTC+8' } };
}
export function parseMonitorProjectInput(value: string): { number?: number; projectId?: string } {
  if (/^[1-9]\d*$/.test(value)) return { number: Number(value) };
  if (/^P-[A-Z]+-[1-9]\d*$/.test(value)) return { projectId: value };
  throw new Error('agent monitor must be a positive project number or canonical project ID');
}
function object(value: unknown, label: string): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`); return value as Record<string, unknown>; }
function text(value: unknown, label: string): string { if (typeof value !== 'string' || !value) throw new Error(`${label} must be text`); return value; }
function positiveInt(value: unknown, label: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${label} must be positive`); return value as number; }
function utc(value: unknown, label: string): string { const result = text(value, label); if (!result.endsWith('Z') || Number.isNaN(Date.parse(result))) throw new Error(`${label} must be ISO UTC`); return result; }
function uuid(value: unknown, label: string): string { const result = text(value, label); if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result)) throw new Error(`${label} must be a UUID`); return result; }

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { WatcherManifest, WatcherOwner, WatcherStatus } from './watcher-types.js';

const hash = /^[a-f0-9]{64}$/;
const token = /^[a-f0-9]{64}$/;
const statuses: WatcherStatus[] = ['starting', 'running', 'stopping', 'stopped', 'stale', 'failed'];

export function canonicalProject(path: string): string { return realpathSync(path); }
export function projectHash(path: string): string { return createHash('sha256').update(canonicalProject(path)).digest('hex'); }
export function parseInterval(raw: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(raw);
  if (!match) throw new Error('interval must be a positive duration like 5m');
  const amount = Number(match[1]);
  const multiplier = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 's'|'m'|'h'|'d'];
  const value = amount * multiplier;
  if (!Number.isSafeInteger(value) || value < 1_000 || value > 30 * 86_400_000) throw new Error('interval must be between 1s and 30d');
  return value;
}
export function formatInterval(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${ms / 1_000}s`;
}
export function parseOwner(value: unknown): WatcherOwner {
  const item = object(value, 'watcher owner');
  const owner: WatcherOwner = {
    schemaVersion: 1,
    projectKey: text(item.projectKey, 'projectKey'),
    canonicalCwd: absolute(item.canonicalCwd, 'canonicalCwd'),
    pid: positiveInt(item.pid, 'pid'),
    processStartToken: text(item.processStartToken, 'processStartToken'),
    executablePath: absolute(item.executablePath, 'executablePath'),
    adpcVersion: text(item.adpcVersion, 'adpcVersion'),
    intervalMs: positiveInt(item.intervalMs, 'intervalMs'),
    startedAt: utcTimestamp(item.startedAt, 'startedAt')
  };
  if (item.schemaVersion !== 1 || !hash.test(owner.projectKey) || !token.test(owner.processStartToken)) throw new Error('invalid watcher owner identity');
  return owner;
}
export function parseManifest(value: unknown): WatcherManifest {
  const item = object(value, 'watcher manifest');
  const owner = parseOwner(value);
  const status = text(item.status, 'status') as WatcherStatus;
  if (!statuses.includes(status)) throw new Error('invalid watcher status');
  const heartbeatAt = item.heartbeatAt === null ? null : utcTimestamp(item.heartbeatAt, 'heartbeatAt');
  const endedAt = item.endedAt === null ? null : utcTimestamp(item.endedAt, 'endedAt');
  if (item.lastError !== null && typeof item.lastError !== 'string') throw new Error('lastError must be text or null');
  const manifest: WatcherManifest = { ...owner, status, heartbeatAt, endedAt, logPath: absolute(item.logPath, 'logPath'), enginePath: absolute(item.enginePath, 'enginePath'), lastError: item.lastError as string | null };
  const sweep = parseSweep(item.lastSweep);
  if (sweep) manifest.lastSweep = sweep;
  // 3.3/4.8 audit fields: lenient, so a record written before the field existed still reads.
  if (item.projectId === null) manifest.projectId = null;
  // Same two shapes as `--project-id`: canonical `P-<TEAM>-<n>` or the Linear project UUID.
  else if (typeof item.projectId === 'string' && /^(?:P-[A-Z]+-\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(item.projectId)) manifest.projectId = item.projectId;
  else if (item.projectId !== undefined) throw new Error('projectId must be canonical, a project UUID, or null');
  if (item.scope === 'all' || item.scope === 'project') manifest.scope = item.scope;
  else if (item.scope !== undefined) throw new Error('invalid scope');
  if (item.harness === 'opencode' || item.harness === 'doubao') manifest.harness = item.harness;
  else if (item.harness !== undefined) throw new Error('invalid harness');
  return manifest;
}
// 0.1.6 audit trail: lenient on purpose — an older adpc must still be able to
// read a manifest written by a newer one (and drop the field on rewrite).
function parseSweep(value: unknown): WatcherManifest['lastSweep'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  const at = item.at; const pids = item.pids; const source = item.source;
  if (typeof at !== 'string' || !at.endsWith('Z') || Number.isNaN(Date.parse(at))) return undefined;
  if (!Array.isArray(pids) || !pids.every((pid) => Number.isSafeInteger(pid) && (pid as number) > 0)) return undefined;
  if (source !== 'start' && source !== 'stop') return undefined;
  return { at, pids: pids as number[], source };
}
function object(value: unknown, label: string): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`); return value as Record<string, unknown>; }
function text(value: unknown, label: string): string { if (typeof value !== 'string' || !value) throw new Error(`${label} must be text`); return value; }
function positiveInt(value: unknown, label: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${label} must be a positive integer`); return value as number; }
function absolute(value: unknown, label: string): string { const result = text(value, label); return resolve(result) === result ? result : (() => { throw new Error(`${label} must be absolute`); })(); }
function utcTimestamp(value: unknown, label: string): string { const result = text(value, label); if (!result.endsWith('Z') || Number.isNaN(Date.parse(result))) throw new Error(`${label} must be ISO UTC`); return result; }

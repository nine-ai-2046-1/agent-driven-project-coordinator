import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CoordinatorSession } from './adapter-types.js';
import type { HarnessName } from './setup-types.js';

const sessionId = /^ses_[A-Za-z0-9_-]+$/;
const harnesses: HarnessName[] = ['opencode', 'copilot', 'cursor'];
export function canonicalCwd(path: string): string { return realpathSync(path); }
export function parseSession(value: unknown, expectedCwd: string, expectedHarness: HarnessName): CoordinatorSession {
  const item = object(value, 'coordinator session');
  if (item.schemaVersion !== 1) throw new Error('unsupported coordinator session schema');
  const harness = text(item.harness, 'harness') as HarnessName;
  if (!harnesses.includes(harness) || harness !== expectedHarness) throw new Error('coordinator session harness mismatch');
  const id = text(item.sessionId, 'sessionId');
  if (!sessionId.test(id)) throw new Error('coordinator sessionId is invalid');
  const cwd = absolute(item.canonicalCwd, 'canonicalCwd');
  let actualCwd: string;
  try { actualCwd = realpathSync(cwd); } catch { throw new Error('coordinator session project path mismatch'); }
  if (actualCwd !== expectedCwd) throw new Error('coordinator session project path mismatch');
  const status = text(item.status, 'status');
  if (status !== 'active' && status !== 'inactive') throw new Error('coordinator session status is invalid');
  return { schemaVersion: 1, harness, sessionId: id, canonicalCwd: cwd, createdAt: utc(item.createdAt, 'createdAt'), updatedAt: utc(item.updatedAt, 'updatedAt'), status };
}
function object(value: unknown, label: string): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`); return value as Record<string, unknown>; }
function text(value: unknown, label: string): string { if (typeof value !== 'string' || !value) throw new Error(`${label} must be text`); return value; }
function absolute(value: unknown, label: string): string { const result = text(value, label); if (resolve(result) !== result) throw new Error(`${label} must be absolute`); return result; }
function utc(value: unknown, label: string): string { const result = text(value, label); if (!result.endsWith('Z') || Number.isNaN(Date.parse(result))) throw new Error(`${label} must be ISO UTC`); return result; }

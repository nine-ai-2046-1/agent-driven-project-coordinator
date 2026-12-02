import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMonitorProjectInput, type AgentMonitorConfig } from './monitor-config.js';

export interface ResolvedProject { id: string; uuid: string; identifier: string; name?: string }
export async function resolveMonitorProject(raw: string, cwd: string): Promise<AgentMonitorConfig> {
  const input = parseMonitorProjectInput(raw);
  await requireLocalAuth(cwd);
  const auth = await run('linear', ['auth', 'status', '--json'], cwd);
  if (auth.code !== 0) throw new Error(`folder-local Linear auth validation failed (${auth.code})`);
  const whoami = await run('linear', ['auth', 'whoami', '--json'], cwd);
  if (whoami.code !== 0) throw new Error(`folder-local Linear identity validation failed (${whoami.code})`);
  const reference = input.projectId ?? input.number!.toString();
  const result = await run('linear', ['project', 'get', reference, '--json'], cwd);
  if (result.code !== 0) throw new Error(`Linear monitor project lookup failed (${result.code}): ${redact(result.stderr)}`);
  const project = parseProject(result.stdout);
  const match = /^P-[A-Z]+-(\d+)$/.exec(project.identifier);
  if (!match) throw new Error('Linear returned a noncanonical project identifier');
  const number = Number(match[1]);
  if (input.number !== undefined && input.number !== number) throw new Error('Linear project resolution changed the requested project number');
  if (input.projectId !== undefined && input.projectId !== project.identifier) throw new Error('Linear project resolution changed the requested canonical project ID');
  return { projectNumber: number, projectId: project.identifier, providerProjectId: project.uuid ?? project.id, configuredAt: new Date().toISOString(), displayTimezone: 'UTC+8' };
}
export function parseProject(raw: string): ResolvedProject {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('Linear project lookup returned invalid JSON'); }
  const root = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const nested = root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : root;
  const project = nested.project && typeof nested.project === 'object' ? nested.project as Record<string, unknown> : nested;
  const id = text(project.id, 'project.id');
  const identifier = text(project.identifier ?? project.projectId, 'project.identifier');
  const uuid = text(project.uuid ?? project.id, 'project.uuid');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)) throw new Error('Linear project UUID is invalid');
  return { id, uuid, identifier };
}
async function requireLocalAuth(cwd: string): Promise<void> { const path = join(cwd, '.linear', 'auth.json'); const item = await stat(path).catch(() => null); if (!item?.isFile()) throw new Error('folder-local Linear auth is required'); }
async function run(command: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> { return await new Promise((resolve, reject) => { const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }); const out: Buffer[] = []; const err: Buffer[] = []; child.stdout.on('data', (chunk: Buffer) => out.push(chunk)); child.stderr.on('data', (chunk: Buffer) => err.push(chunk)); child.once('error', reject); child.once('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })); }); }
function text(value: unknown, label: string): string { if (typeof value !== 'string' || !value) throw new Error(`${label} is missing`); return value; }
function redact(value: string): string { return value.replace(/(token|secret|password|authorization)=[^\s]+/gi, '$1=<redacted>').slice(0, 500); }

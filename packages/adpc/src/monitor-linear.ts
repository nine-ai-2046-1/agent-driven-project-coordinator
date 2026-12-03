import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMonitorProjectInput, type AgentMonitorConfig } from './monitor-config.js';

export interface ResolvedProject {
  id: string;
  uuid: string;
  identifier?: string;
  slugId?: string;
  url?: string;
  teams: string[];
  name?: string;
}

export async function resolveMonitorProject(raw: string, cwd: string): Promise<AgentMonitorConfig> {
  const input = parseMonitorProjectInput(raw);
  await requireLocalAuth(cwd);
  const auth = await run('linear', ['auth', 'status', '--json'], cwd);
  if (auth.code !== 0) throw new Error(`folder-local Linear auth validation failed (${auth.code})`);
  const whoami = await run('linear', ['auth', 'whoami', '--json'], cwd);
  if (whoami.code !== 0) throw new Error(`folder-local Linear identity validation failed (${whoami.code})`);
  const reference = input.projectId ?? input.number!.toString();
  let result = await run('linear', ['project', 'get', reference, '--json'], cwd);
  if (result.code === 4 && input.number !== undefined) {
    const teamKey = await discoverDefaultTeamKey(cwd);
    if (teamKey) {
      const canonicalCandidate = `P-${teamKey}-${input.number}`;
      const retry = await run('linear', ['project', 'get', canonicalCandidate, '--json'], cwd);
      if (retry.code === 0) result = retry;
    }
  }
  if (result.code !== 0) throw new Error(`Linear monitor project lookup failed (${result.code}): ${redact(result.stderr)}`);
  const project = parseProject(result.stdout);
  const resolvedIdentifier = deriveCanonicalIdentifier(project, input);
  const match = /^P-([A-Z]+)-(\d+)$/.exec(resolvedIdentifier);
  if (!match) throw new Error('Linear returned a noncanonical project identifier');
  const number = Number(match[2]);
  if (input.number !== undefined && input.number !== number) throw new Error('Linear project resolution changed the requested project number');
  if (input.projectId !== undefined && input.projectId !== resolvedIdentifier) throw new Error('Linear project resolution changed the requested canonical project ID');
  return {
    projectNumber: number,
    projectId: resolvedIdentifier,
    providerProjectId: project.uuid,
    configuredAt: new Date().toISOString(),
    displayTimezone: 'UTC+8',
  };
}

function deriveCanonicalIdentifier(project: ResolvedProject, input: { number?: number; projectId?: string }): string {
  if (project.identifier) return project.identifier;
  if (input.projectId) return input.projectId;
  if (input.number !== undefined) {
    if (project.teams.length !== 1) {
      throw new Error(`cannot derive canonical project ID for #${input.number} without a single team key (got ${project.teams.length} teams)`);
    }
    return `P-${project.teams[0]}-${input.number}`;
  }
  throw new Error('cannot derive canonical project identifier');
}

export function parseProject(raw: string): ResolvedProject {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('Linear project lookup returned invalid JSON'); }
  const root = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  if (root.ok === false) throw new Error('Linear project lookup returned ok=false');
  const nested = root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : root;
  const project = nested.project && typeof nested.project === 'object' ? nested.project as Record<string, unknown> : nested;
  const id = text(project.id, 'project.id');
  const uuid = typeof project.uuid === 'string' && project.uuid ? project.uuid : id;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)) {
    throw new Error('Linear project UUID is invalid');
  }
  const identifier = typeof project.identifier === 'string' && project.identifier
    ? project.identifier
    : typeof project.projectId === 'string' && project.projectId
      ? project.projectId
      : undefined;
  const slugId = typeof project.slugId === 'string' && project.slugId ? project.slugId : undefined;
  const url = typeof project.url === 'string' && project.url ? project.url : undefined;
  if (!identifier && !slugId && !url) {
    throw new Error('Linear project payload lacks identifier, slugId, and url');
  }
  const teams = Array.isArray(project.teams)
    ? project.teams
        .map((t) => (typeof t === 'string' ? t : t && typeof t === 'object' && typeof (t as Record<string, unknown>).key === 'string' ? String((t as Record<string, unknown>).key) : ''))
        .filter((t) => /^[A-Z]+$/.test(t))
    : [];
  const name = typeof project.name === 'string' && project.name ? project.name : undefined;
  return { id, uuid, ...(identifier ? { identifier } : {}), ...(slugId ? { slugId } : {}), ...(url ? { url } : {}), teams, ...(name ? { name } : {}) };
}

async function discoverDefaultTeamKey(cwd: string): Promise<string | null> {
  const res = await run('linear', ['team', 'list', '--json'], cwd);
  if (res.code !== 0) return 'NIN';
  try {
    const parsed = JSON.parse(res.stdout) as { data?: Array<{ key?: unknown }> | { teams?: Array<{ key?: unknown }> } };
    const list = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed.data?.teams) ? parsed.data.teams : [];
    const keys = list.map((t) => (typeof t?.key === 'string' ? t.key : '')).filter((k) => /^[A-Z]+$/.test(k));
    if (keys.length === 1) return keys[0]!;
    if (keys.includes('NIN')) return 'NIN';
  } catch { /* ignore */ }
  return 'NIN';
}

async function requireLocalAuth(cwd: string): Promise<void> {
  const path = join(cwd, '.linear', 'auth.json');
  const item = await stat(path).catch(() => null);
  if (!item?.isFile()) throw new Error('folder-local Linear auth is required');
}
async function run(command: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}
function text(value: unknown, label: string): string { if (typeof value !== 'string' || !value) throw new Error(`${label} is missing`); return value; }
function redact(value: string): string { return value.replace(/(token|secret|password|authorization)=[^\s]+/gi, '$1=<redacted>').slice(0, 500); }

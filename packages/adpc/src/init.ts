import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { atomicJson, ensurePrivateDir } from './fs.js';
import { assertOwned, assertSafeParent } from './paths.js';
import type { HarnessName } from './setup-types.js';
import type { CoordinatorSession } from './adapter-types.js';

export interface InitOptions {
  cwd?: string;
  harness?: HarnessName;
  sessionId?: string;
  executable?: string;
}

export interface InitReport {
  ok: true;
  harness: HarnessName;
  canonicalCwd: string;
  sessionId: string;
  sessionCreated: boolean;
  sessionPath: string;
  registryPath: string;
  registryCreated: boolean;
}

export async function initProject(options: InitOptions = {}): Promise<InitReport> {
  const harness = options.harness ?? 'opencode';
  if (harness !== 'opencode') {
    const err = new Error(`UNSUPPORTED_CAPABILITY: ${harness} coordinator init is unsupported`) as Error & { code: number };
    err.code = 3;
    throw err;
  }
  const canonicalCwd = await realpath(options.cwd ?? process.cwd());
  await requireFolderLinearAuth(canonicalCwd);

  const executable = options.executable ?? 'opencode';
  let sessions = await discoverOpenCodeSessions(executable, canonicalCwd);
  let sessionId = options.sessionId;
  let sessionCreated = false;

  if (sessionId) {
    if (!sessions.some((s) => s.id === sessionId)) {
      const err = new Error(`OpenCode session ${sessionId} not found in ${canonicalCwd}`) as Error & { code: number };
      err.code = 5;
      throw err;
    }
  } else if (sessions.length > 0) {
    sessionId = sessions[0]!.id;
  } else {
    const title = `[Coordinator] ${basename(canonicalCwd)}`;
    const created = await run(executable, ['run', '--title', title, 'Initialize coordinator session. Reply OK.'], canonicalCwd);
    if (created.code !== 0) {
      const err = new Error(`failed to create OpenCode session (${created.code}): ${created.stderr.trim()}`) as Error & { code: number };
      err.code = 5;
      throw err;
    }
    sessions = await discoverOpenCodeSessions(executable, canonicalCwd);
    if (sessions.length === 0) {
      const err = new Error(`OpenCode session was created but not discoverable in ${canonicalCwd}`) as Error & { code: number };
      err.code = 5;
      throw err;
    }
    sessionId = sessions[0]!.id;
    sessionCreated = true;
  }

  const pcDir = join(canonicalCwd, '.project-coordinator');
  const sessionPath = join(pcDir, 'adpc-session.json');
  assertSafeParent(sessionPath, [canonicalCwd]);
  assertOwned(sessionPath);
  await ensurePrivateDir(pcDir);
  const now = new Date().toISOString();
  const sessionDoc: CoordinatorSession = {
    schemaVersion: 1,
    harness: 'opencode',
    sessionId,
    canonicalCwd,
    createdAt: now,
    updatedAt: now,
    status: 'inactive',
  };
  await atomicJson(sessionPath, sessionDoc);

  const registryPath = join(canonicalCwd, 'agent-registry.json');
  assertSafeParent(registryPath, [canonicalCwd]);
  const existingReg = await lstat(registryPath).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (existingReg?.isSymbolicLink()) throw new Error('agent-registry.json must not be a symlink');
  let registryCreated = false;
  if (!existingReg) {
    await atomicJson(registryPath, { version: 1, workspace: canonicalCwd, agents: [] });
    registryCreated = true;
  }

  return {
    ok: true,
    harness,
    canonicalCwd,
    sessionId,
    sessionCreated,
    sessionPath,
    registryPath,
    registryCreated,
  };
}

async function requireFolderLinearAuth(cwd: string): Promise<void> {
  const authFile = join(cwd, '.linear', 'auth.json');
  const item = await lstat(authFile).catch(() => null);
  if (!item?.isFile() || item.isSymbolicLink()) {
    const err = new Error(`Linear auth missing in ${cwd}; run \`linear auth login\` first`) as Error & { code: number };
    err.code = 5;
    throw err;
  }
  const status = await run('linear', ['auth', 'status', '--json'], cwd);
  if (status.code !== 0) {
    const err = new Error(`Linear auth check failed (${status.code}); run \`linear auth login\` in ${cwd}`) as Error & { code: number };
    err.code = 5;
    throw err;
  }
  let parsed: { data?: { authenticated?: boolean } } | null = null;
  try { parsed = JSON.parse(status.stdout) as { data?: { authenticated?: boolean } }; } catch { parsed = null; }
  if (parsed?.data?.authenticated !== true) {
    const err = new Error(`Linear is not authenticated in ${cwd}; run \`linear auth login\` first`) as Error & { code: number };
    err.code = 5;
    throw err;
  }
}

async function discoverOpenCodeSessions(executable: string, canonicalCwd: string): Promise<Array<{ id: string }>> {
  const res = await run(executable, ['session', 'list', '--format', 'json'], canonicalCwd);
  if (res.code !== 0) {
    const err = new Error(`opencode session discovery failed (${res.code}): ${res.stderr.trim()}`) as Error & { code: number };
    err.code = 5;
    throw err;
  }
  let entries: unknown;
  try { entries = JSON.parse(res.stdout); } catch {
    const err = new Error('opencode session list returned invalid JSON') as Error & { code: number };
    err.code = 5;
    throw err;
  }
  if (!Array.isArray(entries)) return [];
  const matched: Array<{ id: string }> = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.directory !== 'string') continue;
    const dir = await realpath(rec.directory).catch(() => rec.directory as string);
    if (dir === canonicalCwd) matched.push({ id: rec.id });
  }
  return matched;
}

async function run(command: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
  });
}

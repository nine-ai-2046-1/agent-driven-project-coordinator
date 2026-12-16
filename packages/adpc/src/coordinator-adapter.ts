import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicJson, readJson } from './fs.js';
import type { AdpcPaths } from './paths.js';
import { assertOwned, assertSafeParent } from './paths.js';
import type { AdapterCapability, CoordinatorReport, CoordinatorSession } from './adapter-types.js';
import { canonicalCwd, parseSession } from './adapter-validate.js';
import type { HarnessName } from './setup-types.js';
import { startWatcher, stopWatcher, watcherStatus } from './watcher-lifecycle.js';
import { loadMonitorBoundary, monitorConfigPath } from './monitor-config.js';
import { logMonitorRejection } from './monitor-boundary.js';

export const capabilities: Record<HarnessName, AdapterCapability> = {
  opencode: { harness: 'opencode', staticIntegration: true, sessionLifecycle: true, startSupported: true, stopSupported: true, reason: 'OpenCode supports explicit project session continuation with --session' },
  copilot: { harness: 'copilot', staticIntegration: true, sessionLifecycle: false, startSupported: false, stopSupported: false, reason: 'No supported scripted Copilot session continuation is evidenced' },
  cursor: { harness: 'cursor', staticIntegration: true, sessionLifecycle: false, startSupported: false, stopSupported: false, reason: 'No supported scripted Cursor session continuation is evidenced' },
  // Doubao has no coordinator session to resume: there is no `--session` to hand a prompt to, and the
  // conversation lives in the watcher's own registry record (§2.1). So start/stop manage the poller and
  // nothing else — `sessionLifecycle: false` is the honest answer to "can adpc continue a Doubao session",
  // while `startSupported: true` answers "can adpc run the Doubao watcher", which is the question an
  // operator asks when they type `pc-start-coordinator doubao`.
  doubao: { harness: 'doubao', staticIntegration: true, sessionLifecycle: false, startSupported: true, stopSupported: true, reason: 'Doubao owns its conversation in the watcher registry record; start/stop manage the poller only' }
};

export interface CoordinatorOptions { paths: AdpcPaths; harness: HarnessName; cwd?: string; intervalMs: number; projectId?: string; allProjects?: boolean; version: string; force?: boolean; graceMs?: number; executable?: string; watcherPayload?: string; monitorConfig?: string }

export async function startCoordinator(options: CoordinatorOptions): Promise<CoordinatorReport> {
  const monitor = await loadMonitorBoundary(options.monitorConfig ?? monitorConfigPath());
  const capability = capabilities[options.harness];
  if (!capability.startSupported) throw unsupported(options.harness, 'start');
  if (monitor !== null && options.projectId !== undefined && monitor.projectId === options.projectId) { await logMonitorRejection(options.paths, canonicalCwd(options.cwd ?? process.cwd()), 'pc-start monitor project'); throw new Error('MONITOR_CONTROL_TICKET: coordinator command cannot target the monitor project'); }
  if (options.harness === 'doubao') return await startDoubaoWatcher(options);
  const session = await loadExistingSession(options);
  await ensureAgentRegistry(session.canonicalCwd);
  await resumeOpenCode(options, session.sessionId, '/pc-start-coordinator');
  const watcher = await startWatcher({ paths: options.paths, cwd: session.canonicalCwd, intervalMs: options.intervalMs, ...(options.projectId === undefined ? {} : { projectId: options.projectId }), ...(options.allProjects ? { allProjects: true } : {}), version: options.version, ...(options.watcherPayload ? { payload: options.watcherPayload } : {}), ...(options.monitorConfig ? { monitorConfig: options.monitorConfig } : {}) });
  const active: CoordinatorSession = { ...session, status: 'active', updatedAt: now() };
  await atomicJson(sessionPath(session.canonicalCwd), active);
  return { ok: true, harness: options.harness, sessionId: active.sessionId, canonicalCwd: active.canonicalCwd, watcherStatus: 'running', updatedAt: active.updatedAt, changed: watcher.changed };
}

export async function stopCoordinator(options: CoordinatorOptions): Promise<CoordinatorReport> {
  const monitor = await loadMonitorBoundary(options.monitorConfig ?? monitorConfigPath());
  const capability = capabilities[options.harness];
  if (!capability.stopSupported) throw unsupported(options.harness, 'stop');
  if (monitor !== null && options.projectId !== undefined && monitor.projectId === options.projectId) { await logMonitorRejection(options.paths, canonicalCwd(options.cwd ?? process.cwd()), 'pc-stop monitor project'); throw new Error('MONITOR_CONTROL_TICKET: coordinator command cannot target the monitor project'); }
  if (options.harness === 'doubao') return await stopDoubaoWatcher(options);
  const session = await loadExistingSession(options);
  await assertHarnessOfRunningWatcher(options, session.canonicalCwd, options.harness);
  const watcher = await stopWatcher({ paths: options.paths, cwd: session.canonicalCwd, force: options.force ?? false, ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }) });
  await resumeOpenCode(options, session.sessionId, '/pc-stop-coordinator');
  const inactive: CoordinatorSession = { ...session, status: 'inactive', updatedAt: now() };
  await atomicJson(sessionPath(session.canonicalCwd), inactive);
  return { ok: true, harness: options.harness, sessionId: inactive.sessionId, canonicalCwd: inactive.canonicalCwd, watcherStatus: watcher.status === 'stopped' ? 'stopped' : 'stopped', updatedAt: inactive.updatedAt, changed: true };
}

/**
 * The Doubao start path: no session file, no `resumeOpenCode`, no fabricated session id. The registry
 * record the watcher writes on its first dispatch *is* the session, so there is nothing to pre-bind here —
 * and pretending otherwise would leave an `adpc-session.json` claiming a session that does not exist.
 */
async function startDoubaoWatcher(options: CoordinatorOptions): Promise<CoordinatorReport> {
  const cwd = canonicalCwd(options.cwd ?? process.cwd());
  await ensureAgentRegistry(cwd);
  const watcher = await startWatcher({ paths: options.paths, cwd, intervalMs: options.intervalMs, ...(options.projectId === undefined ? {} : { projectId: options.projectId }), ...(options.allProjects ? { allProjects: true } : {}), version: options.version, harness: 'doubao', ...(options.watcherPayload ? { payload: options.watcherPayload } : {}), ...(options.monitorConfig ? { monitorConfig: options.monitorConfig } : {}) });
  return { ok: true, harness: 'doubao', sessionId: '', canonicalCwd: cwd, watcherStatus: 'running', updatedAt: now(), changed: watcher.changed };
}

async function assertHarnessOfRunningWatcher(options: Pick<CoordinatorOptions, 'paths'|'harness'>, cwd: string, expected: HarnessName): Promise<void> {
  const status = await watcherStatus(options.paths, cwd);
  if (!('pid' in status)) return;
  const recorded = status.harness ?? 'opencode';
  if (recorded !== expected) throw new Error(`HARNESS_MISMATCH: the running watcher uses ${recorded}, not ${expected}; run \`adpc watcher stop\` if that is the one you mean`);
}

async function stopDoubaoWatcher(options: CoordinatorOptions): Promise<CoordinatorReport> {
  const cwd = canonicalCwd(options.cwd ?? process.cwd());
  // Stopping by harness means "stop the Doubao poller". If the live record is an OpenCode watcher,
  // killing it here would silently take down someone else's dispatcher.
  await assertHarnessOfRunningWatcher(options, cwd, 'doubao');
  const watcher = await stopWatcher({ paths: options.paths, cwd, force: options.force ?? false, ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }) });
  return { ok: true, harness: 'doubao', sessionId: '', canonicalCwd: cwd, watcherStatus: watcher.status === 'running' ? 'running' : 'stopped', updatedAt: now(), changed: true };
}

export async function loadExistingSession(options: Pick<CoordinatorOptions, 'cwd'|'harness'>): Promise<CoordinatorSession> {
  const cwd = canonicalCwd(options.cwd ?? process.cwd());
  const path = sessionPath(cwd);
  assertSafeParent(path, [cwd]);
  assertOwned(path);
  const item = await lstat(path).catch(() => null);
  if (!item?.isFile() || item.isSymbolicLink()) throw new Error(`no existing ${options.harness} coordinator session metadata at ${path}`);
  return parseSession(await readJson(path), cwd, options.harness);
}

async function resumeOpenCode(options: CoordinatorOptions, sessionId: string, prompt: '/pc-start-coordinator' | '/pc-stop-coordinator'): Promise<void> {
  const cwd = canonicalCwd(options.cwd ?? process.cwd());
  const executable = options.executable ?? 'opencode';
  const sessions = await run(executable, ['session', 'list', '--format', 'json'], cwd);
  if (sessions.code !== 0) throw new Error(`opencode session discovery failed (${sessions.code}): ${redact(sessions.stderr)}`);
  let entries: unknown;
  try { entries = JSON.parse(sessions.stdout); } catch { throw new Error('opencode session list returned invalid JSON'); }
  let matchFound = false;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (rec.id !== sessionId || typeof rec.directory !== 'string') continue;
      const entryDir = await realpath(rec.directory).catch(() => rec.directory as string);
      if (entryDir === cwd) { matchFound = true; break; }
    }
  }
  if (!matchFound) {
    const err = new Error(`OpenCode session ${sessionId} is not discoverable in this project`) as Error & { code: number };
    err.code = 5;
    throw err;
  }
  const resumed = await run(executable, ['run', '--session', sessionId, prompt], cwd);
  if (resumed.code !== 0) throw new Error(`OpenCode ${prompt} failed (${resumed.code}): ${redact(resumed.stderr)}`);
}

async function run(command: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = []; const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk)); child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject); child.once('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
  });
}
function sessionPath(cwd: string): string { return join(cwd, '.project-coordinator', 'adpc-session.json'); }
async function ensureAgentRegistry(cwd: string): Promise<void> {
  const regPath = join(cwd, 'agent-registry.json');
  assertSafeParent(regPath, [cwd]);
  const existing = await lstat(regPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing?.isSymbolicLink()) throw new Error('agent-registry.json must not be a symlink');
  if (!existing) await atomicJson(regPath, { version: 1, workspace: cwd, agents: [] });
}
function now(): string { return new Date().toISOString(); }
function redact(value: string): string { return value.replace(/(token|secret|password|authorization)=[^\s]+/gi, '$1=<redacted>').slice(0, 1_000); }
function unsupported(harness: HarnessName, action: string): Error & { code: number } { const error = new Error(`UNSUPPORTED_CAPABILITY: ${harness} coordinator ${action} is unsupported`) as Error & { code: number }; error.code = 3; return error; }

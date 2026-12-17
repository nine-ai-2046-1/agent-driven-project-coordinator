import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, open, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicJson, ensurePrivateDir, exists, readJson, writePrivate } from './fs.js';
import type { AdpcPaths } from './paths.js';
import { assertOwned, assertSafeParent, isWithin } from './paths.js';
import { currentCwd, engineStatePath, identityMatches, listEngineProcesses, processIdentity, startTokenMatches } from './watcher-process.js';
import { watcherPaths, type WatcherPaths } from './watcher-paths.js';
import type { WatcherManifest, WatcherOwner } from './watcher-types.js';
import { formatInterval, parseManifest, parseOwner } from './watcher-validate.js';
import { loadMonitorBoundary, monitorConfigPath } from './monitor-config.js';
import { logMonitorRejection } from './monitor-boundary.js';

export interface WatcherStartOptions { paths: AdpcPaths; cwd?: string; intervalMs: number; projectId?: string; allProjects?: boolean; payload?: string; version: string; dryRun?: boolean; monitorConfig?: string; force?: boolean; graceMs?: number; harness?: 'opencode' | 'doubao' }
export interface WatcherStopOptions { paths: AdpcPaths; cwd?: string; force?: boolean; graceMs?: number }

export async function startWatcher(options: WatcherStartOptions): Promise<{ changed: boolean; manifest: WatcherManifest }> {
  // First statement on purpose. This used to sit after the lifecycle lock, the duplicate-start return, the
  // stale-manifest write and the terminate step, so `start --dry-run` on a project that already had a record
  // could stop a live watcher and rewrite its manifest before saying the flag was unsupported — the same class
  // of "a rehearsal did something" bug this release is about.
  if (options.dryRun) throw new Error('--dry-run is not implemented for watcher start; use `adpc watcher dry-run` (one engine tick, prints the decision, dispatches nothing)');
  const paths = watcherPaths(options.paths, options.cwd);  const monitor = await loadMonitorBoundary(options.monitorConfig ?? monitorConfigPath());
  const scope = resolveScope(options);
  if (monitor !== null && options.projectId !== undefined && monitor.projectId === options.projectId) { await logMonitorRejection(options.paths, paths.canonicalCwd, 'watcher-start monitor project'); throw new Error('MONITOR_CONTROL_TICKET: monitor project cannot be started as a task watcher'); }
  await assertProjectPaths(paths);
  await validateProjectAuth(paths.canonicalCwd);
  await preflightLinear(paths.canonicalCwd);
  return await withLifecycleLock(paths, async () => {
    const existing = await loadWatcher(paths);
    // Widening the scope is a deliberate act, not a side effect of forgetting `--project-id`:
    // a record that was started for one project must not silently become "every assigned issue".
    if (existing && scope.kind === 'all' && existing.scope === 'project' && options.allProjects !== true) {
      throw new Error('SCOPE_EXPANDED: this watcher was started for one project; pass --all-projects to widen it to every assigned issue');
    }
    let recorded: number[] = [];
    if (existing) {
      const proof = await proveOwnership(existing, paths);
      if (proof === 'owned' && ['starting', 'running'].includes(existing.status)) {
        // A running watcher is not a "duplicate start": if the request asks for a different harness or a
        // different scope, reporting `changed: false` would claim a Doubao watcher while an OpenCode one
        // keeps dispatching. Refuse, and say which command actually changes it.
        assertSameWatcher(existing, options, scope);
        return { changed: false, manifest: existing };
      }
      if (proof === 'foreign') { const stale = { ...existing, status: 'stale' as const, endedAt: now() }; await atomicJson(paths.manifestPath, stale); throw new Error('watcher PID ownership cannot be verified; refusing takeover'); }
      // 0.1.6: a record that says "not running" while the process is alive is a
      // duplicate-in-waiting. Terminate it first; never spawn a second poller
      // next to a live one (that was NIN-438: three engines, one state file).
      if (proof === 'owned') {
        const survivors = await terminate([existing.pid], options.graceMs ?? 5_000, options.force ?? false);
        if (survivors.length > 0) throw new Error(`watcher ${existing.pid} is still alive after SIGTERM; refusing to start a second poller (rerun with --force after inspection)`);
        recorded = [existing.pid];
      }
      await markDead(existing, paths);
    }
    const payload = options.payload ?? await activePayload(options.paths);
    const enginePath = join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js');
    const childPath = join(payload, 'dist', 'watcher-child.js');
    await requireRegular(childPath); await requireRegular(enginePath);
    await ensurePrivateDir(paths.logDir);
    // 0.1.6: sweep engines that write this project's state file but are not the
    // recorded watcher — pre-manifest 0.1.x pollers and anything a desynced
    // manifest left behind. Without this they keep overwriting the state file.
    const swept = await sweepOrphans(paths, [], options.graceMs ?? 5_000, options.force ?? false);
    if (swept.survivors.length > 0) throw new Error(`orphan watcher engine(s) ${swept.survivors.join(', ')} survived SIGTERM; refusing to start a second poller (rerun with --force after inspection)`);
    const sweepRecord = { at: now(), pids: [...recorded, ...swept.pids], source: 'start' as const };
    await rm(paths.ownerPath, { force: true });
    await rm(paths.manifestPath, { force: true });
    const log = await open(paths.logPath, 'a', 0o600);
    const placeholder: WatcherManifest = { schemaVersion: 1, projectKey: paths.projectKey, canonicalCwd: paths.canonicalCwd, pid: 0, processStartToken: randomBytes(32).toString('hex'), executablePath: childPath, adpcVersion: options.version, intervalMs: options.intervalMs, projectId: scope.kind === 'all' ? null : scope.projectId, scope: scope.kind, harness: options.harness ?? 'opencode', startedAt: now(), status: 'starting', heartbeatAt: now(), endedAt: null, logPath: paths.logPath, enginePath, lastError: null, lastSweep: sweepRecord };
    const child = spawn(process.execPath, [childPath, '--owner', paths.ownerPath, '--manifest', paths.manifestPath, '--engine', enginePath, '--cwd', paths.canonicalCwd, '--state', paths.statePath, '--lock', paths.pollLockPath, '--monitor-config', options.monitorConfig ?? monitorConfigPath(), '--interval', formatInterval(options.intervalMs), '--scope', scope.kind === 'all' ? 'all' : scope.projectId, ...(options.harness ? ['--harness', options.harness] : [])], { cwd: paths.canonicalCwd, detached: true, shell: false, stdio: ['ignore', log.fd, log.fd] });
    await log.close();
    if (!child.pid) throw new Error('watcher process failed to start');
    child.unref();
    const identity = await waitForIdentity(child.pid);
    const manifest = { ...placeholder, pid: child.pid, processStartToken: identity.startToken };
    try {
      await atomicJson(paths.ownerPath, owner(manifest));
      await atomicJson(paths.manifestPath, manifest);
      await waitForRunning(manifest, paths, 5_000);
      return { changed: true, manifest: parseManifest(await readJson(paths.manifestPath)) };
    } catch (error) {
      if (await identityMatches(child.pid, manifest.processStartToken)) child.kill('SIGTERM');
      await atomicJson(paths.manifestPath, { ...manifest, status: 'failed', endedAt: now(), heartbeatAt: now(), lastError: error instanceof Error ? error.message : 'failed start' });
      throw error;
    }
  });
}

export async function stopWatcher(options: WatcherStopOptions): Promise<WatcherManifest> {
  const paths = watcherPaths(options.paths, options.cwd);
  await assertProjectPaths(paths);
  return await withLifecycleLock(paths, async () => {
    const manifest = await loadWatcher(paths);
    if (!manifest) throw new Error('no watcher is recorded for this project');
    const proof = await proveOwnership(manifest, paths);
    // A record whose process is already gone must not need a human with `kill`:
    // close it out so the next start/stop is clean. Terminal records are returned
    // untouched (idempotent), and a live but unverifiable process is still refused.
    if (proof === 'dead') {
      await rm(paths.pollLockPath, { force: true });
      const swept = await sweepOrphans(paths, [], options.graceMs ?? 5_000, options.force ?? false);
      if (['stopped', 'failed', 'stale'].includes(manifest.status)) return manifest;
      const closed = { ...manifest, status: 'stopped' as const, endedAt: manifest.endedAt ?? now(), heartbeatAt: now(), lastSweep: { at: now(), pids: swept.pids, source: 'stop' as const } };
      await atomicJson(paths.manifestPath, closed);
      return closed;
    }
    if (proof !== 'owned') throw new Error('watcher ownership cannot be verified; refusing to signal');
    const stopping = { ...manifest, status: 'stopping' as const, heartbeatAt: now() };
    await atomicJson(paths.manifestPath, stopping);
    process.kill(manifest.pid, 'SIGTERM');
    const grace = options.graceMs ?? 5_000;
    if (!await waitGone(manifest, grace)) {
      if (!options.force) {
        await atomicJson(paths.manifestPath, { ...manifest, status: 'running', heartbeatAt: now(), lastError: 'SIGTERM grace period elapsed; process is still owned and running' });
        throw new Error('watcher did not stop within grace period; rerun with --force only after inspection');
      }
      if (await proveOwnership(manifest, paths) !== 'owned') throw new Error('watcher identity changed before forced stop; refusing to signal');
      process.kill(manifest.pid, 'SIGKILL');
      await waitGone(manifest, 2_000);
    }
    const swept = await sweepOrphans(paths, [], grace, options.force ?? false);
    const stopped = { ...stopping, status: 'stopped' as const, endedAt: now(), heartbeatAt: now(), lastSweep: { at: now(), pids: swept.pids, source: 'stop' as const } };
    await atomicJson(paths.manifestPath, stopped);
    return stopped;
  });
}

export interface WatcherDryRunOptions { paths: AdpcPaths; cwd?: string; projectId?: string; allProjects?: boolean; payload?: string; monitorConfig?: string; harness?: 'opencode' | 'doubao' }

/**
 * `adpc watcher dry-run`: one engine tick with `--dry-run`, in the foreground, with nothing to take back —
 * no manifest, no owner file, no lifecycle lock, no dispatch, no comment. The engine prints the decision
 * lines (scope, record, guard, mode, lock, transport) and exits; the CLI exits with the engine's code.
 *
 * This exists as its own command rather than a flag on `start` because a flag that a caller can forget to
 * have implemented turns a rehearsal into production: the previous `start --dry-run` started a real poller
 * on the all-projects default. `start` now refuses the flag by name and points here.
 */
export async function dryRunWatcher(options: WatcherDryRunOptions): Promise<number> {
  const paths = watcherPaths(options.paths, options.cwd);
  const monitor = await loadMonitorBoundary(options.monitorConfig ?? monitorConfigPath());
  const scope = resolveScope(options);
  if (monitor !== null && options.projectId !== undefined && monitor.projectId === options.projectId) { await logMonitorRejection(options.paths, paths.canonicalCwd, 'watcher-dry-run monitor project'); throw new Error('MONITOR_CONTROL_TICKET: monitor project cannot be run as a task watcher'); }
  await assertProjectPaths(paths);
  await validateProjectAuth(paths.canonicalCwd);
  await preflightLinear(paths.canonicalCwd);
  const payload = options.payload ?? await activePayload(options.paths);
  const enginePath = join(payload, 'integrations', 'linear-watcher', 'dist', 'cli.js');
  await requireRegular(enginePath);
  // No `--every`: the engine's "omit for one shot" path is exactly one tick. `--dry-run` is the engine's own
  // flag, so the rehearsal is decided by the same code that would decide the real run.
  const args = [enginePath, '--project-dir', paths.canonicalCwd, '--workspace-dir', paths.canonicalCwd, '--state-path', paths.statePath, '--lock-path', paths.pollLockPath, '--monitor-config', options.monitorConfig ?? monitorConfigPath(), '--scope', scope.kind === 'all' ? 'all' : scope.projectId, '--dry-run', ...(options.harness ? ['--harness', options.harness] : [])];
  return await new Promise<number>((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, { cwd: paths.canonicalCwd, shell: false, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolvePromise(code ?? (signal === 'SIGTERM' ? 143 : 1)));
  });
}

export async function restartWatcher(options: WatcherStartOptions & { force?: boolean; graceMs?: number }): Promise<{ manifest: WatcherManifest }> {
  // Before the stop, not after: `restart --dry-run` used to stop the live watcher first and only then refuse,
  // leaving the project with nothing running and the operator holding a refusal.
  if (options.dryRun) throw new Error('--dry-run is not implemented for watcher restart; use `adpc watcher dry-run` (nothing is stopped)');
  try { await stopWatcher({ paths: options.paths, ...(options.cwd ? { cwd: options.cwd } : {}), force: options.force ?? false, ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }) }); } catch (error) { if (!String((error as Error).message).includes('no watcher is recorded')) throw error; }
  return { manifest: (await startWatcher(options)).manifest };
}

export interface WatcherQueueStatus { queued: number; deferred: number; scopeCursor: string | null }

/**
 * 4.2: "is anything queued?" has to be answerable without tailing the log or guessing from dispatches.
 * The engine state file is the only place that knows, and it is optional: a watcher that has not ticked
 * yet (or a project with no state) reports zeros rather than failing the whole status call.
 */
export async function readWatcherQueue(project: WatcherPaths): Promise<WatcherQueueStatus> {
  try {
    const state = await readJson(project.statePath) as { pendingNewIssues?: Record<string, string[]>; consecutiveDeferred?: Record<string, number>; scopeCursor?: string };
    const queues = state.pendingNewIssues ?? {};
    const queued = Object.values(queues).reduce((sum, queue) => sum + (Array.isArray(queue) ? queue.length : 0), 0);
    const deferred = Object.values(state.consecutiveDeferred ?? {}).filter((count) => typeof count === 'number' && count > 0).length;
    return { queued, deferred, scopeCursor: state.scopeCursor ?? null };
  } catch { return { queued: 0, deferred: 0, scopeCursor: null }; }
}

export type WatcherReport = (WatcherManifest | { schemaVersion: 1; projectKey: string; canonicalCwd: string; status: 'missing' }) & { queue: WatcherQueueStatus };

export async function watcherStatus(paths: AdpcPaths, cwd = process.cwd()): Promise<WatcherReport> {
  const project = watcherPaths(paths, cwd);
  const manifest = await loadWatcher(project);
  const queue = await readWatcherQueue(project);
  if (!manifest) return { schemaVersion: 1, projectKey: project.projectKey, canonicalCwd: project.canonicalCwd, status: 'missing', queue };
  const proof = await proveOwnership(manifest, project);
  if (['starting', 'running', 'stopping'].includes(manifest.status) && proof !== 'owned') return { ...manifest, status: 'stale', endedAt: now(), queue };
  return { ...manifest, queue };
}

export async function listWatchers(paths: AdpcPaths): Promise<WatcherManifest[]> {
  const directory = join(paths.state, 'watchers');
  if (!await exists(directory)) return [];
  const results: WatcherManifest[] = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).filter((item) => item.isFile() && item.name.endsWith('.json'))) {
    const manifestPath = join(directory, entry.name);
    try {
      const manifest = parseManifest(await readJson(manifestPath));
      const proof = await proveOwnershipForList(manifest);
      results.push(proof === 'owned' || ['stopped', 'failed'].includes(manifest.status) ? manifest : { ...manifest, status: 'stale' });
    } catch (error) { results.push({ schemaVersion: 1, projectKey: entry.name.slice(0, -5), canonicalCwd: '/', pid: 0, processStartToken: '0'.repeat(64), executablePath: '/', adpcVersion: 'unknown', intervalMs: 1_000, startedAt: new Date(0).toISOString(), status: 'failed', heartbeatAt: null, endedAt: null, logPath: '', enginePath: '', lastError: (error as Error).message }); }
  }
  return results.sort((a, b) => a.canonicalCwd.localeCompare(b.canonicalCwd));
}

export function displayTimestamp(value: string | null, timezone: 'UTC' | 'UTC+8'): string {
  if (!value) return '-';
  const date = new Date(value);
  if (timezone === 'UTC') return date.toISOString();
  return `${new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, -1)}+08:00`;
}
async function loadWatcher(paths: WatcherPaths): Promise<WatcherManifest | null> { if (!await exists(paths.manifestPath)) return null; return parseManifest(await readJson(paths.manifestPath)); }
async function validateProjectAuth(cwd: string): Promise<void> { const auth = join(cwd, '.linear', 'auth.json'); const item = await lstat(auth).catch(() => null); if (!item?.isFile() || item.isSymbolicLink()) throw new Error(`folder-local Linear auth is required at ${auth}`); }
async function preflightLinear(cwd: string): Promise<void> {
  const ok = await new Promise<boolean>((resolvePromise) => {
    const child = spawn('linear', ['--version'], { cwd, shell: false, stdio: 'ignore' });
    child.once('error', () => resolvePromise(false));
    child.once('close', (code) => resolvePromise(code === 0));
  });
  if (!ok) {
    const err = new Error('linear CLI is required on PATH before starting watcher') as Error & { code: number; reason: string };
    err.code = 5;
    err.reason = 'MISSING_PREREQUISITE';
    throw err;
  }
}
async function assertProjectPaths(paths: WatcherPaths): Promise<void> { for (const path of [paths.projectState, paths.ownerPath, paths.statePath, paths.pollLockPath, paths.lifecycleLockPath]) { assertSafeParent(path, [paths.canonicalCwd]); assertOwned(path); } await ensurePrivateDir(paths.projectState); assertSafeParent(paths.manifestPath, [dirname(paths.manifestPath)]); }
/**
 * The lifecycle lock decides who may run `watcher start` / `watcher stop`. A presence file cannot do that job:
 * it has to be reclaimed when its writer dies, and every reclaim scheme leaves a window between "judged dead"
 * and "took the name" in which a live holder can lose the lock (two reclaimers, a rename, a delayed process).
 * So the lock is a **kernel** lock: the holder keeps a listening unix socket, the kernel refuses the name to
 * everyone else, and when the holder dies its socket refuses connections instead of silently looking free.
 *
 * - acquire: `listen()` the socket. `EADDRINUSE` means the name is taken; a `connect()` that succeeds means a
 *   live holder (busy); a `connect()` refused or missing means the previous holder died, so the dead socket is
 *   unlinked and `listen()` retried. Two cleaners cannot both win: the loser's `listen()` fails again and it
 *   re-checks instead of entering. Anything that cannot be classified is treated as a live holder (fail-closed).
 * - release: drop the name, then close. The critical section is already over, so a successor taking the name
 *   while our server drains is harmless.
 * - The text file beside the socket is diagnostics only (pid + start token), never the decision, so a stale or
 *   garbled copy can neither block nor unlock anything.
 */
type LifecycleLock = { release: () => Promise<void> };

async function withLifecycleLock<T>(paths: WatcherPaths, action: () => Promise<T>): Promise<T> {
  await ensurePrivateDir(paths.projectState);
  const lock = await acquireLifecycleLock(paths.lifecycleLockPath);
  try { return await action(); } finally { await lock.release(); }
}

/** @internal exported for the concurrency tests, which need several real processes on the same lock. */
export async function acquireLifecycleLock(lockPath: string): Promise<LifecycleLock> {
  const socketPath = lifecycleSocketPath(lockPath);
  for (let attempt = 0; attempt < 5; attempt++) {
    const server = await tryListen(socketPath);
    if (server !== null) {
      await writeLockDiagnostics(lockPath).catch(() => undefined);
      return {
        release: async () => {
          // Drop the name first: the section is over, a successor may start immediately.
          await rm(socketPath, { force: true }).catch(() => undefined);
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await rm(lockPath, { force: true }).catch(() => undefined);
        }
      };
    }
    const state = await socketState(socketPath);
    if (state === 'held') throw new Error(`WATCHER_BUSY: another adpc process is holding ${lockPath}; let it finish and retry`);
    if (state === 'unknown') throw new Error(`WATCHER_BUSY: cannot prove whether ${lockPath} is free; refusing to take it`);
    await rm(socketPath, { force: true }).catch(() => undefined);
  }
  throw new Error(`WATCHER_BUSY: could not take ${lockPath} after clearing a dead holder; inspect the socket`);
}

/** @internal exported so the tests can clean up a socket a killed holder left behind. */
export function lifecycleSocketPath(lockPath: string): string {
  // A project path can exceed the ~104 byte unix socket limit, so the socket name is a digest and lives in the
  // temp dir: per machine, per boot, per project. The human-readable diagnostics stay next to the project.
  const digest = createHash('sha256').update(lockPath).digest('hex').slice(0, 24);
  return join(tmpdir(), `adpc-lifecycle-${digest}.sock`);
}

async function tryListen(socketPath: string): Promise<Server | null> {
  return await new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.end());
    server.once('error', (error: NodeJS.ErrnoException) => {
      server.close(() => undefined);
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES' || error.code === 'EPERM') { resolve(null); return; }
      reject(error);
    });
    server.listen(socketPath, () => resolve(server));
  });
}

/** A live holder accepts a connection; a dead one leaves a file behind that refuses it. */
async function socketState(socketPath: string): Promise<'held' | 'stale' | 'unknown'> {
  return await new Promise((resolve) => {
    const socket = connect(socketPath);
    socket.once('connect', () => { socket.destroy(); resolve('held'); });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'stale' : 'unknown');
    });
  });
}

async function writeLockDiagnostics(lockPath: string): Promise<void> {
  const identity = await processIdentity(process.pid).catch(() => null);
  const token = identity === null || identity.startToken === '' ? '-' : identity.startToken;
  await writePrivate(lockPath, `${process.pid} ${token}\n`);
}

function assertSameWatcher(existing: WatcherManifest, options: Pick<WatcherStartOptions, 'harness'>, scope: { kind: 'all' } | { kind: 'project'; projectId: string }): void {
  const recordedHarness = existing.harness ?? 'opencode';
  const requestedHarness = options.harness ?? 'opencode';
  if (recordedHarness !== requestedHarness) {
    throw new Error(`HARNESS_MISMATCH: the running watcher uses ${recordedHarness}; run \`adpc watcher restart --harness ${requestedHarness}\` (or stop it first)`);
  }
  const requestedProject = scope.kind === 'all' ? null : scope.projectId;
  if (existing.projectId !== undefined && existing.projectId !== requestedProject) {
    const recorded = existing.projectId === null ? 'all projects' : existing.projectId;
    const wanted = requestedProject === null ? 'all projects' : requestedProject;
    throw new Error(`SCOPE_MISMATCH: the running watcher covers ${recorded}; run \`adpc watcher restart\` with the scope you want (${wanted})`);
  }
}

/** A missing `--project-id` means "all assigned issues" (D5). Explicit `--all-projects` wins, and both is a conflict. */
export function resolveScope(options: Pick<WatcherStartOptions, 'projectId' | 'allProjects'>): { kind: 'all' } | { kind: 'project'; projectId: string } {
  if (options.allProjects === true && options.projectId !== undefined) throw new Error('SCOPE_CONFLICT: --project-id and --all-projects are mutually exclusive');
  if (options.allProjects === true || options.projectId === undefined) return { kind: 'all' };
  return { kind: 'project', projectId: options.projectId };
}

async function proveOwnership(manifest: WatcherManifest, paths: WatcherPaths): Promise<'owned'|'dead'|'foreign'> {
  if (!manifest.pid) return 'dead';
  let identity;
  try { identity = await processIdentity(manifest.pid); } catch { return 'dead'; }
  // PID reuse: the recorded PID now belongs to an unrelated process. That record
  // is dead, not foreign — we will never signal it, but start/stop must be able to
  // clean it up instead of blocking the project forever.
  if (!identity.command.includes(manifest.executablePath)) return 'dead';
  if (!startTokenMatches(identity, manifest.processStartToken)) return 'foreign';
  let owner: WatcherOwner;
  try { owner = parseOwner(await readJson(paths.ownerPath)); } catch { return 'foreign'; }
  if (owner.pid !== manifest.pid || owner.processStartToken !== manifest.processStartToken || owner.projectKey !== paths.projectKey || owner.canonicalCwd !== paths.canonicalCwd) return 'foreign';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const cwd = await realpath(await currentCwd(manifest.pid));
      return cwd === paths.canonicalCwd ? 'owned' : 'foreign';
    } catch {
      if (attempt < 2) await delay(50);
    }
  }
  return 'foreign';
}
async function proveOwnershipForList(manifest: WatcherManifest): Promise<'owned'|'dead'|'foreign'> { if (!manifest.pid) return 'dead'; try { const identity = await processIdentity(manifest.pid); if (!identity.command.includes(manifest.executablePath)) return 'dead'; if (!startTokenMatches(identity, manifest.processStartToken)) return 'foreign'; return await realpath(await currentCwd(manifest.pid)) === manifest.canonicalCwd ? 'owned' : 'foreign'; } catch { return 'dead'; } }
async function markDead(manifest: WatcherManifest, paths: WatcherPaths): Promise<void> { await atomicJson(paths.manifestPath, { ...manifest, status: 'stopped', endedAt: now() }); await rm(paths.pollLockPath, { force: true }); }

// 0.1.6 (NIN-438). Engines that feed this project's state file but are not the
// recorded watcher are the damage: they hold the old schema, they overwrite the
// new schema, and `stop` can never reach them because the manifest points at
// somebody else. Match on the engine marker *and* the project's own
// --state-path so the agent monitor and unrelated projects are never touched.
async function sweepOrphans(paths: WatcherPaths, keep: number[], graceMs: number, escalate: boolean): Promise<{ pids: number[]; survivors: number[] }> {
  const engines = await listEngineProcesses();
  const targets = engines.filter((engine) => engine.pid !== process.pid && !keep.includes(engine.pid) && !keep.includes(engine.ppid) && sameState(engineStatePath(engine.command), paths.statePath)).map((engine) => engine.pid);
  if (targets.length === 0) return { pids: [], survivors: [] };
  return { pids: targets, survivors: await terminate(targets, graceMs, escalate) };
}
function sameState(candidate: string | null, expected: string): boolean {
  if (!candidate) return false;
  return candidate === expected || candidate === resolve(expected);
}
async function terminate(pids: number[], graceMs: number, escalate: boolean): Promise<number[]> {
  const live: number[] = [];
  for (const pid of pids) { try { await processIdentity(pid); live.push(pid); } catch { /* already gone */ } }
  for (const pid of live) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
  let survivors = await waitGonePids(live, graceMs);
  if (survivors.length > 0 && escalate) {
    for (const pid of survivors) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    survivors = await waitGonePids(survivors, 2_000);
  }
  return survivors;
}
async function waitGonePids(pids: number[], timeout: number): Promise<number[]> {
  const end = Date.now() + timeout;
  let survivors = [...pids];
  while (survivors.length > 0 && Date.now() < end) {
    await delay(100);
    const next: number[] = [];
    for (const pid of survivors) { try { await processIdentity(pid); next.push(pid); } catch { /* gone */ } }
    survivors = next;
  }
  return survivors;
}
async function activePayload(paths: AdpcPaths): Promise<string> { const current = await readJson(paths.current) as { payloadRoot?: unknown }; if (typeof current.payloadRoot !== 'string') throw new Error('ADPC current payload is unavailable'); return current.payloadRoot; }
async function requireRegular(path: string): Promise<void> { let item; try { item = await lstat(path); } catch { throw new Error(`required watcher file is missing: ${path}`); } if (!item.isFile() || item.isSymbolicLink()) throw new Error(`required watcher file is not regular: ${path}`); }
async function waitForIdentity(pid: number) { for (let i = 0; i < 50; i++) { try { return await processIdentity(pid); } catch { await delay(100); } } throw new Error(`process ${pid} exited before identity could be established`); }
async function waitForRunning(manifest: WatcherManifest, paths: WatcherPaths, timeout: number): Promise<void> { const end = Date.now() + timeout; while (Date.now() < end) { const candidate = await loadWatcher(paths); if (candidate && await proveOwnership(manifest, paths) === 'owned' && candidate.status === 'running') return; await delay(100); } throw new Error('watcher failed to reach running state'); }
async function waitGone(manifest: WatcherManifest, timeout: number): Promise<boolean> { const end = Date.now() + timeout; while (Date.now() < end) { if (!await identityMatches(manifest.pid, manifest.processStartToken)) return true; await delay(100); } return false; }
function owner(manifest: WatcherManifest): WatcherOwner { const { schemaVersion, projectKey, canonicalCwd, pid, processStartToken, executablePath, adpcVersion, intervalMs, startedAt } = manifest; return { schemaVersion, projectKey, canonicalCwd, pid, processStartToken, executablePath, adpcVersion, intervalMs, startedAt }; }
function now(): string { return new Date().toISOString(); }
function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

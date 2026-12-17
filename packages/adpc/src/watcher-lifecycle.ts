import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, open, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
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
 * So the lock is a listening unix socket: the kernel creates the name atomically with the listener (a lock that
 * exists is always complete), and while we listen nobody else can take the name.
 *
 * **The acquire path never deletes the name.** POSIX has no compare-and-unlink, so any automatic takeover can
 * remove a name a successor has just taken: a cleaner that judged "stale" and was then delayed deletes a live
 * lock and listens in its place. That is not a narrow window in theory — the eight-process test reproduced it
 * in 2 of 3 runs. A real `flock` would need a native dependency this CLI does not take, so acquisition is
 * instead *strictly* kernel-exclusive: a dead process's leftover socket is **refused**, with the single command
 * that clears it printed in the error (`rm '<socket>'`). Clearing stays a human decision, never a race between
 * cleaners — which also matches how the user wants this to behave: block and be slow, but never interleave.
 *
 * - acquire: `listen()`; `EADDRINUSE` means the name is taken. A `connect()` that succeeds → a live holder
 *   (refuse, named); `ECONNREFUSED`/`ENOENT` → a *dead* holder left the socket (refuse, with the remedy); an
 *   unclassifiable error or a `connect()` that never answers → "cannot prove" (refuse). Never unlink.
 * - release closes the listener, and `close()` is what makes the kernel unlink the name we bound. It never removes
 *   the path itself: doing that first is what opens the gap a successor binds into. That protection is one-sided,
 *   and the docs say so: if a human removes our *live* name — the remedy is written for a dead holder, and nothing
 *   proves the holder is dead at the moment they type it — and a successor then binds that path, our `close()`
 *   unlinks the successor's name, because libuv unlinks the path it bound without re-checking whose it is now. The
 *   cost is one more round of the stale-name remedy, not two live holders: the successor's lock is already gone by
 *   then, so a third command can take it while the successor still believes it is inside.
 * - The text file beside the socket is diagnostics only (pid + start token), never the decision, so a stale or
 *   garbled copy can neither block nor unlock anything.
 */
type LifecycleLock = { release: () => Promise<void> };

const CONNECT_TIMEOUT_MS = 2_000;
// A closing holder refuses connections until `close()` finishes, and release allows `close()` up to a second. So the
// observation window has to be *longer* than that: judging a holder dead inside its own closing window would print a
// remedy for a name that is still owned, and a human following it can open the very gap this design closes.
const RELEASE_CLOSE_TIMEOUT_MS = 1_000;
const STALE_RETRY_MS = 25;
const STALE_RETRIES = Math.ceil((RELEASE_CLOSE_TIMEOUT_MS * 2) / STALE_RETRY_MS);
// unix socket paths are limited to ~104 bytes on macOS and 108 on Linux; leave room for the digest suffix.
const SOCKET_PATH_LIMIT = 100;

async function withLifecycleLock<T>(paths: WatcherPaths, action: () => Promise<T>): Promise<T> {
  await ensurePrivateDir(paths.projectState);
  const lock = await acquireLifecycleLock(paths.lifecycleLockPath);
  try { return await action(); } finally { await lock.release(); }
}

/** @internal exported for the concurrency tests, which need several real processes on the same lock. */
export async function acquireLifecycleLock(lockPath: string): Promise<LifecycleLock> {
  const socketPath = await lifecycleSocketPath(lockPath);
  // A holder that is closing has already stopped accepting but its name is not gone yet, so "refused" is also the
  // normal hand-over moment. Retry for a moment before believing a socket is genuinely abandoned.
  for (let attempt = 0; attempt < STALE_RETRIES; attempt++) {
    const server = await tryListen(socketPath);
    if (server !== null) {
      await writeLockDiagnostics(lockPath).catch(() => undefined);
      return {
        release: async () => {
          // `close()` is what frees the name: libuv unlinks the path it bound as part of closing. Removing the
          // name first is a bug — a successor can bind in that gap and our later close would unlink *its* name.
          await new Promise<void>((resolve) => {
            // `close` waits for open connections; a probe that is still half-open must not hold the lock for ever.
            const timer = setTimeout(resolve, RELEASE_CLOSE_TIMEOUT_MS);
            timer.unref();
            server.close(() => { clearTimeout(timer); resolve(); });
          });
          // The diagnostics file is ours to remove only while it still names us: a successor may already have
          // written its own pid there, and deleting that would be exactly the "deleted a name we did not create"
          // this design refuses to do — even if this file is never the decision.
          const current = await readFile(lockPath, 'utf8').catch(() => null);
          if (current !== null && current.startsWith(`${String(process.pid)} `)) await rm(lockPath, { force: true }).catch(() => undefined);
        }
      };
    }
    const state = await socketState(socketPath);
    if (state === 'held') throw new Error(`WATCHER_BUSY: another adpc process is holding ${lockPath}; let it finish and retry`);
    if (state === 'unknown') throw new Error(`WATCHER_BUSY: cannot prove whether ${lockPath} is free; refusing to take it (socket: ${socketPath})`);
    await new Promise((resolve) => setTimeout(resolve, STALE_RETRY_MS));
  }
  // Deliberately not "nothing is running": all we observed is a name nobody answered on for the window above, and a
  // holder between crash and reclaim looks identical. Say what was seen, then let a human confirm and clear it.
  throw new Error(`WATCHER_BUSY: a dead adpc process left the lifecycle socket ${socketPath}; nobody answered on it for ${String(STALE_RETRIES * STALE_RETRY_MS)}ms. Check first that no adpc command is running, then remove it: rm ${shellQuote(socketPath)}`);
}

/**
 * @internal exported so the tests can clean up a socket a killed holder left behind.
 * The socket sits beside the lock when that path is short enough, so the name is per project, per directory, and
 * not affected by a differing `TMPDIR` between a terminal, cron and launchd. Longer project paths fall back to a
 * digest in the system temp dir, where a differing TMPDIR does split the name — accepted, and noted in SETUP.md.
 */
export async function lifecycleSocketPath(lockPath: string): Promise<string> {
  const beside = `${lockPath}.sock`;
  if (Buffer.byteLength(beside) <= SOCKET_PATH_LIMIT) return beside;
  // Digest the *directory's* canonical path with the file name appended, never the lock file's: the directory exists
  // before the lock is taken (`withLifecycleLock` creates it), the lock file usually does not. Resolving the file
  // itself makes the digest change the moment acquire writes its diagnostics, so one project would get two socket
  // names depending on whether the lock file happened to exist — two names, two locks, no mutual exclusion.
  const parent = await realpath(dirname(lockPath)).catch(() => dirname(lockPath));
  const canonical = join(parent, basename(lockPath));
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  return join(tmpdir(), `adpc-lifecycle-${digest}.sock`);
}

// macOS reports a taken unix socket path as EEXIST (Linux says EADDRINUSE); both mean "the name is taken".
const isBusy = (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE' || error.code === 'EEXIST' || error.errno === -48 || error.errno === -98 || error.errno === -17 || /EADDRINUSE|EEXIST/.test(error.message);
const isDenied = (error: NodeJS.ErrnoException) => error.code === 'EACCES' || error.code === 'EPERM' || error.errno === -13 || error.errno === -1;

async function tryListen(socketPath: string): Promise<Server | null> {
  return await new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    let settled = false;
    const settle = (result: Server | null | Error) => {
      if (settled) return;
      settled = true;
      if (result instanceof Error) { server.close(() => undefined); reject(result); return; }
      resolve(result);
    };
    server.on('error', (error: NodeJS.ErrnoException) => {
      if (isBusy(error)) { settle(null); return; }
      // Not "someone holds it": we are not allowed to use the name at all. Say so instead of reporting BUSY.
      if (isDenied(error)) {
        settle(new Error(`cannot create the lifecycle socket ${socketPath}: permission denied`));
        return;
      }
      settle(new Error(`cannot create the lifecycle socket ${socketPath}: ${error.code ?? error.message}`));
    });
    try { server.listen(socketPath, () => settle(server)); } catch (error) {
      // For a unix path, `listen` can throw the bind error synchronously instead of emitting it — and on macOS a
      // taken name throws `EEXIST`, so this branch has to classify with the same predicates as the async one.
      const failure = error as NodeJS.ErrnoException;
      if (isBusy(failure)) { settle(null); return; }
      if (isDenied(failure)) { settle(new Error(`cannot create the lifecycle socket ${socketPath}: permission denied`)); return; }
      settle(failure);
    }
  });
}

/** A live holder accepts a connection; a dead one leaves a file behind that refuses it. */
async function socketState(socketPath: string): Promise<'held' | 'stale' | 'unknown'> {
  return await new Promise((resolve) => {
    const socket = connect(socketPath);
    // A holder that is SIGSTOPped or has a full backlog would otherwise hang us here for ever.
    const timer = setTimeout(() => { socket.destroy(); resolve('unknown'); }, CONNECT_TIMEOUT_MS);
    const settle = (state: 'held' | 'stale' | 'unknown') => { clearTimeout(timer); socket.destroy(); resolve(state); };
    socket.once('connect', () => settle('held'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      settle(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'stale' : 'unknown');
    });
  });
}

/** Single-quote for a shell so a path holding `'` is still copy-pasteable. */
function shellQuote(path: string): string { return `'${path.split("'").join("'\\''")}'`; }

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

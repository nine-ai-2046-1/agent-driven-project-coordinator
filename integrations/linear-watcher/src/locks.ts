import { link, open, readFile, rename, stat, unlink, utimes } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { join } from 'node:path';

/**
 * The two lock files (design §4.1): `locks/workspace.lock`, then `locks/<issueId>.lock` in sorted order.
 *
 * Every rule here exists because the naive version of it is wrong in a way that only shows up under a
 * race:
 *
 *  - **staleness needs two conditions**, not one formula. A silent heartbeat alone would reclaim a run
 *    that is merely slow; a dead pid alone would reclaim one that died a second ago and is still
 *    flushing. It takes both — plus an `acquiredAt` backstop for the owner that hangs while beating.
 *  - **the heartbeat is the file's mtime.** `utimes` does not rewrite the token, so the token's
 *    `heartbeatAt` is a convenience copy for `doctor`, never the signal.
 *  - **reclaim and release both rename**, then verify the token of the file that moved. `unlink` after
 *    a read can delete a successor's lock, which turns a two-process race into a three-process one.
 */

export interface LockToken {
  lockId: string;
  pid: number;
  pidStartedAt: string | null;
  host: string;
  issueId: string | null;
  acquiredAt: string;
  heartbeatAt: string;
}

export interface LockTimings {
  /** A dispatch may legally hold the lock this long. */
  dispatchTimeoutMs: number;
  heartbeatIntervalMs: number;
}

export const DEFAULT_LOCK_TIMINGS: LockTimings = { dispatchTimeoutMs: 15 * 60_000, heartbeatIntervalMs: 30_000 };

export interface ProcessProbe {
  alive(pid: number): boolean;
  /** Best-effort start stamp, used to catch a recycled pid. `null` when it cannot be read. */
  startedAt(pid: number): string | null;
}

export const defaultProcessProbe: ProcessProbe = {
  alive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  },
  startedAt(pid: number): string | null {
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' });
    const text = (result.stdout ?? '').trim();
    return result.status === 0 && text.length > 0 ? text : null;
  }
};

export class LockBusy extends Error {
  constructor(readonly file: string, readonly holder: LockToken | null, reason: string) { super(`LOCK_BUSY: ${file} (${reason})`); this.name = 'LockBusy'; }
}

export type StaleReason = 'host-mismatch' | 'heartbeat-silent-and-process-gone' | 'acquired-at-backstop';

export interface LockHandle {
  file: string;
  token: LockToken;
  /** Bump the lock file's mtime. Cheap enough to call on an interval. */
  heartbeat(): Promise<void>;
  /** Rename, verify the token, then delete. Never a bare unlink. */
  release(): Promise<boolean>;
  stopHeartbeat(): void;
}

export function lockPath(directory: string, name: string): string {
  return join(directory, name.endsWith('.lock') ? name : `${name}.lock`);
}

/**
 * Why the lock at `file` may be taken, or `null` if it is live.
 *
 * `silent` is measured from the file's mtime — the heartbeat — and `gone` from the pid **plus** its
 * start stamp, because pids are recycled.
 */
export function staleReason(token: LockToken, mtimeMs: number, nowMs: number, timings: LockTimings, probe: ProcessProbe = defaultProcessProbe, localHost: string = hostname()): StaleReason | null {
  if (token.host !== localHost) return 'host-mismatch';
  const silentMs = nowMs - mtimeMs;
  const startedAt = probe.startedAt(token.pid);
  const recycled = token.pidStartedAt !== null && startedAt !== null && startedAt !== token.pidStartedAt;
  const gone = !probe.alive(token.pid) || recycled;
  if (silentMs > 3 * timings.heartbeatIntervalMs && gone) return 'heartbeat-silent-and-process-gone';
  const held = nowMs - Date.parse(token.acquiredAt);
  // The backstop is for a holder that is hung but still beating: the heartbeat alone must never be
  // enough to hold the workspace, and death alone must never be enough to take it.
  if (Number.isFinite(held) && held > 2 * timings.dispatchTimeoutMs) return 'acquired-at-backstop';
  return null;
}

export interface AcquireOptions {
  now?: () => number;
  timings?: LockTimings;
  probe?: ProcessProbe;
  host?: string;
  lockId?: string;
}

export async function acquireLock(directory: string, name: string, issueId: string | null, options: AcquireOptions = {}): Promise<LockHandle> {
  const file = lockPath(directory, name);
  const now = options.now ?? Date.now;
  const timings = options.timings ?? DEFAULT_LOCK_TIMINGS;
  const probe = options.probe ?? defaultProcessProbe;
  const host = options.host ?? hostname();
  const lockId = options.lockId ?? cryptoRandom();
  const token: LockToken = { lockId, pid: process.pid, pidStartedAt: probe.startedAt(process.pid), host, issueId, acquiredAt: new Date(now()).toISOString(), heartbeatAt: new Date(now()).toISOString() };
  const body = JSON.stringify(token);

  for (let attempt = 0; attempt < 4; attempt++) {
    if (await createExclusive(file, body)) return handleFor(file, token, timings);
    const observed = await observe(file);
    if (!observed) continue; // it vanished between the create and the read: try again
    const reason = staleReason(observed.token, observed.mtimeMs, now(), timings, probe, host);
    if (reason === null) throw new LockBusy(file, observed.token, 'held by a live owner');
    await reclaim(file, observed.token, reason, token, { now, timings, probe, host });
  }
  throw new LockBusy(file, null, 'could not acquire after four attempts');
}

/**
 * Reclaim one stale lock. Only one reclaimer runs at a time — a second one gets `LockBusy` — and the
 * identity is re-read *inside* that mutex immediately before the rename, so a lock that was already
 * replaced is refused instead of displaced.
 *
 * If identity still disagrees after the rename, the lock is put back with `link`, which fails when the
 * path is occupied: `rename` would overwrite a lock someone created in the meantime, and that is exactly
 * how two owners used to appear (found by the five-process reclaim race, 2026-12-16).
 */
async function reclaim(file: string, judged: LockToken, reason: StaleReason, mine: LockToken, context: { now: () => number; timings: LockTimings; probe: ProcessProbe; host: string }): Promise<void> {
  const mutex = `${file}.reclaim`;
  const claimed = await createExclusive(mutex, JSON.stringify({ pid: mine.pid, judge: judged.lockId, at: new Date(context.now()).toISOString() }));
  if (!claimed) {
    const held = await stat(mutex).catch(() => null);
    // A reclaimer that died holding the mutex must not block reclaim forever; nothing else uses it.
    if (held && context.now() - held.mtimeMs > 3 * context.timings.heartbeatIntervalMs) await unlink(mutex).catch(() => undefined);
    throw new LockBusy(file, judged, `another reclaimer is active (${reason})`);
  }
  try {
    const again = await observe(file);
    if (!again || again.token.lockId !== judged.lockId) throw new LockBusy(file, again?.token ?? null, 'the lock changed while it was being reclaimed');
    const scratch = `${file}.stale.${mine.lockId}`;
    try { await rename(file, scratch); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new LockBusy(file, null, 'the lock vanished while it was being reclaimed');
      throw error;
    }
    const moved = await readTokenOrNull(scratch);
    if (!moved || moved.lockId !== judged.lockId) {
      await restoreNoClobber(scratch, file);
      throw new LockBusy(file, moved, 'the lock changed while it was being reclaimed');
    }
    await unlink(scratch).catch(() => undefined);
  } finally {
    await unlink(mutex).catch(() => undefined);
  }
}

/** Put a lock back only if the path is still free: `rename` would clobber a newer owner. */
async function restoreNoClobber(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Someone owns the path now; our copy is a duplicate of a file we were never entitled to.
  }
  await unlink(from).catch(() => undefined);
}

function handleFor(file: string, token: LockToken, timings: LockTimings): LockHandle {
  let timer: NodeJS.Timeout | null = null;
  const beat = async (): Promise<void> => {
    const now = new Date();
    // `utimes` bumps mtime only: the token stays byte-identical, so a reader never sees half a file.
    await utimes(file, now, now).catch(() => undefined);
  };
  timer = setInterval(() => { void beat(); }, timings.heartbeatIntervalMs);
  timer.unref();
  return {
    file,
    token,
    heartbeat: beat,
    async release(): Promise<boolean> {
      if (timer) { clearInterval(timer); timer = null; }
      const scratch = `${file}.released.${token.lockId}`;
      try { await rename(file, scratch); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
      const moved = await readTokenOrNull(scratch);
      if (!moved || moved.lockId !== token.lockId) {
        // Same no-clobber rule as reclaim: we may not overwrite a newer owner's file.
        await restoreNoClobber(scratch, file);
        return false;
      }
      await unlink(scratch).catch(() => undefined);
      return true;
    },
    stopHeartbeat(): void { if (timer) { clearInterval(timer); timer = null; } }
  };
}

/**
 * Take the workspace lock and the issue locks in one fixed order. Two entry points that disagree about
 * the order are a deadlock generator, not a mutex (§4.1).
 */
export async function acquireAll(directory: string, issueIds: string[], options: AcquireOptions = {}): Promise<LockHandle[]> {
  const handles: LockHandle[] = [];
  try {
    handles.push(await acquireLock(directory, 'workspace', null, options));
    for (const issueId of [...new Set(issueIds)].sort()) {
      handles.push(await acquireLock(directory, issueId, issueId, options));
    }
    return handles;
  } catch (error) {
    for (const handle of [...handles].reverse()) await handle.release().catch(() => undefined);
    throw error;
  }
}

export async function releaseAll(handles: LockHandle[]): Promise<void> {
  for (const handle of [...handles].reverse()) {
    await handle.release().catch(() => undefined);
  }
}

async function createExclusive(file: string, body: string): Promise<boolean> {
  try {
    const handle = await open(file, 'wx', 0o600);
    try { await handle.writeFile(body, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

async function observe(file: string): Promise<{ token: LockToken; mtimeMs: number } | null> {
  try {
    const [token, info] = await Promise.all([readTokenOrNull(file), stat(file)]);
    return token ? { token, mtimeMs: info.mtimeMs } : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readTokenOrNull(file: string): Promise<LockToken | null> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<LockToken>;
    if (typeof value.lockId !== 'string' || typeof value.pid !== 'number' || typeof value.acquiredAt !== 'string' || typeof value.host !== 'string') return null;
    return {
      lockId: value.lockId,
      pid: value.pid,
      pidStartedAt: typeof value.pidStartedAt === 'string' ? value.pidStartedAt : null,
      host: value.host,
      issueId: typeof value.issueId === 'string' ? value.issueId : null,
      acquiredAt: value.acquiredAt,
      heartbeatAt: typeof value.heartbeatAt === 'string' ? value.heartbeatAt : value.acquiredAt
    };
  } catch { return null; }
}

function cryptoRandom(): string {
  return `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
}

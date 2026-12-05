import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WatcherState } from './types.js';

export interface CommandResult { stdout: string; stderr: string; code: number }

const FS_DEADLINE_MS = 30_000;

export async function run(command: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), code: code ?? 1 }));
  });
}

export async function checked(command: string, args: string[], cwd: string, label: string): Promise<string> {
  const result = await run(command, args, cwd);
  if (result.code !== 0) throw new Error(`${label} failed (${result.code}): ${result.stderr.trim() || 'no diagnostic'}`);
  return result.stdout;
}

export interface TimedResult extends CommandResult { timedOut: boolean }

/**
 * Run a child with a hard wall-clock ceiling. Returns instead of throwing when the ceiling is hit.
 *
 * The child gets its own process group (`detached`) and is signalled by group, because `opencode`
 * spawns its own descendants: killing only the direct child leaves those descendants holding the
 * stdout/stderr pipes, so `close` never fires and the poll stalls on the very timeout meant to save it.
 * As a last resort the streams are destroyed and the promise resolves on a short settle timer.
 */
export async function runWithTimeout(command: string, args: string[], cwd: string, timeoutMs: number, graceMs = 2_000, settleMs = 500): Promise<TimedResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: process.env, detached: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const signal = (name: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, name); } catch { try { child.kill(name); } catch { /* already gone */ } }
    };
    const resolveOnce = (code: number | null) => {
      if (settled) return;
      settled = true;
      for (const item of timers) clearTimeout(item);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), code: timedOut ? 124 : (code ?? 1), timedOut });
    };
    timers.push(setTimeout(() => {
      timedOut = true;
      signal('SIGTERM');
      timers.push(setTimeout(() => {
        signal('SIGKILL');
        timers.push(setTimeout(() => resolveOnce(null), settleMs));
      }, graceMs));
    }, timeoutMs));
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (error) => { if (settled) return; settled = true; for (const item of timers) clearTimeout(item); reject(error); });
    child.once('close', (code) => resolveOnce(code));
  });
}

export async function atomicWriteJson(path: string, value: WatcherState): Promise<void> {
  await fsGuard(mkdir(dirname(path), { recursive: true, mode: 0o700 }), 'mkdir state directory');
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  const handle = await fsGuard(open(temporary, 'wx', 0o600), 'open temporary state file');
  let closed = false;
  try {
    await fsGuard(handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'), 'write temporary state file');
    await fsGuard(handle.sync(), 'sync temporary state file');
    await fsGuard(handle.close(), 'close temporary state file');
    closed = true;
    await fsGuard(rename(temporary, path), 'rename state file');
  } catch (error) {
    if (!closed) await fsGuard(handle.close(), 'close temporary state file').catch(() => undefined);
    await fsGuard(unlink(temporary), 'remove temporary state file').catch(() => undefined);
    throw error;
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

const EMPTY_LOCK_GRACE_MS = 60_000;

/** Locks this process currently holds, and attempts in flight (a reservation guards the create window). */
const heldLocks = new Set<string>();
const lockReservations = new Set<string>();

/**
 * Decide whether an existing lock belongs to nobody, and if so remove it *atomically*.
 *
 * Reclamation renames the lock away before anything is re-created: `rename` succeeds for exactly one
 * contender, so two ticks cannot both conclude "it was stale" and then both start polling. A contender that
 * loses the race gets ENOENT, treats the lock as owned, and simply skips this tick.
 *
 * A lock recording our own pid is also reclaimed: that can only be left by our own failed release, and
 * refusing it would strand this process forever.
 */
async function reclaimStaleLock(path: string): Promise<boolean> {
  let raw: string;
  let mtimeMs: number;
  try {
    mtimeMs = (await fsGuard(stat(path), 'stat lock file')).mtimeMs;
    raw = await fsGuard(readRegularFile(path), 'read lock file');
  } catch { return false; }
  const pid = Number.parseInt(raw.trim(), 10);
  const stale = Number.isInteger(pid) && pid > 0
    ? (pid === process.pid && !heldLocks.has(path)) || !pidAlive(pid)
    : Date.now() - mtimeMs > EMPTY_LOCK_GRACE_MS;
  if (!stale) return false;
  const claimed = `${path}.reclaim-${process.pid}-${Date.now()}`;
  try {
    await fsGuard(rename(path, claimed), 'reclaim stale lock file');
  } catch { return false; }
  await fsGuard(unlink(claimed), 'remove reclaimed lock file').catch(() => undefined);
  return true;
}

export async function acquireLock(path: string): Promise<() => Promise<void>> {
  // Reserve synchronously: two concurrent ticks in this process must never both reach `open`, and the
  // reservation is what tells stale-lock reclamation that a pid matching ours is genuinely in use.
  if (heldLocks.has(path) || lockReservations.has(path)) {
    throw Object.assign(new Error(`lock ${path} is already held by this process`), { code: 'EEXIST' });
  }
  lockReservations.add(path);
  try {
    await fsGuard(mkdir(dirname(path), { recursive: true, mode: 0o700 }), 'mkdir lock directory');
    let handle;
    try {
      handle = await fsGuard(open(path, 'wx', 0o600), 'open lock file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await reclaimStaleLock(path))) throw error;
      handle = await fsGuard(open(path, 'wx', 0o600), 'open lock file');
    }
    try {
      await fsGuard(handle.writeFile(`${process.pid}\n`, 'utf8'), 'write lock file');
      await fsGuard(handle.sync(), 'sync lock file');
    } catch (error) {
      // Never leave a half-initialised lock behind: it would strand every later poll.
      await fsGuard(handle.close(), 'close lock file').catch(() => undefined);
      await fsGuard(unlink(path), 'remove uninitialised lock file').catch(() => undefined);
      throw error;
    }
    await fsGuard(handle.close(), 'close lock file').catch(() => undefined);
    lockReservations.delete(path);
    heldLocks.add(path);
  } catch (error) {
    lockReservations.delete(path);
    throw error;
  }
  return async () => {
    try { await fsGuard(unlink(path), 'release lock file').catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
    finally { heldLocks.delete(path); }
  };
}

export async function fileExists(path: string): Promise<boolean> {
  try { const item = await fsGuard(stat(path), `stat ${path}`); return item.isFile(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/**
 * Read a file only if it is a regular file, using the very descriptor that gets read.
 *
 * Two hazards are closed at once: `open` uses O_NONBLOCK so a FIFO cannot park the poll inside `open`,
 * and the type check uses `fstat` on the open descriptor, so a path swapped between `stat` and `readFile`
 * cannot slip a non-regular file past the guard. Every read in the poll path goes through here.
 * `noFollow` adds O_NOFOLLOW so a symbolic link is refused at open time (ELOOP) rather than resolved.
 */
export async function readRegularFile(path: string, options: { noFollow?: boolean } = {}): Promise<string> {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (options.noFollow ? constants.O_NOFOLLOW : 0);
  const handle = await fsGuard(open(path, flags), `open ${path}`);
  try {
    const info = await fsGuard(handle.stat(), `stat ${path}`);
    if (!info.isFile()) {
      const kind = info.isFIFO() ? 'a FIFO' : info.isDirectory() ? 'a directory' : `mode ${info.mode.toString(8)}`;
      throw new Error(`${path} is not a regular file (${kind})`);
    }
    return await fsGuard(handle.readFile({ encoding: 'utf8' }), `read ${path}`);
  } finally {
    // A wedged close must not outlive the deadline that already fired for the read.
    await fsGuard(handle.close(), `close ${path}`).catch(() => undefined);
  }
}

/**
 * Bound a promise that wraps an unbounded syscall (e.g. `realpath` on an unresponsive mount).
 * The underlying call cannot be cancelled, but the poll must not be held by it.
 */
export async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms);
    timer.unref?.();
  });
  try { return await Promise.race([promise, deadline]); } finally { if (timer) clearTimeout(timer); }
}

/** Every filesystem resolution on the poll path goes through this: an unresponsive mount must not hold a tick. */
export function fsGuard<T>(promise: Promise<T>, label: string): Promise<T> {
  return withDeadline(promise, FS_DEADLINE_MS, label);
}

export async function readJsonFile(path: string): Promise<unknown> {
  const raw = await readRegularFile(path);
  try { return JSON.parse(raw); } catch { throw new Error(`${path} contains invalid JSON`); }
}

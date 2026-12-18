import { spawn } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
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

/** Keeps at most `OUTPUT_LIMIT_BYTES` of captured output, dropping from the front: callers read the tail. */
const OUTPUT_LIMIT_BYTES = 1_000_000;

function trim(frames: Buffer[]): void {
  let total = 0;
  for (const frame of frames) total += frame.length;
  while (total > OUTPUT_LIMIT_BYTES && frames.length > 1) {
    total -= frames.shift()!.length;
  }
  if (frames.length === 1 && total > OUTPUT_LIMIT_BYTES) {
    frames[0] = frames[0]!.subarray(total - OUTPUT_LIMIT_BYTES);
  }
}

/**
 * Run a child with a hard wall-clock ceiling. Returns instead of throwing when the ceiling is hit.
 *
 * The child gets its own process group (`detached`) and is signalled by group, because `opencode`
 * spawns its own descendants: killing only the direct child leaves those descendants holding the
 * stdout/stderr pipes, so `close` never fires and the poll stalls on the very timeout meant to save it.
 * As a last resort the streams are destroyed and the promise resolves on a short settle timer.
 */
export async function runWithTimeout(command: string, args: string[], cwd: string, timeoutMs: number, graceMs = 2_000, settleMs = 500): Promise<TimedResult> {
  return await runTimed({ command, args, cwd, timeoutMs, graceMs, settleMs });
}

/**
 * Same ceiling, but the brief goes in on **stdin** rather than in argv.
 *
 * Doubao accepts `-p -` (probe 25), and that is the only way to keep the brief out of `ps`, out of shell
 * quoting and out of ARG_MAX. A child that exits before reading (a fast failure) closes the pipe under
 * us: `EPIPE` there is the child refusing input, not a watcher failure, so it is swallowed and the exit
 * code decides.
 */
export async function runWithTimeoutInput(command: string, args: string[], cwd: string, timeoutMs: number, input: string, graceMs = 2_000, settleMs = 500): Promise<TimedResult> {
  return await runTimed({ command, args, cwd, timeoutMs, graceMs, settleMs, input });
}

async function runTimed(options: { command: string; args: string[]; cwd: string; timeoutMs: number; graceMs: number; settleMs: number; input?: string }): Promise<TimedResult> {
  const { command, args, cwd, timeoutMs, graceMs, settleMs, input } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: process.env, detached: true });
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
      // `close` only means our direct child's stdio closed: a descendant that ignored SIGTERM can
      // still be running in the group. On a timeout the group gets the hard kill regardless, so the
      // tick never proceeds while a delegate it gave up on is still alive to write.
      if (timedOut) signal('SIGKILL');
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
    // Bounded capture: a chatty child must not be able to grow the watcher's RSS for the whole timeout, and
    // the tail is all any caller of this module reads (a verdict envelope, a diagnostic).
    child.stdout?.on('data', (chunk: Buffer) => { stdout.push(chunk); trim(stdout); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr.push(chunk); trim(stderr); });
    child.once('error', (error) => { if (settled) return; settled = true; for (const item of timers) clearTimeout(item); reject(error); });
    child.once('close', (code) => resolveOnce(code));
    if (input !== undefined && child.stdin) {
      // A child that exits before reading is a normal fast failure, not a broken pipe we care about.
      child.stdin.on('error', () => { /* EPIPE: the child refused input; the exit code is the verdict */ });
      child.stdin.end(input);
    }
  });
}

/**
 * Write the watcher state atomically: temp file, fsync, rename.
 *
 * Deliberately *not* deadline-wrapped. A deadline cannot cancel the write, so a tick that gave up while the
 * rename landed afterwards would let the next tick read pre-dispatch state and dispatch the same issue twice.
 * Waiting for a local write is cheaper than a duplicate dispatch, and this file has a single writer (the lock
 * holder), so there is nothing to race.
 */
export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const temporary = await writeTemporary(path, value);
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** Write `value` to a `0600` temporary beside `path` and fsync it; the caller decides whether to rename. */
async function writeTemporary(path: string, value: unknown): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  const handle = await open(temporary, 'wx', 0o600);
  let closed = false;
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    closed = true;
    return temporary;
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * What a file looked like to the reader that is about to write it back: the descriptor's identity, and the
 * exact bytes that were parsed. Both are taken from the same open descriptor, so they describe one version.
 */
export interface ReadSnapshot {
  identity: FileIdentity;
  text: string;
}

export interface FileIdentity {
  ino: number;
  size: number;
  mtimeMs: number;
}

function identityOf(info: Stats): FileIdentity {
  return { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs };
}

/**
 * One bounded rendering of a file's identity for a log line. `ino` is left out on purpose: it answers nothing a
 * reader of the log can act on, and `mtime`/`size` is what tells an operator whether their writer won.
 */
export function describeIdentity(identity: FileIdentity | null): string {
  return identity === null ? 'absent' : `mtime=${new Date(identity.mtimeMs).toISOString()} size=${identity.size}`;
}

/**
 * `atomicWriteJsonIf` refused the write: the file is no longer the version that was read, and the rename would
 * have replaced whatever landed in between. Both identities travel with the error so the caller can log what it
 * lost to instead of guessing.
 */
export class FileRacedError extends Error {
  readonly code = 'ERACED';
  readonly expected: FileIdentity;
  readonly actual: FileIdentity | null;

  constructor(path: string, expected: FileIdentity, actual: FileIdentity | null) {
    super(`${path} changed since it was read (read: ${describeIdentity(expected)}, now: ${describeIdentity(actual)})`);
    this.name = 'FileRacedError';
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Atomic write, conditioned on the file still being the version `expected` was read from.
 *
 * `atomicWriteJson` is tmp + rename and cannot carry a precondition: `rename` replaces whatever is at the path.
 * So the precondition is checked as late as that allows — after the temporary is written and fsynced, immediately
 * before the rename. Anything that landed after the read is then either seen here (and the write abandoned, the
 * temporary discarded) or lost in the one-syscall gap between this check and the rename, which no filesystem
 * rename offers a way to close. Best-effort is the honest description; "the other writer's file survives" is what
 * it buys, against a window that used to be the whole read → parse → decide path.
 */
export async function atomicWriteJsonIf(path: string, value: unknown, expected: ReadSnapshot): Promise<void> {
  const temporary = await writeTemporary(path, value);
  try {
    const verdict = await stillCurrent(path, expected);
    if (!verdict.same) throw new FileRacedError(path, expected.identity, verdict.actual);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * Is the path still the version that was read?
 *
 * Two questions, cheapest first. The identity (`ino` + `mtime` + `size`) catches the ordinary case: another
 * writer renames its own temporary over the path and the inode changes, or it rewrites in place and `mtime`
 * moves. The byte comparison then catches the one case identity cannot — an in-place rewrite of the same length
 * inside the same timestamp tick, which leaves `ino`, `mtime` and `size` untouched. A file that vanished is a
 * mismatch, not a reason to recreate it: the bytes that were read are already known to be gone.
 */
async function stillCurrent(path: string, expected: ReadSnapshot): Promise<{ same: boolean; actual: FileIdentity | null }> {
  let info: Stats;
  try {
    info = await fsGuard(stat(path), `stat ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { same: false, actual: null };
    throw error;
  }
  const actual = identityOf(info);
  if (actual.ino !== expected.identity.ino || actual.mtimeMs !== expected.identity.mtimeMs || actual.size !== expected.identity.size) {
    return { same: false, actual };
  }
  let text: string;
  try {
    text = await readRegularFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { same: false, actual: null };
    throw error;
  }
  return { same: text === expected.text, actual };
}

/** Locks this process currently holds, and attempts in flight (a reservation guards the create window). */
const heldLocks = new Set<string>();
const lockReservations = new Set<string>();

/**
 * Take the poll lock with `O_EXCL`.
 *
 * Cross-process stale-lock reclamation is deliberately *not* attempted. "This lock is stale" is a
 * check-then-act over a file that another watcher may be re-creating at the same instant, and a wrong verdict
 * runs two polls at once, which duplicates dispatches. NIN-389 is about registry capacity, not lock
 * ownership, so the lock keeps main's semantics: the creator removes it, and a lock orphaned by a crash is an
 * operator problem (NIN-394 tracks a safe reclaim). What stays is the part that needs no filesystem race —
 * a synchronous reservation stops two concurrent ticks of this process from both reaching `open`.
 *
 * The create/write/close here carry no deadline on purpose: a deadline cannot cancel them, so a tick that gave
 * up while the create landed afterwards would leave a lock file nobody owns — every later tick would refuse
 * it, which is exactly the stranding this ticket is about. A create that never returns leaves no lock behind,
 * so the worst case is a stuck tick, never two owners.
 */
export async function acquireLock(path: string): Promise<() => Promise<void>> {
  if (heldLocks.has(path) || lockReservations.has(path)) {
    throw Object.assign(new Error(`lock ${path} is already held by this process`), { code: 'EEXIST' });
  }
  lockReservations.add(path);
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const handle = await open(path, 'wx', 0o600);
    try {
      await handle.writeFile(`${process.pid}\n`, 'utf8');
      await handle.sync();
    } catch (error) {
      // We hold the descriptor, so removing our own half-written lock cannot race anyone else. If even that
      // fails, say so loudly: a stray lock refuses every later tick, and silently swallowing the cleanup error
      // is how a running watcher stops polling without anyone noticing.
      await handle.close().catch(() => undefined);
      try {
        await unlink(path);
      } catch (cleanupError) {
        const first = error instanceof Error ? error.message : String(error);
        const second = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new Error(`lock ${path} could not be initialised (${first}) and the stray lock could not be removed (${second}); delete it before the next tick`);
      }
      throw error;
    }
    // A close that fails after the pid was written still leaves a lock; say so instead of swallowing it,
    // because a silent failure here is how a watcher stops polling with nobody noticing.
    try {
      await handle.close();
    } catch (closeError) {
      lockReservations.delete(path);
      const why = closeError instanceof Error ? closeError.message : String(closeError);
      throw new Error(`lock ${path} was written but its descriptor could not be closed (${why}); delete it before the next tick`);
    }
    lockReservations.delete(path);
    heldLocks.add(path);
  } catch (error) {
    lockReservations.delete(path);
    throw error;
  }
  return async () => {
    try { await unlink(path).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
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
  return (await readRegularFileWithIdentity(path, options)).text;
}

/**
 * The same read, keeping the identity of the descriptor it read from.
 *
 * `fstat` on the open handle describes exactly the version whose bytes were returned, which `stat(path)` before
 * or after cannot promise: a rename can happen in either gap. That identity is what `atomicWriteJsonIf` compares
 * against, so a write-back can refuse a file it is no longer looking at.
 */
export async function readRegularFileWithIdentity(path: string, options: { noFollow?: boolean } = {}): Promise<{ text: string; identity: FileIdentity }> {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (options.noFollow ? constants.O_NOFOLLOW : 0);
  const handle = await fsGuard(open(path, flags), `open ${path}`);
  try {
    const info = await fsGuard(handle.stat(), `stat ${path}`);
    if (!info.isFile()) {
      const kind = info.isFIFO() ? 'a FIFO' : info.isDirectory() ? 'a directory' : `mode ${info.mode.toString(8)}`;
      throw new Error(`${path} is not a regular file (${kind})`);
    }
    const text = await fsGuard(handle.readFile({ encoding: 'utf8' }), `read ${path}`);
    return { text, identity: identityOf(info) };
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
  return (await readJsonSnapshot(path)).raw;
}

/** Read a JSON file together with the snapshot a conditional write-back is conditioned on. */
export async function readJsonSnapshot(path: string): Promise<{ raw: unknown; snapshot: ReadSnapshot }> {
  const snapshot = await readRegularFileWithIdentity(path);
  try {
    return { raw: JSON.parse(snapshot.text) as unknown, snapshot };
  } catch {
    throw new Error(`${path} contains invalid JSON`);
  }
}

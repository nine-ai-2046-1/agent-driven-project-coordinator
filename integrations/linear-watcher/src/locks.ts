import { link, open, readFile, rename, stat, unlink, utimes } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { MAX_DISPATCH_TIMEOUT_MS } from './timeout-policy.js';

/**
 * The two lock files (design §4.1): `locks/workspace.lock`, then `locks/<issueId>.lock` in sorted order.
 *
 * Every rule here exists because the naive version of it is wrong in a way that only shows up under a
 * race:
 *
 *  - **staleness needs two conditions**, not one formula. A silent heartbeat alone would reclaim a run
 *    that is merely slow; a dead pid alone would reclaim one that died a second ago and is still
 *    flushing. It takes both — plus an `acquiredAt` backstop for the owner that hangs while beating.
 *  - **a lock appears atomically and complete.** The token is written to a temporary file, fsynced, then
 *    `link`ed into place. `open(wx)` + write leaves a window where the path exists and is empty, and an
 *    empty lock file was a permanent wedge: it is neither a token nor reclaimable.
 *  - **every removal is rename-then-verify.** `unlink` after a read can delete a successor's file, which
 *    turns a two-process race into a three-process one. The `.reclaim` mutex follows the same rule: it
 *    carries its own id, and it is only removed by the process that owns that id.
 *  - **the heartbeat checks identity.** `utimes` alone would keep a successor's lock alive on behalf of an
 *    owner that was already displaced; the beat re-reads the token first and marks the handle lost.
 */

export interface LockToken {
  lockId: string;
  pid: number;
  pidStartedAt: string | null;
  host: string;
  issueId: string | null;
  acquiredAt: string;
  heartbeatAt: string;
  /**
   * The budget the holder is actually working under, recorded by the holder.
   *
   * Without this, staleness was judged with the *contender's* copy of the timing policy: the default
   * `acquiredAt` backstop was 2 x 15 minutes while a dispatch could legally run for 60, so a healthy
   * 40-minute card was reclaimed at minute 30 and two writers shared one workspace. Optional because tokens
   * written before this field existed must still parse.
   */
  dispatchTimeoutMs?: number;
  heartbeatIntervalMs?: number;
}

export interface LockTimings {
  /** A dispatch may legally hold the lock this long. */
  dispatchTimeoutMs: number;
  heartbeatIntervalMs: number;
}

/**
 * Aligned with `DEFAULT_DISPATCH_TIMEOUT_MS` (60 minutes) on purpose: the backstop is `2 x` this, and it must
 * never fire inside a dispatch that is still inside its budget. A per-card label or the runtime file can ask
 * for more, which is why the holder records its own value on the token (see `LockToken`).
 */
export const DEFAULT_LOCK_TIMINGS: LockTimings = { dispatchTimeoutMs: 60 * 60_000, heartbeatIntervalMs: 30_000 };

/**
 * Timings for a dispatch that has resolved its own budget.
 *
 * The heartbeat is what has to fit three times inside the budget (`assertTimings`), so a short card — a
 * `timeout:30s` label, say — gets a shorter beat instead of an assertion failure. The floor is one second:
 * a beat faster than that is a busy loop, and the caller asked for a very short dispatch, not a busy loop.
 */
export function timingsForDispatch(dispatchTimeoutMs: number, base: LockTimings = DEFAULT_LOCK_TIMINGS): LockTimings {
  const heartbeat = Math.min(base.heartbeatIntervalMs, Math.max(1_000, Math.floor(dispatchTimeoutMs / 3)));
  return { dispatchTimeoutMs, heartbeatIntervalMs: heartbeat };
}

/**
 * The timings a token is judged by: the holder's own values when it recorded them, taking the **larger** of
 * the two per field. Larger, not smaller, and not "the holder's wins outright", because both directions are
 * wrong in the same way — a contender with a longer policy would reclaim a live short run, and a holder with a
 * stale short policy would keep a lock for an hour it has already abandoned. Taking the maximum means a
 * reclaim can never happen earlier than either side's policy allows, which is the only safe direction for a
 * liveness check whose failure mode is two writers.
 *
 * Both halves are **clamped** to the range the CLI itself accepts, because taking the maximum turns any
 * hand-written number into a hostage
 * note: `dispatchTimeoutMs: 1e12` on a lock file (operator-writable by design, and writable by any process
 * running as the same user) would make the `2 x` backstop unreachable and wedge the workspace forever. A
 * recorded budget may not exceed the range the CLI itself accepts, and a recorded heartbeat may not exceed a
 * third of the budget it is judged under — the same invariant `assertTimings` enforces on configured value.
 */
function clampTimings(timings: LockTimings): LockTimings {
  // The contender's copy is clamped for the same reason the recorded one is: whatever produced it (a runtime
  // file written by hand, a caller passing its own object) must not be able to set a budget the CLI itself
  // refuses, or `2 x dispatchTimeoutMs` becomes a backstop that fires next year.
  const dispatchTimeoutMs = Math.min(Math.max(timings.dispatchTimeoutMs, 1), MAX_DISPATCH_TIMEOUT_MS);
  const heartbeatIntervalMs = Math.min(Math.max(timings.heartbeatIntervalMs, 1), Math.floor(dispatchTimeoutMs / 3));
  return { dispatchTimeoutMs, heartbeatIntervalMs };
}

function judgedTimings(token: LockToken, timings: LockTimings): LockTimings {
  const base = clampTimings(timings);
  const recordedDispatch = typeof token.dispatchTimeoutMs === 'number' && Number.isFinite(token.dispatchTimeoutMs) && token.dispatchTimeoutMs > 0
    ? Math.min(token.dispatchTimeoutMs, MAX_DISPATCH_TIMEOUT_MS)
    : 0;
  const recordedHeartbeat = typeof token.heartbeatIntervalMs === 'number' && Number.isFinite(token.heartbeatIntervalMs) && token.heartbeatIntervalMs > 0
    ? token.heartbeatIntervalMs
    : 0;
  const dispatchTimeoutMs = Math.max(recordedDispatch, base.dispatchTimeoutMs);
  return {
    dispatchTimeoutMs,
    // Never above a third: a beat longer than that makes a live owner look silent before its budget ends.
    heartbeatIntervalMs: Math.min(Math.max(recordedHeartbeat, base.heartbeatIntervalMs), Math.floor(dispatchTimeoutMs / 3))
  };
}

/**
 * Timings are configuration, and a zero or negative heartbeat is a lock that never beats — every owner looks
 * dead, every reclaim succeeds, and the two-owner bug comes back through the front door.
 *
 * Both relationships are checked, not just the first: `dispatchTimeoutMs >= heartbeat` only says a dispatch
 * outlives one beat. The staleness rule is **three** silent beats, so a heartbeat longer than a third of the
 * dispatch budget means a legitimate run looks reclaimable before it finishes, and the `acquiredAt` backstop
 * (`2 × dispatchTimeoutMs`) fires after the lock has already been judged silent.
 */
export function assertTimings(timings: LockTimings): void {
  for (const [name, value] of Object.entries(timings)) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`LOCK_TIMINGS: ${name} must be a positive number of milliseconds`);
  }
  if (timings.dispatchTimeoutMs < timings.heartbeatIntervalMs) throw new Error('LOCK_TIMINGS: dispatchTimeoutMs must be at least one heartbeat');
  if (timings.heartbeatIntervalMs * 3 > timings.dispatchTimeoutMs) {
    throw new Error(`LOCK_TIMINGS: heartbeatIntervalMs (${String(timings.heartbeatIntervalMs)}ms) is more than a third of dispatchTimeoutMs (${String(timings.dispatchTimeoutMs)}ms); three silent beats must be shorter than a legal dispatch`);
  }
}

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
    const text = result.stdout ?? '';
    return result.status === 0 && text.trim().length > 0 ? normaliseStart(text) : null;
  }
};

/**
 * `ps lstart` is locale- and whitespace-dependent, so the stamp is compared in a normalised form. The
 * comparison only ever asks "same string?", never "later than", which keeps the clock out of it.
 */
function normaliseStart(value: string): string {
  return value.replace(/\u00a0/g, ' ').trim().replace(/\s+/g, ' ');
}

export type LockBusyKind = 'busy' | 'unreadable';

export class LockBusy extends Error {
  /**
   * `kind` exists so an unreadable file is not mistaken for a live owner. Both are "come back next tick" for the
   * acquire path, but only one of them is a deployment problem an operator has to fix — and a permissions error
   * that masquerades as a busy lock looks exactly like a healthy queue that never moves.
   */
  constructor(readonly file: string, readonly holder: LockToken | null, reason: string, readonly kind: LockBusyKind = 'busy') {
    super(`${kind === 'unreadable' ? 'LOCK_UNREADABLE' : 'LOCK_BUSY'}: ${file} (${reason})`);
    this.name = kind === 'unreadable' ? 'LockUnreadable' : 'LockBusy';
  }
}

/** Raised when a handle that was displaced tries to keep working (or to write a verdict). */
export class LockLost extends Error {
  constructor(readonly file: string) { super(`LOCK_LOST: ${file} is no longer held by this process`); this.name = 'LockLost'; }
}

/**
 * A read that failed for a reason other than "the file is gone" — `EACCES`, `EIO`, `ENOTDIR`. It is
 * deliberately **not** `LockLost`: mistaking a permission error for displacement turns a fixable deployment
 * problem into "release the lock and let the next process in", which is the one reaction that is unsafe.
 */
export class LockIoError extends Error {
  constructor(readonly file: string, readonly code: string, detail: string) { super(`LOCK_IO: ${file} (${code}: ${detail})`); this.name = 'LockIoError'; }
}

/** `host-mismatch` alone no longer makes a lock stale: a renamed machine must not reclaim a live owner. */
export type StaleReason = 'host-mismatch-and-silent' | 'heartbeat-silent-and-process-gone' | 'acquired-at-backstop' | 'unreadable-and-old';

export interface LockHandle {
  file: string;
  token: LockToken;
  /** Bump the lock file's mtime — after re-reading the token, so a displaced owner learns it lost. */
  heartbeat(): Promise<void>;
  /** Rename, verify the token, then delete. Never a bare unlink. */
  release(): Promise<boolean>;
  stopHeartbeat(): void;
  /** True once the beat found a different owner at this path. */
  lost(): boolean;
  /**
   * Called before the side effect that must not happen twice: a dispatch, an intent write, a verdict.
   *
   * It re-reads the file instead of trusting the cached flag: a process that was suspended (laptop lid,
   * SIGSTOP, a long `ps`) has not beaten, so its flag still says "held" while the lock has been reclaimed.
   */
  assertHeld(): Promise<void>;
}

/**
 * Lock file names are path components, so they are restricted to what an identifier and the reserved names
 * can be: `../` must not escape the lock directory, and an issue must not be able to take `workspace.lock`.
 */
export function lockPath(directory: string, name: string): string {
  const base = name.endsWith('.lock') ? name.slice(0, -'.lock'.length) : name;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base)) throw new Error(`LOCK_NAME_INVALID: ${JSON.stringify(name)} is not a lock name`);
  if (name === 'workspace' || name === 'workspace.lock') return join(directory, 'workspace.lock');
  return join(directory, `${base}.lock`);
}

/**
 * Why the lock at `file` may be taken, or `null` if it is live.
 *
 * `silent` is measured from the file's mtime — the heartbeat — and `gone` from the pid **plus** its start
 * stamp, because pids are recycled.
 */
export function staleReason(token: LockToken, mtimeMs: number, nowMs: number, timings: LockTimings, probe: ProcessProbe = defaultProcessProbe, localHost: string = hostname()): StaleReason | null {
  // Judged by the slower of the two policies, never the faster one: this function decides whether a second
  // writer may start, so every uncertainty has to resolve towards "leave it alone".
  timings = judgedTimings(token, timings);
  const silentMs = nowMs - mtimeMs;
  const startedAt = probe.startedAt(token.pid);
  const recycled = token.pidStartedAt !== null && startedAt !== null && normaliseStart(startedAt) !== normaliseStart(token.pidStartedAt);
  const gone = !probe.alive(token.pid) || recycled;
  if (silentMs > 3 * timings.heartbeatIntervalMs && gone) return 'heartbeat-silent-and-process-gone';
  // A different hostname is a hint, never a verdict: the machine may simply have been renamed. It only
  // authorises a reclaim once the heartbeat is silent too, so a live owner is never displaced by a name.
  if (token.host !== localHost && silentMs > 3 * timings.heartbeatIntervalMs) return 'host-mismatch-and-silent';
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
  assertTimings(timings);
  const probe = options.probe ?? defaultProcessProbe;
  const host = options.host ?? hostname();
  const lockId = options.lockId ?? cryptoRandom();
  const token: LockToken = {
    lockId,
    pid: process.pid,
    pidStartedAt: probe.startedAt(process.pid),
    host,
    issueId,
    acquiredAt: new Date(now()).toISOString(),
    heartbeatAt: new Date(now()).toISOString(),
    dispatchTimeoutMs: timings.dispatchTimeoutMs,
    heartbeatIntervalMs: timings.heartbeatIntervalMs
  };
  const body = JSON.stringify(token);
  const context = { now, timings, probe, host };

  for (let attempt = 0; attempt < 4; attempt++) {
    if (await publishAtomically(file, body, lockId)) return handleFor(file, token, timings);
    const observed = await observe(file);
    if (!observed) continue; // it vanished between the link and the read: try again
    if (observed.token === null) {
      // A lock file that carries no token is either mid-publish by someone else, or a corpse from a crash
      // inside the old `open(wx)` + write window. Young: wait. Old: reclaim as unreadable.
      if (now() - observed.mtimeMs <= 3 * timings.heartbeatIntervalMs) throw new LockBusy(file, null, 'the lock file is unreadable but young', 'unreadable');
      await reclaim(file, null, 'unreadable-and-old', token, context);
      continue;
    }
    const reason = staleReason(observed.token, observed.mtimeMs, now(), timings, probe, host);
    if (reason === null) throw new LockBusy(file, observed.token, 'held by a live owner');
    await reclaim(file, observed.token, reason, token, context);
  }
  throw new LockBusy(file, null, 'could not acquire after four attempts');
}

/**
 * Reclaim one stale lock. Only one reclaimer runs at a time — a second one gets `LockBusy` — and both the
 * staleness judgement and the identity are re-read *inside* that mutex, so a lock that was replaced or
 * refreshed in the meantime is left alone instead of being displaced.
 *
 * If identity still disagrees after the rename, the lock is put back with `link`, which fails when the
 * path is occupied: `rename` would overwrite a lock someone created in the meantime, and that is exactly
 * how two owners used to appear (found by the five-process reclaim race, 2026-12-16).
 */
async function reclaim(
  file: string,
  judged: LockToken | null,
  reason: StaleReason,
  mine: LockToken,
  context: { now: () => number; timings: LockTimings; probe: ProcessProbe; host: string }
): Promise<void> {
  await withReclaimMutex(file, mine, context, async () => {
    const again = await observe(file);
    if (!again) throw new LockBusy(file, null, 'the lock vanished while it was being reclaimed');
    if (again.token === null) {
      if (context.now() - again.mtimeMs <= 3 * context.timings.heartbeatIntervalMs) throw new LockBusy(file, null, 'the lock file is unreadable but young', 'unreadable');
    } else {
      // Re-judge inside the mutex: the owner may have beaten (or been replaced) since we looked.
      const rejudged = staleReason(again.token, again.mtimeMs, context.now(), context.timings, context.probe, context.host);
      if (rejudged === null) throw new LockBusy(file, again.token, 'the lock became live while it was being reclaimed');
      if (judged !== null && again.token.lockId !== judged.lockId) throw new LockBusy(file, again.token, 'the lock changed while it was being reclaimed');
    }
    // Re-prove we still hold the mutex immediately before the rename. A reclaimer that stalled past three
    // heartbeats can be stale-broken by the next one, and waking up to rename the file *now* would move a
    // lock its successor already owns. Verification is what turns "probably still mine" into a refusal.
    await assertMutexHeld(`${file}.reclaim`, mine.lockId);
    const scratch = `${file}.stale.${mine.lockId}`;
    try { await rename(file, scratch); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new LockBusy(file, null, 'the lock vanished while it was being reclaimed');
      throw error;
    }
    const moved = await readTokenOrNull(scratch);
    const expected = judged?.lockId ?? null;
    if (expected === null ? moved !== null : moved?.lockId !== expected) {
      await restoreNoClobber(scratch, file);
      throw new LockBusy(file, moved, 'the lock changed while it was being reclaimed');
    }
    await unlink(scratch).catch(() => undefined);
  });
}

/**
 * The mutex that makes reclaim single-file. It carries its own `lockId`, it beats while it is held, and it is
 * only ever removed after a rename that proves the file still holds that id.
 *
 * The heartbeat is the fix for the second half of the round-1 blocker: without it, a reclaimer that stalled
 * (a slow `ps`, a suspended process) looked dead after three heartbeats, was stale-broken by the next
 * reclaimer, and then woke up holding a mutex that was no longer its own. Beating keeps the window closed, and
 * the verify before rename catches whatever is left of it.
 */
async function withReclaimMutex(
  file: string,
  mine: LockToken,
  context: { now: () => number; timings: LockTimings },
  body: () => Promise<void>
): Promise<void> {
  const mutex = `${file}.reclaim`;
  const mutexId = `${mine.lockId}:mutex`;
  const payload = JSON.stringify({ lockId: mutexId, pid: mine.pid, at: new Date(context.now()).toISOString() });

  for (let attempt = 0; attempt < 2; attempt++) {
    if (await publishAtomically(mutex, payload, `${mine.lockId}-mutex`)) {
      // The beat re-reads the id before it touches the file. Beating a mutex that already belongs to a
      // successor would keep *their* mutex alive on our behalf and hide the fact that we lost it; stopping
      // instead lets `assertMutexHeld` refuse the rename, which is the whole point of having the check.
      const beatOnce = async (): Promise<void> => {
        const live = await readMutexOrNull(mutex);
        if (live === null || live.lockId !== mutexId) {
          clearInterval(beat);
          console.error(`linear-watcher: LOCK_MUTEX_LOST ${mutex} — another reclaimer owns it now; this reclaimer will refuse the rename`);
          return;
        }
        await utimes(mutex, new Date(), new Date()).catch(() => undefined);
      };
      // The rejection is caught **here**, not left to the interval callback: a failed `readMutexOrNull`
      // (EACCES, EIO) inside `setInterval(() => { void … })` used to become an unhandled rejection, and Node
      // terminates the process on those — a reclaim racing an IO error was a crash loop, not an error message.
      // Losing one beat is recoverable (the beat is only liveness); `assertMutexHeld` still decides the rename.
      const beat = setInterval(() => {
        void beatOnce().catch((error: unknown) => {
          console.error(`linear-watcher: LOCK_MUTEX_BEAT_FAILED ${mutex} — ${(error as Error).message}; this beat is skipped`);
        });
      }, context.timings.heartbeatIntervalMs);
      beat.unref();
      try { await body(); } finally {
        clearInterval(beat);
        await removeIfOurs(mutex, mutexId);
      }
      return;
    }
    const held = await readMutexOrNull(mutex);
    const info = await stat(mutex).catch(() => null);
    const ageMs = info === null ? 0 : context.now() - info.mtimeMs;
    // A reclaimer that *died* holding the mutex must not block reclaim forever. The age is measured against
    // the heartbeat the holder writes, so a slow live reclaimer never looks dead; removal is identity-checked.
    if (held !== null && ageMs > 3 * context.timings.heartbeatIntervalMs) {
      await removeIfOurs(mutex, held.lockId);
      continue;
    }
    if (held === null && ageMs > 3 * context.timings.heartbeatIntervalMs) {
      // An unreadable mutex older than three heartbeats is abandoned: its writer either died mid-publish
      // (before `link`, so this path should be impossible) or the bytes were damaged. Without this branch the
      // path is a permanent wedge — no owner to name, and `removeIfOurs` needs one. The break is still
      // rename-then-verify: if the moved file is readable, it belongs to someone and goes straight back.
      //
      // The mtime is re-checked after the rename, not trusted from before it: the file we judged old could have
      // been replaced by a fresh publish in the window between `stat` and `rename`, and breaking *that* one
      // would take a mutex out from under a live reclaimer. Judged-then-moved is only the same file if it was
      // never touched — checked on **inode as well as mtime**, because a replacement republished within the
      // same filesystem timestamp tick carries an identical mtime and would otherwise pass as "unchanged".
      const judgedMtime = info === null ? null : info.mtimeMs;
      const judgedInode = info === null ? null : info.ino;
      const scratch = `${mutex}.broken.${cryptoRandom()}`;
      try { await rename(mutex, scratch); } catch { continue; }
      const movedInfo = await stat(scratch).catch(() => null);
      const moved = await readMutexOrNull(scratch);
      const replaced = moved !== null
        || movedInfo === null
        || (judgedMtime !== null && movedInfo.mtimeMs !== judgedMtime)
        || (judgedInode !== null && movedInfo.ino !== judgedInode);
      if (replaced) {
        await restoreNoClobber(scratch, mutex);
        throw new LockBusy(file, null, 'another reclaimer is active');
      }
      await unlink(scratch).catch(() => undefined);
      console.error(`linear-watcher: LOCK_MUTEX_BROKEN ${mutex} — unreadable and older than three heartbeats; broken once so reclaim can proceed`);
      continue;
    }
    throw new LockBusy(file, null, 'another reclaimer is active');
  }
  throw new LockBusy(file, null, 'another reclaimer is active');
}

/**
 * `LockLost` unless the mutex at `path` still carries *our* id.
 *
 * An unreadable mutex is **not** proof of loss, and it is not proof of ownership either. It is answered with
 * `LockBusy` — "somebody else is active, come back next tick" — because that is the only classification that
 * cannot move a file: `LockLost` would tell the caller "you were displaced", and the `LockIoError` itself would
 * escape as an exception type the acquire path does not classify. The errno is kept in the message, so an
 * operator still sees "fix permissions" instead of a silent retry loop.
 */
async function assertMutexHeld(path: string, ownerLockId: string): Promise<void> {
  let held: { lockId: string } | null;
  try {
    held = await readMutexOrNull(path);
  } catch (error) {
    if (error instanceof LockIoError) {
      throw new LockBusy(path, null, `the reclaim mutex cannot be read (${error.code}); this is a permissions or IO problem, not a live owner — refusing the rename`, 'unreadable');
    }
    throw error;
  }
  if (held === null || held.lockId !== `${ownerLockId}:mutex`) {
    throw new LockLost(path);
  }
}

/** Remove `path` only after a rename proves it still holds `lockId`. */
async function removeIfOurs(path: string, lockId: string): Promise<void> {
  const scratch = `${path}.gone.${cryptoRandom()}`;
  try { await rename(path, scratch); } catch { return; }
  const moved = await readMutexOrNull(scratch);
  if (moved === null || moved.lockId !== lockId) {
    await restoreNoClobber(scratch, path);
    return;
  }
  await unlink(scratch).catch(() => undefined);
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
  let displaced = false;
  const beat = async (): Promise<void> => {
    // Identity first: `utimes` on a path that now holds someone else's token would keep *their* lock
    // looking healthy on behalf of an owner that has already been displaced.
    let live: LockToken | null;
    try {
      live = await readTokenOrNull(file);
    } catch (error) {
      // A transient read failure is not evidence of displacement. Keep the handle, skip this beat, and let
      // the next `assertHeld()` decide — that call propagates the IO error instead of guessing.
      console.error(`linear-watcher: ${(error as Error).message}; skipping this heartbeat`);
      return;
    }
    if (live === null || live.lockId !== token.lockId) {
      displaced = true;
      if (timer) { clearInterval(timer); timer = null; }
      return;
    }
    const now = new Date();
    await utimes(file, now, now).catch(() => undefined);
  };
  // Same rule as the reclaim-mutex beat: an interval callback that returns a rejected promise is an unhandled
  // rejection, and Node exits on those. The beat already swallows its own read failures, so this catch is the
  // backstop for anything that slips past it rather than a second policy.
  timer = setInterval(() => {
    void beat().catch((error: unknown) => {
      console.error(`linear-watcher: LOCK_BEAT_FAILED ${file} — ${(error as Error).message}; this beat is skipped`);
    });
  }, timings.heartbeatIntervalMs);
  timer.unref();
  return {
    file,
    token,
    heartbeat: beat,
    lost: () => displaced,
    async assertHeld(): Promise<void> {
      // `LockIoError` propagates: "I cannot read the lock" must not be answered with "release it".
      const live = await readTokenOrNull(file);
      if (live === null || live.lockId !== token.lockId) {
        displaced = true;
        if (timer) { clearInterval(timer); timer = null; }
        throw new LockLost(file);
      }
    },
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

/**
 * Publish a complete file at `path` in one step: write + fsync a temporary, then `link` it into place.
 * `link` fails with EEXIST when the path is taken, which is the only exclusion primitive that gives a
 * reader either a full token or nothing at all.
 */
async function publishAtomically(path: string, body: string, tag: string): Promise<boolean> {
  const temporary = `${path}.tmp.${tag}.${cryptoRandom()}`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(body, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  try {
    await link(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function observe(file: string): Promise<{ token: LockToken | null; mtimeMs: number } | null> {
  try {
    const info = await stat(file);
    return { token: await readTokenOrNull(file), mtimeMs: info.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * `null` means "no token here" (gone, empty, or not a token). A failed *read* for another reason is thrown:
 * the caller has to be able to tell "somebody else owns this" from "this machine cannot read the lock".
 */
async function readTokenOrNull(file: string): Promise<LockToken | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new LockIoError(file, code, (error as Error).message);
  }
  try {
    const value = JSON.parse(raw) as Partial<LockToken>;
    if (typeof value.lockId !== 'string' || typeof value.pid !== 'number' || typeof value.acquiredAt !== 'string' || typeof value.host !== 'string') return null;
    return {
      lockId: value.lockId,
      pid: value.pid,
      pidStartedAt: typeof value.pidStartedAt === 'string' ? value.pidStartedAt : null,
      host: value.host,
      issueId: typeof value.issueId === 'string' ? value.issueId : null,
      acquiredAt: value.acquiredAt,
      heartbeatAt: typeof value.heartbeatAt === 'string' ? value.heartbeatAt : value.acquiredAt,
      // Optional on purpose: a token from 0.2.x has neither field, and it must still parse. Absent means
      // "judge me by the reader's policy", which is the old behaviour for old locks.
      ...(typeof value.dispatchTimeoutMs === 'number' ? { dispatchTimeoutMs: value.dispatchTimeoutMs } : {}),
      ...(typeof value.heartbeatIntervalMs === 'number' ? { heartbeatIntervalMs: value.heartbeatIntervalMs } : {})
    };
  } catch { return null; }
}

async function readMutexOrNull(file: string): Promise<{ lockId: string } | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new LockIoError(file, code, (error as Error).message);
  }
  try {
    const value = JSON.parse(raw) as { lockId?: unknown };
    return typeof value.lockId === 'string' ? { lockId: value.lockId } : null;
  } catch { return null; }
}

function cryptoRandom(): string {
  return `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
}

/**
 * Fence every handle a caller holds before it performs a side effect. The workspace lock is the one that
 * serialises the run, so losing *any* of them means this process no longer speaks for the card.
 */
export async function assertAllHeld(handles: LockHandle[]): Promise<void> {
  for (const handle of handles) await handle.assertHeld();
}

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LockBusy, acquireAll, acquireLock, assertTimings, DEFAULT_LOCK_TIMINGS, lockPath, releaseAll, staleReason, timingsForDispatch, type ProcessProbe, type LockToken } from './locks.js';

const host = 'test-host';
const timings = { dispatchTimeoutMs: 60_000, heartbeatIntervalMs: 1_000 };
const probe = (alive: boolean, startedAt: string | null = 'start'): ProcessProbe => ({ alive: () => alive, startedAt: () => startedAt });

async function dir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'adpc-lock-'));
  await mkdir(join(root, 'locks'), { recursive: true });
  return join(root, 'locks');
}

const token = (over: Partial<LockToken> = {}): LockToken => ({
  lockId: 'other-lock',
  pid: 4242,
  pidStartedAt: 'start',
  host,
  issueId: 'NIN-1',
  acquiredAt: new Date(0).toISOString(),
  heartbeatAt: new Date(0).toISOString(),
  ...over
});

test('a held lock refuses the second owner', async () => {
  const locks = await dir();
  try {
    const first = await acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings });
    await assert.rejects(acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings }), LockBusy);
    assert.equal(await first.release(), true);
    const second = await acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings });
    assert.equal(await second.release(), true);
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('staleness needs a silent heartbeat AND a gone process', () => {
  const now = 1_000_000;
  const fresh = now - 100;
  const silent = now - 10 * timings.heartbeatIntervalMs;
  // Young enough that the acquiredAt backstop is not what decides these cases.
  const young = { acquiredAt: new Date(now - timings.dispatchTimeoutMs).toISOString() };
  // Both halves: either one alone must leave the lock alone.
  assert.equal(staleReason(token(young), fresh, now, timings, probe(false), host), null, 'a dead pid with a fresh heartbeat may still be flushing');
  assert.equal(staleReason(token(young), silent, now, timings, probe(true), host), null, 'a slow run is not a dead one');
  assert.equal(staleReason(token(young), silent, now, timings, probe(false), host), 'heartbeat-silent-and-process-gone');
  // A recycled pid is gone even though `kill(pid,0)` says otherwise.
  assert.equal(staleReason(token({ ...young, pidStartedAt: 'old-start' }), silent, now, timings, probe(true, 'new-start'), host), 'heartbeat-silent-and-process-gone');
  // A different hostname is a hint, not a verdict: a renamed machine must never displace a live owner.
  assert.equal(staleReason(token({ ...young, host: 'another-machine' }), fresh, now, timings, probe(true), host), null);
  assert.equal(staleReason(token({ ...young, host: 'another-machine' }), silent, now, timings, probe(true), host), 'host-mismatch-and-silent');
});

test('a lock file with no token is reclaimed only once it is old', async () => {
  const locks = await dir();
  try {
    const file = lockPath(locks, 'workspace');
    await writeFile(file, '', { mode: 0o600 });
    // Young: the token may still be being written by a publisher that has not linked yet.
    await assert.rejects(acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings }), LockBusy);
    const old = new Date(Date.now() - 60_000);
    await utimes(file, old, old);
    const handle = await acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings });
    assert.equal((await readFile(file, 'utf8')).length > 0, true);
    assert.equal(await handle.release(), true);
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('an old reclaim mutex is only removed when it still holds the id we judged', async () => {
  const locks = await dir();
  try {
    const file = lockPath(locks, 'workspace');
    await writeFile(file, JSON.stringify(token()), { mode: 0o600 });
    const past = new Date(Date.now() - 60_000);
    await utimes(file, past, past);
    // A mutex owned by a live reclaimer: the corpse rule must not fire, and the acquire must lose cleanly.
    const mutex = `${file}.reclaim`;
    await writeFile(mutex, JSON.stringify({ lockId: 'live-reclaimer', pid: 1 }), { mode: 0o600 });
    const fresh = new Date();
    await utimes(mutex, fresh, fresh);
    await assert.rejects(acquireLock(locks, 'workspace', null, { host, probe: probe(false), timings }), LockBusy);
    // The live reclaimer's mutex is still there, untouched.
    assert.equal(JSON.parse(await readFile(mutex, 'utf8')).lockId, 'live-reclaimer');
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('a displaced owner learns it lost instead of beating on the successor', async () => {
  const locks = await dir();
  try {
    const handle = await acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings });
    const file = handle.file;
    await writeFile(file, JSON.stringify(token({ lockId: 'successor' })), { mode: 0o600 });
    await handle.heartbeat();
    assert.equal(handle.lost(), true);
    await assert.rejects(handle.assertHeld(), /LOCK_LOST/);
    await handle.release();
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('assertHeld re-reads the file, so a suspended owner cannot write a stale verdict', async () => {
  const locks = await dir();
  try {
    const handle = await acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings });
    // No heartbeat between the swap and the check: the cached flag still says "held".
    await writeFile(handle.file, JSON.stringify(token({ lockId: 'successor' })), { mode: 0o600 });
    assert.equal(handle.lost(), false);
    await assert.rejects(handle.assertHeld(), /LOCK_LOST/);
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('lock names may not escape the lock directory or take the workspace name', () => {
  assert.throws(() => lockPath('/tmp/locks', '../../etc/passwd'));
  assert.throws(() => lockPath('/tmp/locks', 'NIN/1'));
  assert.equal(lockPath('/tmp/locks', 'NIN-1'), '/tmp/locks/NIN-1.lock');
  assert.equal(lockPath('/tmp/locks', 'workspace.lock'), '/tmp/locks/workspace.lock');
});

test('a hung owner that keeps beating is caught by the acquiredAt backstop', () => {
  const now = 10 * timings.dispatchTimeoutMs;
  const beating = now - 100;
  assert.equal(staleReason(token({ acquiredAt: new Date(0).toISOString() }), beating, now, timings, probe(true), host), 'acquired-at-backstop');
  const young = new Date(now - timings.dispatchTimeoutMs).toISOString();
  assert.equal(staleReason(token({ acquiredAt: young }), beating, now, timings, probe(true), host), null);
});

test('a stale lock is reclaimed by rename and the reclaimed owner cannot delete the successor', async () => {
  const locks = await dir();
  try {
    const file = lockPath(locks, 'NIN-1');
    const stale = token();
    await writeFile(file, JSON.stringify(stale), { mode: 0o600 });
    const past = new Date(Date.now() - 60_000);
    await utimes(file, past, past);

    const mine = await acquireLock(locks, 'NIN-1', 'NIN-1', { host, probe: probe(false), timings });
    assert.equal(JSON.parse(await readFile(file, 'utf8')).lockId, mine.token.lockId);
    // The old owner "finishes" and tries to release: the file now carries our id, so it must not.
    const ghost = {
      file,
      token: stale,
      heartbeat: async () => undefined,
      stopHeartbeat: () => undefined,
      release: async () => {
        const scratch = `${file}.released.${stale.lockId}`;
        const { rename } = await import('node:fs/promises');
        const { readFile: read } = await import('node:fs/promises');
        try { await rename(file, scratch); } catch { return false; }
        const moved = JSON.parse(await read(scratch, 'utf8')) as LockToken;
        if (moved.lockId !== stale.lockId) {
          await rename(scratch, file);
          return false;
        }
        const { unlink } = await import('node:fs/promises');
        await unlink(scratch);
        return true;
      }
    };
    assert.equal(await ghost.release(), false, 'a reclaimed owner must not delete its successor');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).lockId, mine.token.lockId);
    assert.equal(await mine.release(), true);
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('three processes reclaiming one stale lock produce exactly one owner', async () => {
  // The five-process race on 2026-12-16 produced two owners because restoring a displaced lock used
  // rename. The mutex plus the in-mutex identity check must let exactly one reclaimer through.
  const locks = await dir();
  try {
    const file = lockPath(locks, 'workspace');
    await writeFile(file, JSON.stringify(token()), { mode: 0o600 });
    const past = new Date(Date.now() - 60_000);
    await utimes(file, past, past);

    const attempts = await Promise.allSettled([
      acquireLock(locks, 'workspace', null, { host, probe: probe(false), timings }),
      acquireLock(locks, 'workspace', null, { host, probe: probe(false), timings }),
      acquireLock(locks, 'workspace', null, { host, probe: probe(false), timings })
    ]);
    const owners = attempts.filter((settled) => settled.status === 'fulfilled');
    assert.equal(owners.length, 1, 'exactly one process may walk away with the lock');
    for (const settled of attempts) {
      if (settled.status === 'rejected') assert.ok(settled.reason instanceof LockBusy, String(settled.reason));
    }
    const winner = owners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireLock>>>;
    assert.equal(JSON.parse(await readFile(file, 'utf8')).lockId, winner.value.token.lockId);
    assert.equal(await winner.value.release(), true);
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('the heartbeat bumps mtime, which is the only staleness signal', async () => {
  const locks = await dir();
  try {
    const handle = await acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings });
    const file = handle.file;
    const past = new Date(Date.now() - 60_000);
    await utimes(file, past, past);
    const before = JSON.parse(await readFile(file, 'utf8')) as LockToken;
    await handle.heartbeat();
    const { stat } = await import('node:fs/promises');
    assert.ok((await stat(file)).mtimeMs > past.getTime() + 1_000, 'utimes moved the mtime');
    const after = JSON.parse(await readFile(file, 'utf8')) as LockToken;
    assert.deepEqual(after, before, 'the token itself is not rewritten');
    handle.stopHeartbeat();
    assert.equal(await handle.release(), true);
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('the fixed order is workspace first, then issue ids sorted, and a failure rolls back', async () => {
  const locks = await dir();
  try {
    const held = await acquireLock(locks, 'NIN-2', 'NIN-2', { host, probe: probe(true), timings });
    await assert.rejects(acquireAll(locks, ['NIN-2', 'NIN-1'], { host, probe: probe(true), timings }), LockBusy);
    const { existsSync } = await import('node:fs');
    assert.equal(existsSync(lockPath(locks, 'workspace')), false, 'the workspace lock was released on rollback');
    assert.equal(existsSync(lockPath(locks, 'NIN-1')), false, 'and so was the issue lock it had taken');
    await held.release();

    const all = await acquireAll(locks, ['NIN-3', 'NIN-1'], { host, probe: probe(true), timings });
    assert.deepEqual(all.map((handle) => handle.token.issueId), [null, 'NIN-1', 'NIN-3']);
    await releaseAll(all);
    assert.equal(existsSync(lockPath(locks, 'workspace')), false);
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('timings are refused when three silent beats outlast a legal dispatch', () => {
  // The old check only compared heartbeat ≤ dispatch, which passes here — and that is the bug: a 5-minute
  // heartbeat means a live 10-minute run is silent long enough to be judged stale on the third beat.
  assert.throws(() => assertTimings({ dispatchTimeoutMs: 60 * 60_000, heartbeatIntervalMs: 25 * 60_000 }), /LOCK_TIMINGS: heartbeatIntervalMs/);
  assert.doesNotThrow(() => assertTimings({ dispatchTimeoutMs: 60 * 60_000, heartbeatIntervalMs: 30_000 }));
  assert.doesNotThrow(() => assertTimings({ dispatchTimeoutMs: 90_000, heartbeatIntervalMs: 30_000 }));
});

test('a 60-minute dispatch is not reclaimed by a 30-minute-old backstop (regression, NIN-543)', () => {
  // The reported bug: the backstop was 2 x the *reader's* 15-minute default, so a legitimate 40-minute card was
  // judged stale at minute 30 while its heartbeat was perfectly fresh — and a second writer took the workspace.
  const now = 10 * 60 * 60_000;
  const fresh = now - 100;
  const held30 = { acquiredAt: new Date(now - 31 * 60_000).toISOString(), heartbeatAt: new Date(fresh).toISOString() };
  // The holder recorded the budget it is really working under.
  assert.equal(staleReason(token({ ...held30, dispatchTimeoutMs: 60 * 60_000 }), fresh, now, timingsForDispatch(60 * 60_000), probe(true), host), null);
  // Even a reader still carrying the old 15-minute default must not shorten someone else's 60-minute run.
  assert.equal(staleReason(token({ ...held30, dispatchTimeoutMs: 60 * 60_000 }), fresh, now, { dispatchTimeoutMs: 15 * 60_000, heartbeatIntervalMs: 30_000 }, probe(true), host), null);
  // A three-hour card is judged by its own three hours, not by the reader's hour.
  const held2h = { acquiredAt: new Date(now - 2 * 60 * 60_000).toISOString() };
  assert.equal(staleReason(token({ ...held2h, dispatchTimeoutMs: 3 * 60 * 60_000 }), fresh, now, timingsForDispatch(60 * 60_000), probe(true), host), null);
  // The backstop still exists: a hung-but-beating holder past twice its own budget is reclaimed.
  const held3h = { acquiredAt: new Date(now - 3 * 60 * 60_000).toISOString() };
  assert.equal(staleReason(token({ ...held3h, dispatchTimeoutMs: 60 * 60_000 }), fresh, now, timingsForDispatch(60 * 60_000), probe(true), host), 'acquired-at-backstop');
});

test('the holder records its timings, and a short dispatch gets a heartbeat that fits', async () => {
  // `assertTimings` demands 3 x heartbeat ≤ dispatch. A `timeout:30s` card would fail it with a 30-second
  // heartbeat, so the beat has to shrink with the budget instead of the card being refused.
  const short = timingsForDispatch(30_000);
  assert.equal(short.heartbeatIntervalMs, 10_000);
  assert.doesNotThrow(() => assertTimings(short));
  assert.doesNotThrow(() => assertTimings(timingsForDispatch(30_000)));
  assert.equal(timingsForDispatch(8 * 60 * 60_000).heartbeatIntervalMs, DEFAULT_LOCK_TIMINGS.heartbeatIntervalMs, 'a long budget keeps the normal beat');

  const locks = await dir();
  try {
    const handle = await acquireLock(locks, 'workspace', null, { host, probe: probe(true), timings: short });
    const onDisk = JSON.parse(await readFile(lockPath(locks, 'workspace'), 'utf8')) as LockToken;
    assert.equal(onDisk.dispatchTimeoutMs, 30_000);
    assert.equal(onDisk.heartbeatIntervalMs, 10_000);
    assert.equal(handle.token.dispatchTimeoutMs, 30_000, 'the in-memory token carries the same budget');
    await handle.release();
    // A 0.2.x token has neither field and must still be judged (by the reader's policy).
    assert.equal(staleReason(token({ acquiredAt: new Date(0).toISOString() }), 0, 10 * 60 * 60_000, timings, probe(true), host), 'acquired-at-backstop');
  } finally { await rm(locks, { recursive: true, force: true }); }
});

test('a token that claims an absurd budget cannot make the lock immortal (Muse round 2)', () => {
  // The token is operator-writable, so "trust the holder's recorded budget" was a way to wedge a workspace:
  // `dispatchTimeoutMs: 1e12` put the `2 x` backstop beyond the end of time and nothing could ever reclaim.
  const now = Date.parse('2026-12-16T02:00:00.000Z');
  const ancient = new Date(now - 100 * 60 * 60_000).toISOString(); // held 100 h: past even the 8 h ceiling
  const absurd = token({ acquiredAt: ancient, dispatchTimeoutMs: 1e12, heartbeatIntervalMs: 1e9 });
  assert.equal(staleReason(absurd, now - 100, now, timings, probe(true), host), 'acquired-at-backstop');

  // A heartbeat longer than a third of the budget is clamped to the same invariant `assertTimings` enforces:
  // otherwise a claimed beat of 1e9 ms makes any live owner look silent and reclaimable.
  const slowBeat = token({ acquiredAt: new Date(now - 1_000).toISOString(), dispatchTimeoutMs: 60 * 60_000, heartbeatIntervalMs: 1e9 });
  const silent = now - 3 * (60 * 60_000 / 3) - 1_000;
  assert.equal(staleReason(slowBeat, silent, now, timings, probe(false), host), 'heartbeat-silent-and-process-gone');
  // ...and the clamp is a clamp, not a rewrite: a beat inside the invariant is still honoured as recorded.
  const recordedBeat = token({ dispatchTimeoutMs: 3 * 60 * 60_000, heartbeatIntervalMs: 30_000 });
  assert.equal(staleReason(recordedBeat, now - 3 * 30_000 - 1_000, now, timings, probe(false), host), 'heartbeat-silent-and-process-gone');
});

test('the contender clamp keeps an absurd reader from wedging a live-but-silent owner (Muse enable gate)', () => {
  // Symmetry with the recorded half: `judgedTimings` takes the maximum, so a *reader* carrying 1e12 ms would put
  // the `2 x` backstop beyond the end of time and nothing would ever be reclaimed. Both halves are clamped now.
  const now = Date.parse('2026-12-16T02:00:00.000Z');
  const absurdReader = { dispatchTimeoutMs: 1e12, heartbeatIntervalMs: 30_000 };
  const held = token({ acquiredAt: new Date(now - 20 * 60 * 60_000).toISOString(), heartbeatAt: new Date(now - 100).toISOString() });
  // 20 h held with a fresh heartbeat: past the clamped 8 h backstop (2 x 8 h = 16 h), so it is reclaimed.
  assert.equal(staleReason(held, now - 100, now, absurdReader, probe(true), host), 'acquired-at-backstop');
  // And the clamp does not shorten a legitimate long card either: 15 h held is inside 2 x 8 h.
  const inside = token({ acquiredAt: new Date(now - 15 * 60 * 60_000).toISOString(), heartbeatAt: new Date(now - 100).toISOString() });
  assert.equal(staleReason(inside, now - 100, now, absurdReader, probe(true), host), null);
});

test('an unreadable lock is classified as unreadable, not as a live owner', () => {
  const error = new LockBusy('locks/NIN-1.lock.reclaim', null, 'the reclaim mutex cannot be read (EACCES)', 'unreadable');
  assert.equal(error.kind, 'unreadable');
  assert.equal(error.name, 'LockUnreadable');
  assert.match(error.message, /^LOCK_UNREADABLE: locks\/NIN-1\.lock\.reclaim \(.*EACCES/);
  // The default stays a plain busy error, so nothing that treats "busy" as a retry changes meaning.
  const busy = new LockBusy('locks/workspace.lock', null, 'held by a live owner');
  assert.equal(busy.kind, 'busy');
  assert.match(busy.message, /^LOCK_BUSY: /);
});

test('a malformed --hash never degrades into "drop the last brief"', async () => {
  // The CLI parser is where the degradation happened: `--hash` with no value left `hash` undefined, and the
  // store then took its default branch, which on A → B → A drops B and leaves A still refused.
  const { parseClearArguments } = await import('./cli-args.js');
  assert.throws(() => parseClearArguments('clear-duplicate', ['NIN-1', '--hash']), /--hash needs a value/);
  assert.throws(() => parseClearArguments('clear-duplicate', ['NIN-1', '--hash', '--all']), /--hash needs a value/);
  assert.throws(() => parseClearArguments('clear-duplicate', ['NIN-1', '--hash', '  ']), /--hash needs a value/);
  // Two hashes is two answers; silently keeping the last one clears a streak the operator did not choose.
  assert.throws(() => parseClearArguments('clear-duplicate', ['NIN-1', '--hash', 'sha256:a', '--hash', 'sha256:b']), /more than once/);
  assert.throws(() => parseClearArguments('clear-duplicate', ['NIN-1', '--all', '--hash', 'sha256:abc']), /cannot be combined/);
  assert.throws(() => parseClearArguments('clear-duplicate', ['NIN-1', '--alll']), /unexpected argument --alll/);
  assert.deepEqual(parseClearArguments('clear-duplicate', ['NIN-1', '--hash', 'sha256:abc', '--workspace-dir', '/tmp/w']), {
    identifier: 'NIN-1', all: false, hash: 'sha256:abc', flags: ['--workspace-dir', '/tmp/w']
  });
  assert.deepEqual(parseClearArguments('clear-streak', ['NIN-1', '--all']), { identifier: 'NIN-1', all: true, hash: undefined, flags: [] });
});

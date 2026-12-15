import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LockBusy, acquireAll, acquireLock, lockPath, releaseAll, staleReason, type ProcessProbe, type LockToken } from './locks.js';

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
  assert.equal(staleReason(token({ host: 'another-machine' }), fresh, now, timings, probe(true), host), 'host-mismatch');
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

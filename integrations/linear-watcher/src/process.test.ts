import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireLock, atomicWriteJson, checked, runWithTimeout } from './process.js';
import { emptyState } from './validate.js';

test('subprocess arguments are never interpreted by a shell', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-process-'));
  const script = join(dir, 'capture');
  try {
    await writeFile(script, `#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));`, { mode: 0o700 });
    await chmod(script, 0o700);
    const raw = await checked(script, ['NIN-1; echo pwned', '$(touch bad)'], dir, 'capture');
    assert.deepEqual(JSON.parse(raw), ['NIN-1; echo pwned', '$(touch bad)']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('state writes atomically and lock is exclusive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-state-'));
  const path = join(dir, 'state.json');
  const lock = join(dir, 'watch.lock');
  try {
    await atomicWriteJson(path, emptyState());
    assert.equal(JSON.parse(await readFile(path, 'utf8')).version, 1);
    const release = await acquireLock(lock);
    await assert.rejects(() => acquireLock(lock));
    await release();
    assert.ok(await acquireLock(lock));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('runWithTimeout terminates a hung child and reports timeout instead of hanging', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-timeout-'));
  try {
    const started = Date.now();
    const result = await runWithTimeout('node', ['-e', 'setTimeout(() => {}, 60000)'], dir, 400, 100);
    assert.equal(result.timedOut, true);
    assert.equal(result.code, 124);
    assert.ok(Date.now() - started < 20_000, 'must not wait for the child to finish on its own');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('runWithTimeout passes normal results through untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-notimeout-'));
  try {
    const result = await runWithTimeout('node', ['-e', 'console.log("fine")'], dir, 10_000, 100);
    assert.equal(result.timedOut, false);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /fine/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('runWithTimeout kills descendants that hold the pipes open (group signal + settle)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-descendant-'));
  try {
    const grandchild = 'require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"}); setInterval(()=>{},1000);';
    const started = Date.now();
    const result = await runWithTimeout('node', ['-e', grandchild], dir, 400, 100, 200);
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 5_000, 'a pipe-holding descendant cannot stall the timeout path');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a lock left by a dead pid is reclaimed, a live one is respected (NIN-389 review F22)', async () => {
  const { acquireLock } = await import('./process.js');
  const root = await mkdtemp(join(tmpdir(), 'lock-reclaim-'));
  const path = join(root, 'watch.lock');
  try {
    await writeFile(path, '2147483640\n');
    const release = await acquireLock(path);
    assert.equal((await readFile(path, 'utf8')).trim(), String(process.pid), 'the dead pid lock is replaced by ours');
    await release();
    await assert.rejects(readFile(path, 'utf8'), 'releasing removes the lock');

    // In-process contention is refused even though the pid looks like our own.
    const held = await acquireLock(path);
    await assert.rejects(acquireLock(path), (error: NodeJS.ErrnoException) => error.code === 'EEXIST');
    await held();

    // A lock carrying our own pid but not held by us is a leftover from a failed release: reclaimed.
    await writeFile(path, `${process.pid}\n`);
    const recovered = await acquireLock(path);
    await recovered();

    // An empty lock is only reclaimed once it is old enough that no live process can still be writing it.
    await writeFile(path, '');
    await assert.rejects(acquireLock(path), (error: NodeJS.ErrnoException) => error.code === 'EEXIST');
    const old = new Date(Date.now() - 600_000);
    const { utimes } = await import('node:fs/promises');
    await utimes(path, old, old);
    const release2 = await acquireLock(path);
    assert.equal((await readFile(path, 'utf8')).trim(), String(process.pid));
    await release2();
  } finally { await rm(root, { recursive: true, force: true }); }
});

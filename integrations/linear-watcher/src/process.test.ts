import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

test('the poll lock is exclusive and a foreign holder is never silently taken over (NIN-389)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lock-excl-'));
  const path = join(root, 'watch.lock');
  try {
    const release = await acquireLock(path);
    assert.equal((await readFile(path, 'utf8')).trim(), String(process.pid), 'the lock records its owner');
    await assert.rejects(acquireLock(path), (error: NodeJS.ErrnoException) => error.code === 'EEXIST');
    await release();
    await assert.rejects(readFile(path, 'utf8'), 'releasing removes the lock');

    // Another process owns this lock. Taking it over would mean deciding "it is stale" from outside, which is
    // check-then-act on a file the owner may be re-creating: two polls at once means duplicate dispatches.
    // Safe reclaim is NIN-394; here the lock simply stays refused.
    await writeFile(path, '2147483640\n');
    await assert.rejects(acquireLock(path), (error: NodeJS.ErrnoException) => error.code === 'EEXIST');
    assert.equal((await readFile(path, 'utf8')).trim(), '2147483640', 'the foreign lock is left untouched');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a SIGTERM-ignoring descendant is hard-killed even when the direct child exits first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-descendant-'));
  const marker = join(dir, 'late.txt');
  try {
    // The outer shell dies on SIGTERM; the inner one ignores it, sleeps past the tick, then writes.
    const result = await runWithTimeout('/bin/sh', ['-c', `trap '' TERM; (trap '' TERM; sleep 2; echo late > ${JSON.stringify(marker)}) & sleep 30`], dir, 300, 300, 200);
    assert.equal(result.timedOut, true);
    assert.equal(result.code, 124);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await assert.rejects(() => access(marker), 'the group must be killed when the direct child closes after SIGTERM');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

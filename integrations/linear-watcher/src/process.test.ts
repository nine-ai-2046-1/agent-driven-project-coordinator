import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireLock, atomicWriteJson, checked } from './process.js';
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

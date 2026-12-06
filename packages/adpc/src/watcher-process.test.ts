import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { identityMatches, processIdentity } from './watcher-process.js';

// Linux identity must come from kernel counters so that a clock step or a
// different ambient timezone cannot make `adpc watcher stop` see a live watcher
// as "foreign". On other platforms the ps-based fallback is used instead.
test('identity is stable across timezone changes', { skip: process.platform !== 'linux', timeout: 15_000 }, async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    const original = process.env.TZ;
    process.env.TZ = 'UTC';
    const first = await processIdentity(child.pid!);
    process.env.TZ = 'Asia/Shanghai';
    const second = await processIdentity(child.pid!);
    if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    assert.equal(first.startToken, second.startToken);
    assert.ok(first.command.includes('sleep'));
    assert.ok(await identityMatches(child.pid!, first.startToken));
  } finally { child.kill('SIGKILL'); }
});

test('identity is null once the process is gone', { skip: process.platform !== 'linux' }, async () => {
  assert.equal(await identityMatches(999_999, '0'.repeat(64)), null);
  await assert.rejects(processIdentity(999_999), /not running/);
});

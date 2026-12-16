import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { identityMatches, processIdentity, startTokenMatches } from './watcher-process.js';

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

// macOS reads the start time through `ps -o lstart=`, which renders in the ambient locale. Verified on this
// machine: LC_ALL=zh_CN.UTF-8 turns "Thu Dec 17 00:02:44 2026" into "四 12月/17 00:02:44 2026". Hashing that
// text made a watcher started from one shell unstoppable from another ("ownership cannot be verified"), so the
// token must not move when the locale does.
test('identity does not move when the ambient locale changes', { skip: process.platform === 'linux', timeout: 20_000 }, async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  const keys = ['LC_ALL', 'LANG', 'LC_TIME'] as const;
  const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const restore = () => { for (const key of keys) { const value = original[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  try {
    process.env.LC_ALL = 'C'; process.env.LANG = 'C'; process.env.LC_TIME = 'C';
    const c = await processIdentity(child.pid!);
    process.env.LC_ALL = 'zh_CN.UTF-8'; process.env.LANG = 'zh_CN.UTF-8'; process.env.LC_TIME = 'zh_CN.UTF-8';
    const zh = await processIdentity(child.pid!);
    assert.equal(zh.startToken, c.startToken, 'the recorded token must be locale-independent');
    assert.equal(zh.command.includes('sleep'), true);
    // A record written by an older build holds the ambient rendering; it must still match, or that watcher
    // becomes impossible to stop without a manual kill.
    const legacy = zh.altStartTokens ?? [];
    for (const token of legacy) assert.equal(startTokenMatches(zh, token), true);
    assert.equal(await identityMatches(child.pid!, 'f'.repeat(64)), null);
  } finally { restore(); child.kill('SIGKILL'); }
});

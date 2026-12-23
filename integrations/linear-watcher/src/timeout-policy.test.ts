import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_DISPATCH_TIMEOUT_MS } from './dispatch.js';
import { MAX_DISPATCH_TIMEOUT_MS, readRuntimeConfig, resolveDispatchTimeoutMs, timeoutFromLabels } from './timeout-policy.js';

test('the default dispatch budget is an hour, not the old quarter', () => {
  assert.equal(DEFAULT_DISPATCH_TIMEOUT_MS, 60 * 60_000);
  assert.equal(resolveDispatchTimeoutMs({ defaultMs: DEFAULT_DISPATCH_TIMEOUT_MS }).source, 'default');
});

test('a card label overrides everything else', () => {
  const fromLabel = timeoutFromLabels(['type:chore', 'timeout: 90m']);
  assert.deepEqual(fromLabel, { ms: 90 * 60_000 });
  const resolved = resolveDispatchTimeoutMs({
    labels: ['timeout:3h'],
    runtime: { dispatchTimeoutMs: 45 * 60_000 },
    optionMs: 20 * 60_000,
    defaultMs: DEFAULT_DISPATCH_TIMEOUT_MS
  });
  assert.equal(resolved.ms, 3 * 60 * 60_000);
  assert.equal(resolved.source, 'label');
});

test('a label without a timeout says nothing rather than falling through to a wrong value', () => {
  assert.equal(timeoutFromLabels(['type:chore', 'review']), null);
  assert.equal(timeoutFromLabels(undefined), null);
});

test('an out-of-range label is reported and ignored, so the next layer decides', () => {
  const resolved = resolveDispatchTimeoutMs({
    labels: ['timeout:10s'],
    runtime: { dispatchTimeoutMs: 30 * 60_000 },
    defaultMs: DEFAULT_DISPATCH_TIMEOUT_MS
  });
  assert.equal(resolved.ms, 30 * 60_000);
  assert.equal(resolved.source, 'runtime');
  assert.match(resolved.ignored ?? '', /label "timeout:10s"/);
});

test('the runtime file wins over the flag, and accepts ms or a duration string', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-timeout-'));
  try {
    await mkdir(join(dir, '.project-coordinator'), { recursive: true });
    const path = join(dir, '.project-coordinator', 'watcher-runtime.json');
    await writeFile(path, JSON.stringify({ dispatchTimeoutMs: '2h' }), 'utf8');
    const runtime = await readRuntimeConfig(dir);
    assert.equal(runtime.dispatchTimeoutMs, 2 * 60 * 60_000);
    const resolved = resolveDispatchTimeoutMs({ runtime, optionMs: 20 * 60_000, defaultMs: DEFAULT_DISPATCH_TIMEOUT_MS });
    assert.equal(resolved.source, 'runtime');
    await writeFile(path, JSON.stringify({ dispatchTimeoutMs: 5 * 60_000 }), 'utf8');
    assert.equal((await readRuntimeConfig(dir)).dispatchTimeoutMs, 5 * 60_000);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a missing runtime file is not a problem; a broken one is reported but never fatal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-timeout-'));
  try {
    assert.deepEqual(await readRuntimeConfig(dir), {});
    await mkdir(join(dir, '.project-coordinator'), { recursive: true });
    await writeFile(join(dir, '.project-coordinator', 'watcher-runtime.json'), '{not json', 'utf8');
    const broken = await readRuntimeConfig(dir);
    assert.equal(broken.dispatchTimeoutMs, undefined);
    assert.match(broken.problem ?? '', /unreadable/);
    const resolved = resolveDispatchTimeoutMs({ runtime: broken, defaultMs: DEFAULT_DISPATCH_TIMEOUT_MS });
    assert.equal(resolved.source, 'default', 'a broken file must not change the effective timeout by accident');
    // The broken file is *not* re-reported per card: `runtime.problem` is one global fact and the poll announces
    // it once per change. Folding it in here logged it once per dispatched card instead (PR #36 should-fix 2).
    assert.equal(resolved.ignored, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('nothing may set a timeout above the ceiling or below the floor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-timeout-'));
  try {
    await mkdir(join(dir, '.project-coordinator'), { recursive: true });
    await writeFile(join(dir, '.project-coordinator', 'watcher-runtime.json'), JSON.stringify({ dispatchTimeoutMs: MAX_DISPATCH_TIMEOUT_MS * 2 }), 'utf8');
    const runtime = await readRuntimeConfig(dir);
    assert.equal(runtime.dispatchTimeoutMs, undefined);
    assert.match(runtime.problem ?? '', /outside/);
    const resolved = resolveDispatchTimeoutMs({ runtime, optionMs: 1_000, defaultMs: DEFAULT_DISPATCH_TIMEOUT_MS });
    assert.equal(resolved.ms, DEFAULT_DISPATCH_TIMEOUT_MS);
    assert.equal(resolved.source, 'default');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('several timeout labels resolve to the largest budget, and a broken one no longer shadows a good one (Muse round 2)', () => {
  // The old rule was "the first match decides", so a typo in the first label silently won over the label the
  // operator wrote correctly behind it, and two valid labels made the budget depend on order.
  const largest = timeoutFromLabels(['timeout:90m', 'timeout:3h']);
  assert.deepEqual(largest, {
    ms: 3 * 60 * 60_000,
    ignored: 'conflicting timeout labels (timeout:90m, timeout:3h); using timeout:3h, the largest budget, so a stray shorter label cannot cut a long run short'
  });

  // A malformed first label is reported, not obeyed: the good one behind it still sets the budget.
  const shadow = timeoutFromLabels(['timeout:ninety minutes', 'timeout:2h']);
  assert.equal('ms' in (shadow ?? {}), true);
  assert.equal((shadow as { ms: number }).ms, 2 * 60 * 60_000);
  assert.match((shadow as { ignored?: string }).ignored ?? '', /timeout:ninety minutes/);

  // An out-of-range label is reported and skipped too, so the in-range one behind it is not lost.
  const outOfRange = timeoutFromLabels(['timeout:1s', 'timeout:45m']);
  assert.equal((outOfRange as { ms: number }).ms, 45 * 60_000);

  // Nothing parseable: every complaint is carried, and the layer below decides.
  const broken = timeoutFromLabels(['timeout:', 'timeout:forever']);
  assert.equal(broken !== null && !('ms' in broken), true);

  const resolved = resolveDispatchTimeoutMs({ labels: ['timeout:90m', 'timeout:3h'], defaultMs: DEFAULT_DISPATCH_TIMEOUT_MS });
  assert.equal(resolved.ms, 3 * 60 * 60_000);
  assert.equal(resolved.source, 'label');
  assert.match(resolved.ignored ?? '', /conflicting/);
});

test('the runtime file names the dispatchers, and one bad key does not hide the other', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adpc-runtime-'));
  try {
    await mkdir(join(dir, '.project-coordinator'), { recursive: true });
    const file = join(dir, '.project-coordinator', 'watcher-runtime.json');
    await writeFile(file, JSON.stringify({ dispatcherAuthors: ['human-1', ' human-2 '] }), 'utf8');
    assert.deepEqual((await readRuntimeConfig(dir)).dispatcherAuthors, ['human-1', 'human-2']);
    // The two keys are independent: a good dispatcher list must survive a broken timeout and vice versa.
    await writeFile(file, JSON.stringify({ dispatcherAuthors: ['human-1'], dispatchTimeoutMs: 'banana' }), 'utf8');
    const mixed = await readRuntimeConfig(dir);
    assert.deepEqual(mixed.dispatcherAuthors, ['human-1']);
    assert.equal(mixed.dispatchTimeoutMs, undefined);
    assert.match(mixed.problem ?? '', /dispatchTimeoutMs/);
    await writeFile(file, JSON.stringify({ dispatcherAuthors: 'human-1', dispatchTimeoutMs: '90m' }), 'utf8');
    const bad = await readRuntimeConfig(dir);
    assert.equal(bad.dispatcherAuthors, undefined);
    assert.equal(bad.dispatchTimeoutMs, 90 * 60_000);
    assert.match(bad.problem ?? '', /dispatcherAuthors/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

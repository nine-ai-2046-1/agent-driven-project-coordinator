import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DOUBAO_VERSION_FLOOR, checkVersionOnce, compareVersions, readCliVersion } from './version-policy.js';
import { emptyState } from './validate.js';
import type { Options, WatcherState } from './types.js';

function options(projectDir: string, binary: string): Options {
  return {
    projectDir,
    workspaceDir: projectDir,
    statePath: join(projectDir, 'state.json'),
    lockPath: join(projectDir, 'lock'),
    monitorConfigPath: join(projectDir, 'missing.json'),
    projectId: 'P-NIN-22',
    dryRun: false,
    binary
  };
}

test('compareVersions orders releases, patches and prereleases the way the floor needs', () => {
  assert.equal(compareVersions('2.39.1', '2.39.1'), 0);
  assert.equal(compareVersions('2.39.0', '2.39.1'), -1);
  assert.equal(compareVersions('2.40.0', '2.39.1'), 1);
  assert.equal(compareVersions('v2.39.1', '2.39.1'), 0, 'a `v` prefix is not a different version');
  assert.equal(compareVersions('2.39.1-beta.1', '2.39.1'), -1, 'a prerelease sits below its release');
  assert.equal(compareVersions('2.39', '2.39.0'), 0, 'a missing patch is zero');
});

test('readCliVersion extracts the number and gives up quietly on noise', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-ver-`);
  try {
    const good = join(dir, 'doubao');
    await writeFile(good, '#!/bin/sh\necho "doubao 2.39.1"\n');
    await chmod(good, 0o755);
    assert.equal(await readCliVersion(good, dir), '2.39.1');

    const noisy = join(dir, 'noisy');
    await writeFile(noisy, '#!/bin/sh\necho "no version here"\n');
    await chmod(noisy, 0o755);
    assert.equal(await readCliVersion(noisy, dir), null);

    assert.equal(await readCliVersion(join(dir, 'absent'), dir), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a version below the floor is refused, and the notice is printed once per version', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-ver-`);
  const original = console.error;
  const lines: string[] = [];
  console.error = (message?: unknown) => { lines.push(String(message)); };
  try {
    const old = join(dir, 'doubao-old');
    await writeFile(old, '#!/bin/sh\necho "doubao 2.38.0"\n');
    await chmod(old, 0o755);
    const state: WatcherState = emptyState();
    const first = await checkVersionOnce(state, options(dir, old));
    const second = await checkVersionOnce(state, options(dir, old));
    assert.deepEqual(first, { version: '2.38.0', below: true });
    assert.deepEqual(second, { version: '2.38.0', below: true });
    assert.equal(lines.filter((line) => line.includes('DOUBAO_VERSION_BELOW_FLOOR')).length, 1, 'warned once, not per tick');
    assert.equal(state.cliVersion, '2.38.0');
  } finally { console.error = original; await rm(dir, { recursive: true, force: true }); }
});

test('a version above the floor is allowed but announced exactly once', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-ver-`);
  const original = console.error;
  const lines: string[] = [];
  console.error = (message?: unknown) => { lines.push(String(message)); };
  try {
    const newer = join(dir, 'doubao-new');
    await writeFile(newer, '#!/bin/sh\necho "doubao 2.41.0"\n');
    await chmod(newer, 0o755);
    const state: WatcherState = emptyState();
    assert.equal((await checkVersionOnce(state, options(dir, newer))).below, false);
    await checkVersionOnce(state, options(dir, newer));
    assert.equal(lines.filter((line) => line.includes('DOUBAO_VERSION_ABOVE_TESTED')).length, 1);
  } finally { console.error = original; await rm(dir, { recursive: true, force: true }); }
});

test('an unreadable version is treated as below the floor, because silence is not evidence', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-ver-`);
  const original = console.error;
  console.error = () => undefined;
  try {
    const state: WatcherState = emptyState();
    const result = await checkVersionOnce(state, options(dir, join(dir, 'nope')));
    assert.deepEqual(result, { version: null, below: true });
    assert.match(DOUBAO_VERSION_FLOOR, /^\d+\.\d+\.\d+$/);
  } finally { console.error = original; await rm(dir, { recursive: true, force: true }); }
});

test('a version has to be a whole line, not a number inside noise (review should 4)', async () => {
  const { parseCliVersion } = await import('./version-policy.js');
  assert.equal(parseCliVersion('doubao 2.39.1\n'), '2.39.1');
  assert.equal(parseCliVersion('  v2.39.1  '), '2.39.1');
  assert.equal(parseCliVersion('doubao 2.39.1\nextra notes'), '2.39.1');
  assert.equal(parseCliVersion('warning: retry after 9.9.9 seconds'), null, 'a number in prose is not a version');
  assert.equal(parseCliVersion('see https://example.com/2.99.0'), null);
  assert.equal(parseCliVersion('doubao 2.39.1-beta.1'), '2.39.1-beta.1');
});

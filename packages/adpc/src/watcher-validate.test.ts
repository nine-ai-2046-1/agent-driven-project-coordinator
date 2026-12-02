import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalProject, formatInterval as format, parseInterval, projectHash } from './watcher-validate.js';
import { displayTimestamp as display } from './watcher-lifecycle.js';

test('interval parser is bounded and project aliases share identity', async () => {
  assert.equal(parseInterval('5m'), 300_000);
  assert.equal(parseInterval('1s'), 1_000);
  assert.equal(format(300_000), '5m');
  assert.throws(() => parseInterval('500ms'), /positive duration/);
  assert.throws(() => parseInterval('0s'), /between/);
  const root = await mkdtemp(join(tmpdir(), 'adpc-watcher-alias-'));
  try { await mkdir(join(root, 'project')); await symlink(join(root, 'project'), join(root, 'alias')); assert.equal(projectHash(join(root, 'project')), projectHash(join(root, 'alias'))); assert.equal(canonicalProject(join(root, 'alias')), await realpath(join(root, 'project'))); } finally { await rm(root, { recursive: true, force: true }); }
});
test('timestamps render deterministic UTC+8 without changing stored UTC', () => {
  assert.equal(display('2026-12-02T07:00:00.000Z', 'UTC'), '2026-12-02T07:00:00.000Z');
  assert.equal(display('2026-12-02T07:00:00.000Z', 'UTC+8'), '2026-12-02T15:00:00.000+08:00');
  assert.equal(display('2026-12-02T20:30:00.000Z', 'UTC+8'), '2026-12-03T04:30:00.000+08:00');
});

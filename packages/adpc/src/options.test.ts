import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from './options.js';

test('upgrade requires payload and only supports known options', () => {
  assert.throws(() => parseArgs(['upgrade']), /requires --payload/);
  assert.deepEqual(parseArgs(['upgrade', '--payload', '/with spaces', '--source', 'source', '--force']), { command: 'upgrade', json: false, check: false, force: true, all: false, kill: false, sourceType: 'source', interval: '5m', allProjects: false, graceMs: 5000, timezone: 'UTC+8', payload: '/with spaces' });
  assert.throws(() => parseArgs(['doctor', '--force']), /setup, upgrade, watcher stop\/restart\/sweep, or pc-stop/);
  assert.equal(parseArgs(['version', '--json']).json, true);
  assert.throws(() => parseArgs(['upgrade', '--payload', '/tmp/x', '--json']), /unsupported for this command/);
  assert.deepEqual(parseArgs(['setup', '--check', '--json', '--target', 'cursor']), { command: 'setup', json: true, check: true, force: false, all: false, kill: false, sourceType: 'release', interval: '5m', allProjects: false, graceMs: 5000, timezone: 'UTC+8', target: 'cursor' });
  assert.throws(() => parseArgs(['setup', '--target', 'unknown']), /opencode, copilot, cursor, or doubao/);
  assert.equal(parseArgs(['setup', '--agent-monitor', '24']).agentMonitor, '24');
  assert.throws(() => parseArgs(['watcher', 'start', '--agent-monitor', '24']), /setup-only/);
  const watcher = parseArgs(['watcher', 'start', '--every', '10m', '--project-id', 'P-ABC-1', '--json']);
  assert.equal(watcher.command, 'watcher-start'); assert.equal(watcher.interval, '10m'); assert.equal(watcher.projectId, 'P-ABC-1'); assert.equal(watcher.json, true);
  const list = parseArgs(['watchers', 'list', '--timezone', 'UTC+8']); assert.equal(list.command, 'watchers-list'); assert.equal(list.timezone, 'UTC+8');
});

test('watcher scope flags belong to the watcher commands that use them', () => {
  const stop = parseArgs(['watcher', 'stop', '--project-dir', '/tmp/p', '--all', '--json']);
  assert.equal(stop.projectDir, '/tmp/p');
  assert.equal(stop.all, true);
  const sweep = parseArgs(['watcher', 'sweep', '--kill', '--json']);
  assert.equal(sweep.command, 'watcher-sweep');
  assert.equal(sweep.kill, true);
  assert.throws(() => parseArgs(['watcher', 'start', '--all']), /--all is supported by watcher stop\/status only/);
  assert.throws(() => parseArgs(['watcher', 'stop', '--kill']), /--kill is supported by watcher sweep only/);
  assert.throws(() => parseArgs(['doctor', '--project-dir', '/tmp/p']), /--project-dir is supported by watcher/);
  assert.throws(() => parseArgs(['watcher', 'stop', '--project-dir']), /--project-dir requires a directory/);
});

test('--project-id accepts a project UUID as well as the canonical P-<TEAM>-<n> id', () => {
  const uuid = 'eb134fa9-5b0f-4772-9df7-35fca1eef39c';
  assert.equal(parseArgs(['watcher', 'start', '--project-id', uuid]).projectId, uuid);
  assert.equal(parseArgs(['watcher', 'start', '--project-id', uuid.toUpperCase()]).projectId, uuid.toUpperCase());
  assert.equal(parseArgs(['watcher', 'start', '--project-id', 'P-NIN-22']).projectId, 'P-NIN-22');
  // Anything else is still refused, so a typo cannot silently widen the scope.
  assert.throws(() => parseArgs(['watcher', 'start', '--project-id', 'not-an-id']), /must be canonical or a project UUID/);
  assert.throws(() => parseArgs(['watcher', 'start', '--project-id', 'eb134fa9']), /must be canonical or a project UUID/);
});

test('--dry-run is only honoured where it is implemented', () => {
  // The bug being fixed: a flag that is accepted and then ignored. Anything not rehearsable must say so.
  for (const argv of [['watcher', 'stop'], ['uninstall'], ['pc-start-coordinator', 'doubao'], ['setup']]) {
    assert.throws(() => parseArgs([...argv, '--dry-run']), /--dry-run is not supported/, argv.join(' '));
  }
  assert.equal(parseArgs(['progress', '--issue', 'NIN-1', '--dry-run']).dryRun, true);
  assert.equal(parseArgs(['watcher', 'start', '--dry-run']).dryRun, true);
});

test('watcher dry-run rejects options it would otherwise ignore', () => {
  assert.throws(() => parseArgs(['watcher', 'dry-run', '--every', '5m']), /--every is not supported by watcher dry-run/);
  assert.throws(() => parseArgs(['watcher', 'dry-run', '--grace', '5000']), /--grace is not supported by watcher dry-run/);
  assert.throws(() => parseArgs(['watcher', 'dry-run', '--timezone', 'UTC']), /--timezone is not supported by watcher dry-run/);
  assert.throws(() => parseArgs(['watcher', 'dry-run', '--dry-run']), /already a dry run/);
  assert.equal(parseArgs(['watcher', 'dry-run', '--project-id', 'P-NIN-22']).command, 'watcher-dry-run');
});

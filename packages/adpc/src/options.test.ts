import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from './options.js';

test('upgrade requires payload and only supports known options', () => {
  assert.throws(() => parseArgs(['upgrade']), /requires --payload/);
  assert.deepEqual(parseArgs(['upgrade', '--payload', '/with spaces', '--source', 'source', '--force']), { command: 'upgrade', json: false, check: false, force: true, sourceType: 'source', interval: '5m', projectId: 'P-NIN-22', graceMs: 5000, timezone: 'UTC+8', payload: '/with spaces' });
  assert.throws(() => parseArgs(['doctor', '--force']), /setup, upgrade, watcher stop\/restart, or pc-stop/);
  assert.equal(parseArgs(['version', '--json']).json, true);
  assert.throws(() => parseArgs(['upgrade', '--payload', '/tmp/x', '--json']), /unsupported for this command/);
  assert.deepEqual(parseArgs(['setup', '--check', '--json', '--target', 'cursor']), { command: 'setup', json: true, check: true, force: false, sourceType: 'release', interval: '5m', projectId: 'P-NIN-22', graceMs: 5000, timezone: 'UTC+8', target: 'cursor' });
  assert.throws(() => parseArgs(['setup', '--target', 'unknown']), /opencode, copilot, or cursor/);
  assert.equal(parseArgs(['setup', '--agent-monitor', '24']).agentMonitor, '24');
  assert.throws(() => parseArgs(['watcher', 'start', '--agent-monitor', '24']), /setup-only/);
  const watcher = parseArgs(['watcher', 'start', '--every', '10m', '--project-id', 'P-ABC-1', '--json']);
  assert.equal(watcher.command, 'watcher-start'); assert.equal(watcher.interval, '10m'); assert.equal(watcher.projectId, 'P-ABC-1'); assert.equal(watcher.json, true);
  const list = parseArgs(['watchers', 'list', '--timezone', 'UTC+8']); assert.equal(list.command, 'watchers-list'); assert.equal(list.timezone, 'UTC+8');
});

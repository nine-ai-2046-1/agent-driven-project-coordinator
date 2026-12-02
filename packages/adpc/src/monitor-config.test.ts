import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadAdpcConfig, loadMonitorBoundary, monitorConfigPath, parseAdpcConfig, parseMonitorProjectInput, saveAgentMonitor } from './monitor-config.js';

const monitor = { projectNumber: 24, projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1', configuredAt: '2026-12-02T00:00:00.000Z', displayTimezone: 'UTC+8' as const };

test('monitor config is strict, atomic and live-readable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-monitor-config-'));
  try {
    const path = monitorConfigPath({ XDG_CONFIG_HOME: root }, root);
    await mkdir(join(root, 'adpc'), { recursive: true });
    await saveAgentMonitor(monitor, path);
    assert.deepEqual(await loadMonitorBoundary(path), { projectId: 'P-NIN-24', providerProjectId: monitor.providerProjectId });
    assert.equal((await loadAdpcConfig(path)).agentMonitor?.configuredAt, monitor.configuredAt);
    await assert.rejects(async () => saveAgentMonitor({ ...monitor, displayTimezone: 'UTC' as never }, path), /UTC\+8/);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).agentMonitor.projectId, 'P-NIN-24');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('config parser rejects corruption, project confusion and local XDG', async () => {
  assert.throws(() => parseMonitorProjectInput('../P-NIN-24'), /project number/);
  assert.deepEqual(parseMonitorProjectInput('24'), { number: 24 });
  assert.deepEqual(parseMonitorProjectInput('P-NIN-24'), { projectId: 'P-NIN-24' });
  assert.throws(() => parseAdpcConfig({ schemaVersion: 1, agentMonitor: { ...monitor, projectId: 'P-NIN-25' } }), /match/);
  assert.throws(() => parseAdpcConfig({ schemaVersion: 2 }), /unsupported/);
  assert.throws(() => monitorConfigPath({ XDG_CONFIG_HOME: 'relative' }, '/home/test'), /absolute/);
});

test('missing config is unconfigured; malformed config remains fail closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'adpc-monitor-missing-'));
  try {
    const path = join(root, 'config.json'); assert.deepEqual(await loadAdpcConfig(path), { schemaVersion: 1 });
    await writeFile(path, '{bad'); await assert.rejects(loadAdpcConfig(path), /invalid JSON/);
    await rm(path); await symlink(join(root, 'missing-target'), path); await assert.rejects(loadAdpcConfig(path), /symlinked|regular file/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

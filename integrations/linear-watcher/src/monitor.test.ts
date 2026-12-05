import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { filterMonitorIssues, isMonitorIssue, loadMonitorBoundary, MonitorRouteError, assertMonitorIssueAllowed } from './monitor.js';

const issue = (id: string, projectId: string) => ({ id, uuid: id, identifier: id, title: id, createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId, project: projectId });

test('monitor config reload and exclusion support canonical/provider identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-boundary-'));
  const path = join(root, 'config.json');
  try {
    assert.equal(await loadMonitorBoundary(path), null);
    await writeFile(path, JSON.stringify({ schemaVersion: 1, agentMonitor: { projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1', displayTimezone: 'UTC+8' } }));
    const boundary = await loadMonitorBoundary(path); assert.equal(boundary?.projectId, 'P-NIN-24');
    assert.equal(isMonitorIssue(issue('NIN-1', 'P-NIN-24'), boundary), true);
    assert.equal(isMonitorIssue(issue('NIN-2', 'c4edb311-f863-4ac9-a1d6-09af2cd916f1'), boundary), true);
    assert.deepEqual(filterMonitorIssues([issue('NIN-1', 'P-NIN-24'), issue('NIN-3', 'P-NIN-22')], boundary).map((x) => x.identifier), ['NIN-3']);
    await writeFile(path, JSON.stringify({ schemaVersion: 1 })); assert.equal(await loadMonitorBoundary(path), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('monitor config is strict and direct monitor routes fail', async () => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-strict-')); const path = join(root, 'config.json');
  try {
    await writeFile(path, JSON.stringify({ schemaVersion: 1, agentMonitor: { projectId: 'P-NIN-24', providerProjectId: 'bad', displayTimezone: 'UTC' } })); await assert.rejects(loadMonitorBoundary(path), /invalid|UTC\+8/);
    assert.throws(() => assertMonitorIssueAllowed(issue('NIN-24', 'P-NIN-24'), { projectId: 'P-NIN-24', providerProjectId: 'uuid' }), MonitorRouteError);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a FIFO monitor config fails fast and a symlinked one is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-safe-'));
  const fifo = join(root, 'fifo.json');
  const real = join(root, 'real.json');
  const link = join(root, 'link.json');
  const { execFile } = await import('node:child_process');
  const { symlink } = await import('node:fs/promises');
  try {
    await new Promise<void>((resolve, reject) => execFile('mkfifo', [fifo], (error) => (error ? reject(error) : resolve())));
    const started = Date.now();
    await assert.rejects(loadMonitorBoundary(fifo), /is not a regular file/);
    assert.ok(Date.now() - started < 5_000, 'a FIFO config must not block');
    await writeFile(real, JSON.stringify({ schemaVersion: 1, agentMonitor: { projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1', displayTimezone: 'UTC+8' } }));
    await symlink(real, link);
    await assert.rejects(loadMonitorBoundary(link), /is not a regular file/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

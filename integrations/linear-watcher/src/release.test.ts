import assert from 'node:assert/strict';
import test from 'node:test';
import { releaseClaimInRegistry } from './release.js';
import type { Registry } from './types.js';

function registryWith(overrides: Partial<Registry['agents'][number]> = {}): Registry {
  return {
    version: 1,
    workspace: '/tmp/ws',
    agents: [{ projectId: 'P-NIN-27', issueIds: ['NIN-397'], sessionId: 'ses_test1', status: 'active', updatedAt: '2026-12-05T11:00:00.000Z', ...overrides }]
  };
}

const runStartedAtMs = Date.parse('2026-12-05T11:00:00.000Z');
const nowMs = Date.parse('2026-12-05T11:00:31.000Z');

test('releases the claim written by this run and records the exit', () => {
  const next = releaseClaimInRegistry(registryWith(), 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'completed', exitCode: 0 }, nowMs);
  assert.ok(next);
  assert.equal(next.agents[0]!.status, 'idle');
  assert.equal(next.agents[0]!.updatedAt, new Date(nowMs).toISOString());
  assert.deepEqual(next.agents[0]!.lastRun, { reason: 'completed', exitCode: 0, at: new Date(nowMs).toISOString() });
});

test('leaves a claim alone when a later run already refreshed it', () => {
  const stale = registryWith({ updatedAt: '2026-12-05T10:40:00.000Z' });
  assert.equal(releaseClaimInRegistry(stale, 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'completed' }, nowMs), null);
});

test('leaves an idle or deactivated record alone', () => {
  assert.equal(releaseClaimInRegistry(registryWith({ status: 'idle' }), 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'error' }, nowMs), null);
  assert.equal(releaseClaimInRegistry(registryWith({ status: 'deactivated' }), 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'error' }, nowMs), null);
});

test('does not touch a record from another project or session', () => {
  assert.equal(releaseClaimInRegistry(registryWith(), 'P-NIN-22', 'ses_test1', runStartedAtMs, { kind: 'completed' }, nowMs), null);
  assert.equal(releaseClaimInRegistry(registryWith(), 'P-NIN-27', 'ses_other', runStartedAtMs, { kind: 'completed' }, nowMs), null);
});

test('timeout releases with exit code 124', () => {
  const next = releaseClaimInRegistry(registryWith(), 'P-NIN-27', 'ses_test1', runStartedAtMs, { kind: 'timeout', exitCode: 124 }, nowMs);
  assert.equal(next?.agents[0]!.status, 'idle');
  assert.equal(next?.agents[0]!.lastRun?.reason, 'timeout');
  assert.equal(next?.agents[0]!.lastRun?.exitCode, 124);
});

test('releases the record that covers this issue even when a different session holds it', () => {
  // Real shape: the watcher dispatches into adpc-session, while the blocking record was appended by the worker.
  const next = releaseClaimInRegistry(
    registryWith({ sessionId: 'ses_worker', issueIds: ['NIN-397', 'NIN-398'], updatedAt: '2026-12-05T11:00:20.000Z' }),
    'P-NIN-27',
    'ses_coordinator',
    runStartedAtMs,
    { kind: 'completed', exitCode: 0 },
    nowMs,
    'NIN-397'
  );
  assert.equal(next?.agents[0]!.status, 'idle');
  assert.equal(next?.agents[0]!.lastRun?.reason, 'completed');
});

test('issue anchoring does not release a record covering a different issue', () => {
  assert.equal(
    releaseClaimInRegistry(registryWith({ sessionId: 'ses_worker', issueIds: ['NIN-399'] }), 'P-NIN-27', 'ses_coordinator', runStartedAtMs, { kind: 'completed' }, nowMs, 'NIN-397'),
    null
  );
});

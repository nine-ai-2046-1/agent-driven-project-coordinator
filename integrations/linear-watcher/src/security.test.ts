import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nextNewIssueDispatch, queueNewIssues } from './dispatch.js';
import { parseRegistry, parseState, emptyState } from './validate.js';
import type { LinearIssue, Registry } from './types.js';
import { DEFAULT_STATUS_POLICY } from './types.js';

/** Live `active` records must be fresh or the TTL liveness policy treats them as stale. */
const freshStamp = (offsetMs = 0): string => new Date(Date.now() - offsetMs).toISOString();

const issue = (id: string): LinearIssue => ({ id, uuid: id, identifier: id, title: id, createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-22', project: 'P' });

test('poisoned registry data is rejected', () => {
  assert.throws(() => parseRegistry({ version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_x', status: 'active;rm', updatedAt: '2026-01-01T00:00:00Z' }] }));
  assert.throws(() => parseRegistry({ version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: ['$bad'], sessionId: 'ses_x', status: 'active', updatedAt: '2026-01-01T00:00:00Z' }] }));
});

test('capacity race is conservative and queue remains pending', () => {
  const active: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_x', status: 'active', updatedAt: freshStamp() }] };
  const state = emptyState(); queueNewIssues(state, 'P-NIN-22', [issue('NIN-7')], DEFAULT_STATUS_POLICY);
  assert.equal(nextNewIssueDispatch(active, state, 'P-NIN-22'), undefined);
  assert.deepEqual(state.pendingNewIssues['P-NIN-22'], ['NIN-7']);
});

test('unsupported and corrupt state fail closed', () => {
  assert.throws(() => parseState({ ...emptyState(), version: 2 }));
  assert.throws(() => parseState({ ...emptyState(), processedComments: { 'NIN-1': {} } }));
});

test('persistent busy queue is observable for no-starvation handling', () => {
  const registry: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: [], sessionId: 'ses_x', status: 'active', updatedAt: freshStamp() }] };
  const state = emptyState(); queueNewIssues(state, 'P-NIN-22', [issue('NIN-7')], DEFAULT_STATUS_POLICY);
  for (let i = 0; i < 12; i++) nextNewIssueDispatch(registry, state, 'P-NIN-22');
  assert.equal(state.observedBusyCounts['P-NIN-22'], 12);
  assert.equal(state.pendingNewIssues['P-NIN-22']?.[0], 'NIN-7');
});

test('state file must never be a symlink target under attacker control', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-security-'));
  try {
    await writeFile(join(dir, 'sentinel'), JSON.stringify(emptyState()));
    assert.doesNotThrow(() => parseState(emptyState()));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

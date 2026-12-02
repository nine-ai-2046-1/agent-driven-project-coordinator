import assert from 'node:assert/strict';
import test from 'node:test';
import { commentDispatch, nextNewIssueDispatch, projectBusy, queueNewIssues } from './dispatch.js';
import { emptyState } from './validate.js';
import type { LinearIssue, Registry } from './types.js';

const registry: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_main-1', status: 'active', updatedAt: '2026-01-01T00:00:00Z' }] };
const issue = (id: string, createdAt: string): LinearIssue => ({ id, uuid: id, identifier: id, title: id, createdAt, status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-22', project: 'Project' });

test('new issue capacity gate queues while active and releases oldest once idle', () => {
  const state = emptyState();
  queueNewIssues(state, 'P-NIN-22', [issue('NIN-2', '2026-01-02T00:00:00Z'), issue('NIN-1', '2026-01-01T00:00:00Z')]);
  assert.equal(projectBusy(registry, 'P-NIN-22'), true);
  assert.equal(nextNewIssueDispatch(registry, state, 'P-NIN-22'), undefined);
  const idle = { ...registry, agents: registry.agents.map((agent) => ({ ...agent, status: 'idle' as const })) };
  assert.equal(nextNewIssueDispatch(idle, state, 'P-NIN-22')?.issueId, 'NIN-1');
});

test('comment mapping is exact and author/dedupe aware', () => {
  const comment = (id: string, body: string, author = 'other') => ({ id, body, createdAt: '2026-01-01T00:00:00Z', author: { id: author } });
  assert.equal(commentDispatch('NIN-8', 'me', comment('1', '[CHECK-PROGRESS]'), undefined)?.message, 'CHECK-PROGRESS NIN-8');
  assert.equal(commentDispatch('NIN-8', 'me', comment('2', '[CHECK-AGENTS]'), undefined)?.message, 'AGENT-LIST NIN-8');
  assert.equal(commentDispatch('NIN-8', 'me', comment('3', 'anything'), undefined)?.message, 'FEEDBACK NIN-8');
  assert.equal(commentDispatch('NIN-8', 'me', comment('4', 'x'), '4'), undefined);
  assert.equal(commentDispatch('NIN-8', 'me', comment('5', 'x', 'me'), undefined), undefined);
});

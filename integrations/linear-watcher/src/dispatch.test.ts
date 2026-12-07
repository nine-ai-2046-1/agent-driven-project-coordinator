import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_BUSY_TTL_MS, commentDispatch, nextNewIssueDispatch, projectBusy, queueNewIssues, staleActiveAgents } from './dispatch.js';
import { emptyState } from './validate.js';
import type { LinearIssue, Registry } from './types.js';
import { DEFAULT_STATUS_POLICY } from './types.js';

/** Live `active` records must be fresh or the TTL liveness policy treats them as stale. */
const freshStamp = (offsetMs = 0): string => new Date(Date.now() - offsetMs).toISOString();

const registry: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_main-1', status: 'active', updatedAt: freshStamp() }] };
const issue = (id: string, createdAt: string): LinearIssue => ({ id, uuid: id, identifier: id, title: id, createdAt, status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-22', project: 'Project' });

test('a claim dated in the future is corrupt, not fresh (NIN-389 review)', async () => {
  const { isFreshActive, MAX_CLOCK_SKEW_MS } = await import('./dispatch.js');
  const now = Date.parse('2026-12-05T00:00:00Z');
  const agent = (updatedAt: string) => ({ projectId: 'P', issueIds: [], sessionId: 's', status: 'active' as const, updatedAt });
  assert.equal(isFreshActive(agent(new Date(now).toISOString()), now, 60_000), true);
  assert.equal(isFreshActive(agent(new Date(now + MAX_CLOCK_SKEW_MS).toISOString()), now, 60_000), true, 'small skew is a concurrent heartbeat');
  assert.equal(isFreshActive(agent(new Date(now + MAX_CLOCK_SKEW_MS + 1).toISOString()), now, 60_000), false, 'a far-future date must not lease capacity forever');
  assert.equal(isFreshActive(agent(new Date(now + 86_400_000).toISOString()), now, 30 * 60_000), false);
});

test('new issue capacity gate queues while active and releases oldest once idle', () => {
  const state = emptyState();
  queueNewIssues(state, 'P-NIN-22', [issue('NIN-2', '2026-01-02T00:00:00Z'), issue('NIN-1', '2026-01-01T00:00:00Z')], DEFAULT_STATUS_POLICY);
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

test('stale active record does not block dispatch (NIN-389 regression)', () => {
  const state = emptyState();
  queueNewIssues(state, 'P-NIN-22', [issue('NIN-3', '2026-01-03T00:00:00Z')], DEFAULT_STATUS_POLICY);
  const stale: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_main-1', status: 'active', updatedAt: freshStamp(45 * 60_000) }] };
  assert.equal(projectBusy(stale, 'P-NIN-22'), false);
  assert.equal(nextNewIssueDispatch(stale, state, 'P-NIN-22')?.issueId, 'NIN-3');
  assert.deepEqual(staleActiveAgents(stale, 'P-NIN-22', Date.now(), DEFAULT_BUSY_TTL_MS).map((a) => a.sessionId), ['ses_main-1']);
});

test('fresh active record still defers and unparseable timestamps fail open', () => {
  const state = emptyState();
  queueNewIssues(state, 'P-NIN-22', [issue('NIN-4', '2026-01-04T00:00:00Z')], DEFAULT_STATUS_POLICY);
  const fresh: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_main-1', status: 'active', updatedAt: freshStamp(1 * 60_000) }] };
  assert.equal(projectBusy(fresh, 'P-NIN-22'), true);
  assert.equal(nextNewIssueDispatch(fresh, state, 'P-NIN-22'), undefined);
  const corrupt: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: [], sessionId: 'ses_main-1', status: 'active', updatedAt: 'not-a-timestamp' }] };
  assert.equal(projectBusy(corrupt, 'P-NIN-22'), false, 'a blocking signal must never block on corrupt input');
});

test('ttl boundary is inclusive at the configured ceiling and stale agents are reported', () => {
  const state = emptyState();
  queueNewIssues(state, 'P-NIN-22', [issue('NIN-5', '2026-01-05T00:00:00Z')], DEFAULT_STATUS_POLICY);
  // Fully pinned clock: no `Date.now()` sampling, so the boundary cannot flake when the clock ticks.
  const ttl = 10 * 60_000;
  const nowMs = 1_767_000_000_000;
  const atCeiling = new Date(nowMs - ttl).toISOString();
  const boundary: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-NIN-22', issueIds: [], sessionId: 'ses_main-1', status: 'active', updatedAt: atCeiling }] };
  assert.equal(projectBusy(boundary, 'P-NIN-22', nowMs, ttl), true, 'exactly at the ceiling is still fresh');
  assert.equal(projectBusy(boundary, 'P-NIN-22', nowMs + 1, ttl), false, 'one millisecond past the ceiling is stale');
  assert.deepEqual(staleActiveAgents(boundary, 'P-NIN-22', nowMs + 1, ttl).map((a) => a.sessionId), ['ses_main-1']);
});

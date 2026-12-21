import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_BUSY_TTL_MS, commentDispatch, nextNewIssueDispatch, nextScopedDispatch, projectBusy, queueNewIssues, queueScopedIssues, staleActiveAgents } from './dispatch.js';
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

const scoped = (identifier: string, projectId: string, createdAt = '2026-12-16T00:00:00Z'): LinearIssue => ({ ...issue(identifier, createdAt), projectId });

test('an all-projects queue keeps one bucket per card project and empties the ones that left (3.5)', () => {
  const state = emptyState();
  queueScopedIssues(state, [scoped('NIN-1', 'P-NIN-22'), scoped('ENG-1', 'P-ENG-2'), scoped('ENG-2', 'P-ENG-2')], DEFAULT_STATUS_POLICY);
  assert.deepEqual(state.pendingNewIssues, { 'P-NIN-22': ['NIN-1'], 'P-ENG-2': ['ENG-1', 'ENG-2'] });
  // Only one project is visible this tick: the other bucket must not survive to be dispatched on return.
  queueScopedIssues(state, [scoped('ENG-1', 'P-ENG-2')], DEFAULT_STATUS_POLICY);
  assert.deepEqual(state.pendingNewIssues, { 'P-NIN-22': [], 'P-ENG-2': ['ENG-1'] });
});

test('the all-projects dispatch rotates instead of starving the projects after a busy one (3.7)', () => {
  const state = emptyState();
  queueScopedIssues(state, [scoped('NIN-1', 'P-NIN-22'), scoped('ENG-1', 'P-ENG-2')], DEFAULT_STATUS_POLICY);
  const none: Registry = { version: 1, workspace: '/w', agents: [] };
  const first = nextScopedDispatch(none, state, ['P-NIN-22', 'P-ENG-2']);
  assert.equal(first?.projectId, 'P-ENG-2', 'sorted order decides the first pick');
  assert.equal(state.scopeCursor, 'P-ENG-2');
  const second = nextScopedDispatch(none, state, ['P-NIN-22', 'P-ENG-2']);
  assert.equal(second?.projectId, 'P-NIN-22', 'the cursor moves on instead of re-picking the same project');
  state.scopeCursor = 'P-NIN-22';
  state.pendingNewIssues['P-NIN-22'] = []; // the watcher removes a dispatched card; this test drives the cursor only
  const busy: Registry = { version: 1, workspace: '/w', agents: [{ projectId: 'P-ENG-2', issueIds: [], sessionId: 's', status: 'active', updatedAt: freshStamp() }] };
  const third = nextScopedDispatch(busy, state, ['P-NIN-22', 'P-ENG-2']);
  assert.equal(third, undefined, 'a busy project must not be skipped for a card we already dispatched: nothing is left');
  assert.equal(state.observedBusyCounts['P-ENG-2'], 1);
});

test('an unreadable status neither joins the queue nor clears the dispatched gate (2026-12-21)', () => {
  const state = emptyState();
  const unknown: LinearIssue = { ...issue('NIN-7', '2026-01-07T00:00:00Z'), status: '', statusType: '', statusUnknown: true };
  // The card was already worked on, and this tick cannot say whether it is still in Backlog.
  state.backlogDispatched['NIN-7'] = true;
  state.pendingNewIssues['P-NIN-22'] = ['NIN-7'];
  queueNewIssues(state, 'P-NIN-22', [unknown], DEFAULT_STATUS_POLICY);
  // Keeping the queue slot is the point: the card is real and the tick has no evidence it left the queue status.
  assert.deepEqual(state.pendingNewIssues['P-NIN-22'], ['NIN-7'], 'a card we could not read keeps its place');
  assert.equal(state.backlogDispatched['NIN-7'], true, 'clearing the gate here would re-dispatch work that may already be done');
  // And it is not *added* from nothing: an unknown status is not evidence that the card is queueable.
  const fresh = emptyState();
  queueNewIssues(fresh, 'P-NIN-22', [unknown], DEFAULT_STATUS_POLICY);
  assert.deepEqual(fresh.pendingNewIssues['P-NIN-22'], []);
  // A readable card in the queue status still queues as before.
  queueNewIssues(fresh, 'P-NIN-22', [issue('NIN-8', '2026-01-08T00:00:00Z')], DEFAULT_STATUS_POLICY);
  assert.deepEqual(fresh.pendingNewIssues['P-NIN-22'], ['NIN-8']);
});

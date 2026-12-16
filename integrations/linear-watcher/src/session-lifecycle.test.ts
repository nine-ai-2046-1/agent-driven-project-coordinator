import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GRACE_WINDOW_MS,
  PREVIOUS_SESSION_RETENTION_MS,
  guardDispatch,
  isClosedStatus,
  reopenRecord,
  resolveUnverified,
  stateForVerdict,
  sweepRecord
} from './session-lifecycle.js';
import type { RegistryRecordV2 } from './registry-store.js';

const DAY = 24 * 60 * 60 * 1000;

const record = (over: Partial<RegistryRecordV2> = {}): RegistryRecordV2 => ({
  projectId: 'P-NIN-22',
  projectRef: '',
  issueIds: ['NIN-123'],
  sessionId: '38459709161696514',
  previousSessionId: null,
  title: 't',
  state: 'active',
  status: 'idle',
  harness: 'doubao',
  cliVersion: '2.39.1',
  host: 'macbook-air',
  workspace: '/tmp/repo',
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  lastRun: null,
  contextBaselineAt: null,
  pending: null,
  ...over
});

test('the grace window is a week, not a day', () => {
  assert.equal(GRACE_WINDOW_MS, 7 * DAY);
  assert.equal(PREVIOUS_SESSION_RETENTION_MS, 90 * DAY);
});

test('a card closed on Friday is still resumable on Monday', () => {
  const now = 10 * DAY;
  const closed = new Date(now - 2 * DAY).toISOString();
  const swept = sweepRecord(record({ updatedAt: closed }), 'Done', { nowMs: now });
  assert.equal(swept.retired, false, 'two days inside the window must not retire the session');

  const late = sweepRecord(record({ updatedAt: new Date(now - 8 * DAY).toISOString() }), 'Done', { nowMs: now });
  assert.equal(late.retired, true);
  assert.equal(late.record.state, 'retired');
  assert.equal(late.record.sessionId, null);
  assert.equal(late.record.previousSessionId, '38459709161696514', 'the old id is kept for audit');
  assert.equal(late.record.pending, null);
});

test('an open card is never retired, however old', () => {
  const swept = sweepRecord(record({ updatedAt: new Date(0).toISOString() }), 'InProgress', { nowMs: 365 * DAY });
  assert.equal(swept.retired, false);
  assert.equal(swept.record.state, 'active');
});

test('a retained previous id is deleted after 90 days, with nothing left behind', () => {
  const now = 100 * DAY;
  const swept = sweepRecord(record({ state: 'retired', sessionId: null, previousSessionId: '38459709161696514', updatedAt: new Date(now - 91 * DAY).toISOString() }), 'Done', { nowMs: now });
  assert.equal(swept.droppedPrevious, true);
  assert.equal(swept.record.previousSessionId, null);
  assert.equal(swept.record.sessionId, null);
});

test('reopening a retired card spawns a new conversation and keeps the old id', () => {
  const retired = record({ state: 'retired', sessionId: null, previousSessionId: '38459709161696514' });
  const opened = reopenRecord(retired, 20 * DAY);
  assert.equal(opened.state, 'active', 'a reopened card is live again but has no session to resume');
  assert.equal(opened.sessionId, null);
  assert.equal(opened.previousSessionId, '38459709161696514');
  assert.equal(reopenRecord(record(), 20 * DAY).state, 'active', 'a non-retired record is left alone');
});

test('the forbidden transitions are refusals, not silent behaviour', () => {
  assert.deepEqual(guardDispatch(null, 'macbook-air'), { allowed: true, mode: 'spawn' });
  assert.deepEqual(guardDispatch(record(), 'macbook-air'), { allowed: true, mode: 'resume' });
  assert.equal(guardDispatch(record({ host: 'other-mac' }), 'macbook-air').allowed, false);
  assert.match((guardDispatch(record({ host: 'other-mac' }), 'macbook-air') as { reason: string }).reason, /HOST_MISMATCH/);
  assert.equal(guardDispatch(record({ state: 'unverified' }), 'macbook-air').allowed, false, 'unverified blocks the issue');
  assert.equal(guardDispatch(record({ state: 'retired' }), 'macbook-air').allowed, false, 'retired never resumes in place');
  assert.deepEqual(guardDispatch(record({ state: 'orphaned', sessionId: null }), 'macbook-air'), { allowed: true, mode: 'spawn' });
  assert.equal(guardDispatch(record({ state: 'orphaned' }), 'macbook-air').allowed, false, 'orphaned with an id must be cleared first');
});

test('a moved updated_at resolves to active with a progress comment and no retry', () => {
  const exit = resolveUnverified({
    sessionId: '38459709161696514',
    listing: { complete: true, sessions: [{ sessionId: '38459709161696514', updatedAt: '2026-12-16T10:00:05.000Z' }] },
    baselineUpdatedAt: '2026-12-16T10:00:00.000Z',
    cardCommentAfterPending: false,
    gitActivityAfterPending: false
  });
  assert.deepEqual(exit, { outcome: 'active', via: 'updated-at-moved', retry: false, comment: 'CHECK-PROGRESS', sessionId: '38459709161696514' });
});

test('an unchanged updated_at is the only path that permits one retry', () => {
  const exit = resolveUnverified({
    sessionId: '38459709161696514',
    listing: { complete: true, sessions: [{ sessionId: '38459709161696514', updatedAt: '2026-12-16T10:00:00.000Z' }] },
    baselineUpdatedAt: '2026-12-16T10:00:00.000Z',
    cardCommentAfterPending: false,
    gitActivityAfterPending: false
  });
  assert.equal(exit.outcome, 'active');
  assert.equal(exit.outcome === 'active' && exit.retry, true);
});

test('an absent id orphans the record', () => {
  const exit = resolveUnverified({
    sessionId: '38459709161696514',
    listing: { complete: true, sessions: [] },
    baselineUpdatedAt: null,
    cardCommentAfterPending: false,
    gitActivityAfterPending: false
  });
  assert.deepEqual(exit, { outcome: 'orphaned', retry: false });
});

test('an unreadable listing never auto-clears anything', () => {
  const exit = resolveUnverified({
    sessionId: '38459709161696514',
    listing: { complete: false, reason: 'next_cursor present' },
    baselineUpdatedAt: null,
    cardCommentAfterPending: true,
    gitActivityAfterPending: true
  });
  assert.equal(exit.outcome, 'unverified');
  assert.equal(exit.retry, false);
});

test('a listing that predates the baseline proves nothing, even with no card comment and no git move', () => {
  const exit = resolveUnverified({
    sessionId: '38459709161696514',
    listing: { complete: true, sessions: [{ sessionId: '38459709161696514', updatedAt: '2026-12-15T23:00:00Z' }] },
    baselineUpdatedAt: '2026-12-16T00:00:00Z',
    cardCommentAfterPending: false,
    gitActivityAfterPending: false
  });
  assert.equal(exit.outcome, 'unverified', 'an older stamp is not an unchanged stamp');
  assert.equal(exit.retry, false);
  assert.match(exit.reason, /older than the recorded baseline/);
});

test('a first dispatch that never reported an id is never retried automatically', () => {
  const silent = resolveUnverified({
    sessionId: null,
    listing: { complete: true, sessions: [] },
    baselineUpdatedAt: null,
    cardCommentAfterPending: false,
    gitActivityAfterPending: false
  });
  assert.equal(silent.outcome, 'unverified');
  assert.equal(silent.retry, false);

  const traced = resolveUnverified({
    sessionId: null,
    listing: { complete: true, sessions: [{ sessionId: '38460857792752130', updatedAt: '2026-12-16T10:00:09.000Z' }] },
    baselineUpdatedAt: null,
    cardCommentAfterPending: true,
    gitActivityAfterPending: false
  });
  assert.equal(traced.outcome, 'unverified', 'the id must be recovered by a human before going active');
  assert.match(traced.outcome === 'unverified' ? traced.reason : '', /recover it from the listing/);
});

test('closed statuses are the two the workflow actually closes with', () => {
  assert.equal(isClosedStatus('Done'), true);
  assert.equal(isClosedStatus('Canceled'), true);
  assert.equal(isClosedStatus('ReviewAccepted'), false);
  assert.equal(stateForVerdict('success'), 'active');
  assert.equal(stateForVerdict('degraded'), 'active');
  assert.equal(stateForVerdict('unverified'), 'unverified');
  assert.equal(stateForVerdict('preempted'), 'unverified');
});

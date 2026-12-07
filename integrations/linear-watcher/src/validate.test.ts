import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyState, parseArgs, parseDuration, parseRegistry, parseState } from './validate.js';
import { DEFAULT_STATUS_POLICY } from './types.js';

const defaults = { projectDir: '/project', workspaceDir: '/workspace', statePath: '/state.json', lockPath: '/lock', monitorConfigPath: '/missing-adpc-config.json', projectId: 'P-NIN-22' };

test('parses supported intervals and rejects invalid values', () => {
  assert.equal(parseDuration('5m'), 300_000);
  assert.equal(parseDuration('1d'), 86_400_000);
  for (const value of ['0m', '-1m', '5', 'abc', '31d']) assert.throws(() => parseDuration(value));
});

test('parses options without shell strings', () => {
  assert.deepEqual(parseArgs(['--every', '5m', '--dry-run', '--project-id', 'P-ENG-2'], defaults), {
    ...defaults, projectId: 'P-ENG-2', everyMs: 300_000, dryRun: true, statusPolicy: DEFAULT_STATUS_POLICY
  });
  assert.throws(() => parseArgs(['--project-id', 'NIN-1'], defaults));
});

test('status policy is overridable per deployment, so a renamed workflow is config not code', () => {
  const parsed = parseArgs(['--queue-status', 'Todo, Backlog', '--feedback-status', 'In Progress', '--revision-status', 'Rework'], defaults);
  assert.deepEqual(parsed.statusPolicy, { queue: ['Todo', 'Backlog'], feedback: ['In Progress'], revision: ['Rework'] });
  assert.deepEqual(DEFAULT_STATUS_POLICY.queue, ['Backlog'], 'the shipped default is untouched by an override');
  assert.throws(() => parseArgs(['--queue-status', ''], defaults), /at least one status name/);
});

test('validates state and rejects corrupt structures', () => {
  assert.deepEqual(parseState(emptyState()), emptyState());
  assert.throws(() => parseState({ ...emptyState(), version: 9 }));
  assert.throws(() => parseState({ ...emptyState(), pendingNewIssues: { 'bad': [] } }));
});

test('validates registry records and rejects ambiguous data', () => {
  const valid = { version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: '2026-01-01T00:00:00Z' }] };
  assert.equal(parseRegistry(valid).agents.length, 1);
  assert.throws(() => parseRegistry({ ...valid, agents: [{ ...valid.agents[0], sessionId: '$(bad)' }] }));
});

test('registry accepts a non-ISO updatedAt so freshness can fail open at read time', () => {
  const parsed = parseRegistry({ version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: 'garbage-timestamp' }] });
  assert.equal(parsed.agents[0]?.updatedAt, 'garbage-timestamp');
  const empty = parseRegistry({ version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: '' }] });
  assert.equal(empty.agents[0]?.updatedAt, '', 'empty is corrupt, not fatal: freshness decides, and it fails open');
  assert.throws(() => parseRegistry({ version: 1, workspace: '/workspace', agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-1'], sessionId: 'ses_ok-1', status: 'active', updatedAt: 42 }] }), /updatedAt must be a string/);
});

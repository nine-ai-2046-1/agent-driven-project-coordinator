import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOwnOpencodeTimeout, dispatcherFor, type CardContext } from './dispatcher.js';
import { readRegistry, writeRegistry, type RegistryV2 } from './registry-store.js';
import type { DoubaoDispatchOutcome } from './doubao-dispatch.js';
import type { LinearIssue } from './types.js';

const issue: LinearIssue = {
  id: 'uuid-1', uuid: 'uuid-1', identifier: 'NIN-540', title: 'Review: PR #31', createdAt: '2026-12-16T00:00:00Z',
  status: 'InProgress', statusType: 'started', projectId: 'P-NIN-22', project: 'NIN'
};

async function context(overrides: Partial<CardContext> = {}): Promise<CardContext> {
  const dir = await mkdtemp(`${tmpdir()}/adpc-disp-`);
  return {
    workspaceDir: dir,
    projectWorkspace: dir,
    projectId: 'P-NIN-22',
    identifier: 'NIN-540',
    dispatch: { issueId: 'NIN-540', projectId: 'P-NIN-22', message: 'NEW-ISSUE P-NIN-22', kind: 'new-issue' },
    issue,
    cardStatus: 'Todo',
    registry: { version: 1, agents: [], workspace: dir },
    nowMs: Date.parse('2026-12-16T00:00:00Z'),
    busyTtlMs: 30 * 60_000,
    dryRun: false,
    timeoutMs: 15 * 60_000,
    ...overrides
  };
}

test('an unknown harness fails loudly instead of quietly falling back to opencode', () => {
  assert.throws(() => dispatcherFor('claude' as never), /HARNESS_UNSUPPORTED/);
  assert.equal(dispatcherFor('opencode').harness, 'opencode');
  assert.equal(dispatcherFor('doubao').harness, 'doubao');
});

test('the doubao adapter sends a brief, not the bare command token', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-disp-`);
  let sent: string | undefined;
  try {
    const outcome = await dispatcherFor('doubao').run(await context({
      workspaceDir: dir,
      runDoubao: async (options) => {
        sent = options.message;
        const done: DoubaoDispatchOutcome = {
          mode: 'spawn', command: ['doubao'], executed: true, verdict: 'success', requestedSessionId: null,
          result: { verdict: 'success', sessionId: '38459709161696514', content: 'done', codes: [], denials: [], stdoutTail: '' }
        };
        return done;
      }
    }));
    assert.equal(sent?.includes('NEW-ISSUE P-NIN-22'), true, 'the command token survives');
    assert.equal(sent?.includes('WORKER.md'), true, 'and it is wrapped in the brief');
    assert.equal(outcome.kind, 'dispatched');
    assert.equal(outcome.kind === 'dispatched' && outcome.via, 'spawn:38459709161696514');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a doubao refusal is surfaced with its reason intact and nothing is executed', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-disp-`);
  try {
    const registry: RegistryV2 = {
      version: 1, schemaVersion: 2, workspace: dir, agents: [{
        projectId: 'P-NIN-22', projectRef: '', issueIds: ['NIN-540'], sessionId: '38459709161696514', previousSessionId: null,
        title: 't', state: 'active', status: 'idle', harness: 'doubao', cliVersion: '2.39.1', host: 'another-mac',
        workspace: dir, createdAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z',
        lastRun: { dispatchId: 'd', attempt: 1, briefHash: 'h', startedAt: '2026-12-16T00:00:00Z', endedAt: '2026-12-16T00:01:00Z', exitCode: 0, isError: false, subtype: 'success', denials: 0, verdict: 'success', contextTrust: 'clean', errorCode: null },
        contextBaselineAt: null, pending: null
      }]
    };
    await writeRegistry(join(dir, 'agent-registry.json'), registry);
    const outcome = await dispatcherFor('doubao').run(await context({ workspaceDir: dir, runDoubao: async () => { throw new Error('a refused card must not reach the CLI'); } }));
    assert.equal(outcome.kind, 'refused');
    assert.match(outcome.kind === 'refused' ? outcome.reason : '', /HOST_MISMATCH/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a dry-run doubao tick reports the decision instead of calling the CLI', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-disp-`);
  try {
    const outcome = await dispatcherFor('doubao').run(await context({
      workspaceDir: dir,
      dryRun: true,
      // A dry-run still *builds* the command (that is the point of the report), so the injected runner
      // returns the planned command without executing anything.
      runDoubao: async () => ({ mode: 'spawn', command: ['doubao', '-C', dir, '--permission-mode', 'always_allow', '-p', '-', '--output-format', 'json'], executed: false, verdict: 'dry-run', requestedSessionId: null, result: null })
    }));
    assert.equal(outcome.kind, 'dry-run');
    assert.equal(outcome.kind === 'dry-run' && outcome.command.includes('-C'), true, 'the command it *would* have run is shown');
    assert.equal(outcome.kind === 'dry-run' && outcome.decision.some((line) => line.startsWith('transport:')), true, 'the report says how the brief travels');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the opencode adapter keeps refusing a control event with no candidate', async () => {
  const dir = await mkdtemp(`${tmpdir()}/adpc-disp-`);
  try {
    const outcome = await dispatcherFor('opencode').run(await context({ workspaceDir: dir, dispatch: { issueId: 'NIN-540', projectId: 'P-NIN-22', message: 'FEEDBACK NIN-540', kind: 'control' } }));
    assert.equal(outcome.kind, 'refused');
    assert.match(outcome.kind === 'refused' ? outcome.reason : '', /no worker session is assigned/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('only this dispatch\'s own timeout counts as unconfirmed (review should 1)', () => {
  assert.equal(isOwnOpencodeTimeout('DISPATCH_TIMEOUT: opencode dispatch exceeded 900000ms; child was terminated'), true);
  assert.equal(isOwnOpencodeTimeout('Error: earlier log said DISPATCH_TIMEOUT: opencode dispatch exceeded 1ms'), false);
  assert.equal(isOwnOpencodeTimeout('DISPATCH_TIMEOUT: doubao dispatch exceeded 900000ms; child was terminated'), false);
});

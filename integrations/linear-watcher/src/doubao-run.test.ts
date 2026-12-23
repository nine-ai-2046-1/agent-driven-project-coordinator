import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionMissingError, type Dispatch } from './dispatch.js';
import { DoubaoListingDeferred, type DoubaoDispatchOutcome } from './doubao-dispatch.js';
import { classifyLockFailure, clearDuplicateBrief, clearPreemptionStreak, runDoubaoCard, type DoubaoRunRequest } from './doubao-run.js';
import { LockBusy, acquireLock, releaseAll } from './locks.js';
import { readRegistry, writeRegistry, type RegistryV2 } from './registry-store.js';

const host = 'test-host';
const dispatch: Dispatch = { projectId: 'P-NIN-22', message: 'NEW-ISSUE NIN-123', kind: 'new-issue', issueId: 'NIN-123' };

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'adpc-run-'));
  await mkdir(join(root, 'locks'), { recursive: true });
  return root;
}

const ok = (sessionId: string, verdict: DoubaoDispatchOutcome['verdict'] = 'success'): DoubaoDispatchOutcome => ({
  mode: 'spawn', command: ['doubao'], executed: true, verdict, requestedSessionId: null,
  result: { verdict: verdict === 'dry-run' ? 'unverified' : verdict, sessionId, content: 'done', codes: [], denials: [], stdoutTail: '' }
});

function request(over: Partial<DoubaoRunRequest> & { run: DoubaoRunRequest['run'] }): DoubaoRunRequest {
  return {
    workspaceDir: '',
    projectWorkspace: '/tmp/repo',
    projectId: 'P-NIN-22',
    dispatch,
    identifier: 'NIN-123',
    host,
    // Hermetic default: the real one shells out to `doubao rename`, which no test host has.
    rename: async () => ({ ok: true }),
    ...over
  } as DoubaoRunRequest;
}

test('a first dispatch spawns, records the id and clears pending', async () => {
  const dir = await workspace();
  try {
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    assert.equal(result.outcome, 'dispatched');
    assert.equal(result.outcome === 'dispatched' && result.mode, 'spawn');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.equal(read.ok, true);
    const record = read.ok ? read.registry.agents[0] : undefined;
    assert.equal(record?.sessionId, '38459709161696514');
    assert.equal(record?.pending, null);
    assert.equal(record?.state, 'active');
    assert.equal(record?.host, host);
    assert.equal(record?.lastRun?.verdict, 'success');
    assert.equal(record?.lastRun?.contextTrust, 'clean');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a second dispatch resumes the recorded conversation', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    let seen: string | undefined;
    const second = await runDoubaoCard(request({ workspaceDir: dir, run: async (options) => { seen = options.sessionId; return { ...ok('38459709161696514'), mode: 'resume', requestedSessionId: '38459709161696514' }; } }));
    assert.equal(seen, '38459709161696514', 'the resume id comes from the record, not from the caller');
    assert.equal(second.outcome === 'dispatched' && second.mode, 'resume');
    assert.equal(second.outcome === 'dispatched' && second.attempt, 2, 'the attempt counter belongs to the record');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a busy workspace defers the second issue instead of dropping it', async () => {
  const dir = await workspace();
  try {
    const held = await acquireLock(dir, 'workspace', null, { host });
    let called = false;
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => { called = true; return ok('1'); } }));
    assert.equal(result.outcome, 'deferred');
    assert.match(result.outcome === 'deferred' ? result.reason : '', /workspace busy/);
    assert.equal(called, false, 'no CLI call may happen while the workspace is busy');
    await releaseAll([held]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a record written on another host is refused, not adopted', async () => {
  const dir = await workspace();
  try {
    const registry: RegistryV2 = {
      version: 1, schemaVersion: 2, workspace: dir, agents: [{
        projectId: 'P-NIN-22', projectRef: '', issueIds: ['NIN-123'], sessionId: '38459709161696514', previousSessionId: null,
        title: 't', state: 'active', status: 'idle', harness: 'doubao', cliVersion: '2.39.1', host: 'another-mac',
        workspace: dir, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
        lastRun: { dispatchId: 'd', attempt: 1, briefHash: 'h', startedAt: '', endedAt: '', exitCode: 0, isError: false, subtype: 'success', denials: 0, verdict: 'success', contextTrust: 'clean', errorCode: null },
        contextBaselineAt: null, pending: null
      }]
    };
    await writeRegistry(join(dir, 'agent-registry.json'), registry);
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => { throw new Error('must not run'); } }));
    assert.equal(result.outcome, 'refused');
    assert.match(result.outcome === 'refused' ? result.reason : '', /HOST_MISMATCH/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an overdue spawn with no id is refused instead of retried', async () => {
  const dir = await workspace();
  try {
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const registry: RegistryV2 = {
      version: 1, schemaVersion: 2, workspace: dir, agents: [{
        projectId: 'P-NIN-22', projectRef: '', issueIds: ['NIN-123'], sessionId: null, previousSessionId: null,
        title: 't', state: 'unverified', status: 'idle', harness: 'doubao', cliVersion: '2.39.1', host,
        workspace: dir, createdAt: old, updatedAt: old,
        lastRun: { dispatchId: 'd', attempt: 1, briefHash: 'h', startedAt: old, endedAt: '', exitCode: null, isError: null, subtype: null, denials: 0, verdict: 'unverified', contextTrust: 'unknown', errorCode: null },
        contextBaselineAt: null,
        pending: { phase: 'intent', kind: 'spawn', dispatchId: 'd-2', attempt: 2, briefHash: 'h', startedAt: old, host, pid: 1, sessionId: null }
      }]
    };
    await writeRegistry(join(dir, 'agent-registry.json'), registry);
    let called = false;
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => { called = true; return ok('1'); } }));
    assert.equal(result.outcome, 'refused');
    assert.match(result.outcome === 'refused' ? result.reason : '', /PENDING_OVERDUE/);
    assert.equal(called, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a missing session orphans the record and keeps the old id for audit', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => { throw new SessionMissingError('38459709161696514', 'gone'); } }));
    assert.equal(result.outcome, 'refused');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    const record = read.ok ? read.registry.agents[0] : undefined;
    assert.equal(record?.state, 'orphaned');
    assert.equal(record?.sessionId, null);
    assert.equal(record?.previousSessionId, '38459709161696514');
    assert.equal(record?.pending, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an unreadable listing defers the tick and leaves the record untouched', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => { throw new DoubaoListingDeferred('next_cursor present'); } }));
    assert.equal(result.outcome, 'deferred');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.equal(read.ok ? read.registry.agents[0]?.state : 'x', 'active', 'a deferred tick makes no claim about the session');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a reopened card past the grace window spawns a new conversation and keeps the old id', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.equal(read.ok, true);
    if (!read.ok) return;
    const retired: RegistryV2 = {
      version: 1,
      schemaVersion: 2,
      workspace: dir,
      agents: [{ ...read.registry.agents[0]!, state: 'retired', sessionId: null, previousSessionId: '38459709161696514' }]
    };
    await writeRegistry(join(dir, 'agent-registry.json'), retired);

    let seen: string | undefined = 'unset';
    const result = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'InProgress', run: async (options) => { seen = options.sessionId; return ok('38460857792752130'); } }));
    assert.equal(seen, undefined, 'a retired card must not resume the old id');
    assert.equal(result.outcome, 'dispatched');
    const after = await readRegistry(join(dir, 'agent-registry.json'));
    const record = after.ok ? after.registry.agents[0] : undefined;
    assert.equal(record?.sessionId, '38460857792752130');
    assert.equal(record?.previousSessionId, '38459709161696514', 'the retired id stays for audit');
    assert.equal(record?.state, 'active');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a card still closed past the window refuses to dispatch', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.equal(read.ok, true);
    if (!read.ok) return;
    const old = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    await writeRegistry(join(dir, 'agent-registry.json'), {
      version: 1, schemaVersion: 2, workspace: dir, agents: [{ ...read.registry.agents[0]!, updatedAt: old }]
    });
    let called = false;
    const result = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Done', run: async () => { called = true; return ok('1'); } }));
    assert.equal(result.outcome, 'refused');
    assert.match(result.outcome === 'refused' ? result.reason : '', /RETIRED/);
    assert.equal(called, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an unverified record blocks the issue until the evidence is resolved', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.equal(read.ok, true);
    if (!read.ok) return;
    await writeRegistry(join(dir, 'agent-registry.json'), {
      version: 1, schemaVersion: 2, workspace: dir, agents: [{ ...read.registry.agents[0]!, state: 'unverified' }]
    });
    let called = false;
    const result = await runDoubaoCard(request({
      workspaceDir: dir,
      // The listing knows the id, but the record carries no baseline, so "unchanged since" cannot be proven.
      listing: async () => ({ complete: true, sessions: [{ sessionId: '38459709161696514', title: null, updatedAt: null, cwd: null }] }),
      run: async () => { called = true; return ok('1'); }
    }));
    assert.equal(result.outcome, 'refused');
    assert.match(result.outcome === 'refused' ? result.reason : '', /UNVERIFIED/);
    assert.equal(called, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a moved listing is recorded as work done, never re-dispatched', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.equal(read.ok, true);
    if (!read.ok) return;
    await writeRegistry(join(dir, 'agent-registry.json'), {
      version: 1, schemaVersion: 2, workspace: dir,
      agents: [{ ...read.registry.agents[0]!, state: 'unverified', contextBaselineAt: '2026-12-16T00:00:00Z', pending: null }]
    });
    let called = false;
    const result = await runDoubaoCard(request({
      workspaceDir: dir,
      listing: async () => ({ complete: true, sessions: [{ sessionId: '38459709161696514', title: null, updatedAt: '2026-12-16T00:10:00Z', cwd: null }] }),
      run: async () => { called = true; return ok('38459709161696514'); }
    }));
    // §2.3.1 `updated-at-moved` is `retry: false`: the run happened, so the answer is a progress request.
    assert.equal(result.outcome, 'refused');
    assert.match(result.outcome === 'refused' ? result.reason : '', /PROGRESS_UNREPORTED/);
    assert.equal(called, false);
    const after = await readRegistry(join(dir, 'agent-registry.json'));
    const record = after.ok ? after.registry.agents[0] : undefined;
    assert.equal(record?.state, 'active');
    assert.equal(record?.pending, null);
    assert.equal(record?.contextBaselineAt, '2026-12-16T00:10:00Z');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a clean verdict records the baseline the listing reports, not our own start stamp', async () => {
  const dir = await workspace();
  try {
    let calls = 0;
    await runDoubaoCard(request({
      workspaceDir: dir,
      listing: async () => {
        calls += 1;
        // One read per run: the baseline must be *this* read, not the run's own clock.
        return { complete: true as const, sessions: [{ sessionId: '38459709161696514', title: null, updatedAt: '2026-12-16T00:20:00Z', cwd: null }] };
      },
      run: async () => ok('38459709161696514')
    }));
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    const record = read.ok ? read.registry.agents[0] : undefined;
    assert.equal(record?.contextBaselineAt, '2026-12-16T00:20:00Z');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('two preemptions in a row stop the card instead of looping', async () => {
  const dir = await workspace();
  try {
    const listing = async () => ({ complete: true as const, sessions: [{ sessionId: '38459709161696514', title: null, updatedAt: '2026-12-16T00:00:00Z', cwd: null }] });
    const preempted = async (): Promise<DoubaoDispatchOutcome> => ({ ...ok('38459709161696514'), mode: 'resume', requestedSessionId: '38459709161696514', verdict: 'preempted', result: { verdict: 'preempted', sessionId: '38459709161696514', content: null, codes: [], denials: [], stdoutTail: '', reason: 'interrupted' } });
    // Each attempt is one tick later. The settling grace now covers *every* pending, not just the ones with no
    // session id, so a retry inside 60 s is deferred on purpose (the double-writer fix); the streak is what
    // this test is about, so the clock steps past the grace instead.
    let clock = Date.now();
    const tick = () => { clock += 61_000; return clock; };
    await runDoubaoCard(request({ workspaceDir: dir, now: () => clock, run: async () => ok('38459709161696514') }));
    const first = await runDoubaoCard(request({ workspaceDir: dir, now: tick, listing, run: preempted }));
    assert.equal(first.outcome === 'dispatched' ? first.verdict : '', 'preempted');
    const second = await runDoubaoCard(request({ workspaceDir: dir, now: tick, listing, run: preempted }));
    assert.equal(second.outcome === 'dispatched' ? second.verdict : '', 'preempted');
    let called = false;
    const third = await runDoubaoCard(request({ workspaceDir: dir, now: tick, listing, run: async () => { called = true; return preempted(); } }));
    assert.equal(third.outcome, 'refused');
    assert.match(third.outcome === 'refused' ? third.reason : '', /PREEMPTED_ESCALATE/);
    assert.equal(called, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a listing outage clears the intent marker instead of leaving an overdue pending', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => { throw new DoubaoListingDeferred('listing timed out'); } }));
    assert.equal(result.outcome, 'deferred');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    const record = read.ok ? read.registry.agents[0] : undefined;
    assert.equal(record?.pending, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a preempted run writes a verdict and counts the attempt', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const result = await runDoubaoCard(request({
      workspaceDir: dir,
      listing: async () => ({ complete: true, sessions: [{ sessionId: '38459709161696514', title: null, updatedAt: null, cwd: null }] }),
      run: async () => ({ ...ok('38459709161696514'), verdict: 'preempted', mode: 'resume', requestedSessionId: '38459709161696514', result: { verdict: 'preempted', sessionId: '38459709161696514', content: null, codes: [], denials: [], stdoutTail: '', reason: 'interrupted' } })
    }));
    assert.equal(result.outcome, 'dispatched');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    const record = read.ok ? read.registry.agents[0] : undefined;
    assert.equal(record?.lastRun?.verdict, 'preempted');
    assert.equal(record?.lastRun?.attempt, 2);
    assert.equal(record?.state, 'unverified');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a dry run reports the decision and writes nothing', async () => {
  const dir = await workspace();
  try {
    const result = await runDoubaoCard(request({ workspaceDir: dir, dryRun: true, run: async () => ({ ...ok('0'), executed: false, verdict: 'dry-run', result: null }) }));
    assert.equal(result.outcome, 'dry-run');
    assert.equal(result.outcome === 'dry-run' && result.mode, 'spawn');
    const decision = result.outcome === 'dry-run' ? result.decision.join('\n') : '';
    assert.match(decision, /lock: would take locks\/workspace\.lock/);
    await assert.rejects(readFile(join(dir, 'agent-registry.json'), 'utf8'), /ENOENT/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a v1 registry is refused with the schema reason', async () => {
  const dir = await workspace();
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: dir, agents: [] }));
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('1') }));
    assert.equal(result.outcome, 'refused');
    assert.match(result.outcome === 'refused' ? result.reason : '', /REGISTRY_SCHEMA-VERSION|REGISTRY_SCHEMA/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('someone else using the conversation is recorded as external-activity, not as our own work (2.12)', async () => {
  const dir = await workspace();
  const baseline = '2026-12-16T00:00:00Z';
  try {
    const listing = async () => ({ complete: true as const, sessions: [{ sessionId: '38459709161696514', title: null, updatedAt: baseline, cwd: null }] });
    await runDoubaoCard(request({ workspaceDir: dir, listing, run: async () => ok('38459709161696514') }));
    // Nine minutes later the same conversation moved without us touching it.
    const drifted = async () => ({ complete: true as const, sessions: [{ sessionId: '38459709161696514', title: null, updatedAt: '2026-12-16T00:09:00Z', cwd: null }] });
    const second = await runDoubaoCard(request({ workspaceDir: dir, listing: drifted, run: async () => ({ ...ok('38459709161696514'), mode: 'resume', requestedSessionId: '38459709161696514' }) }));
    assert.equal(second.outcome, 'dispatched');
    const record = (await readRegistry(join(dir, 'agent-registry.json'))).ok ? (await readRegistry(join(dir, 'agent-registry.json')) as unknown as { registry: RegistryV2 }).registry.agents[0] : undefined;
    assert.equal(record?.lastRun?.contextTrust, 'external-activity');
    assert.match(second.outcome === 'dispatched' ? second.note ?? '' : '', /CONTEXT_EXTERNAL_ACTIVITY/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a resume that answers with a different conversation is suspect, never clean (2.12)', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    const second = await runDoubaoCard(request({ workspaceDir: dir, run: async () => ({ ...ok('99999999999999999'), mode: 'resume', requestedSessionId: '38459709161696514' }) }));
    assert.equal(second.outcome, 'dispatched');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.equal(read.ok && read.registry.agents[0]?.lastRun?.contextTrust, 'suspect');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the same brief on an unchanged card is refused, and a status change releases it (DUPLICATE_BRIEF)', async () => {
  const dir = await workspace();
  try {
    const first = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'InProgress', run: async () => ok('38459709161696514') }));
    assert.equal(first.outcome, 'dispatched');
    let called = false;
    const duplicate = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'InProgress', run: async () => { called = true; return ok('38459709161696514'); } }));
    assert.equal(duplicate.outcome, 'refused');
    assert.match(duplicate.outcome === 'refused' ? duplicate.reason : '', /DUPLICATE_BRIEF/);
    assert.equal(called, false, 'no second run of a brief that already ran against this exact card');
    const moved = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Done', run: async () => ok('38459709161696514') }));
    assert.equal(moved.outcome, 'dispatched', 'a changed card title/status is a new ask');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an intent that has not had time to report yet is deferred, not read against the listing (PENDING_SETTLING)', async () => {
  const dir = await workspace();
  try {
    const at = new Date().toISOString();
    const registry: RegistryV2 = {
      version: 1, schemaVersion: 2, workspace: dir, agents: [{
        projectId: 'P-NIN-22', projectRef: '', issueIds: ['NIN-123'], sessionId: null, previousSessionId: null,
        title: 't', state: 'unverified', status: 'idle', harness: 'doubao', cliVersion: '2.39.1', host,
        workspace: dir, createdAt: at, updatedAt: at,
        lastRun: { dispatchId: 'd', attempt: 1, briefHash: 'h', startedAt: at, endedAt: '', exitCode: null, isError: null, subtype: null, denials: 0, verdict: 'unverified', contextTrust: 'unknown', errorCode: null },
        contextBaselineAt: null,
        pending: { phase: 'intent', kind: 'spawn', dispatchId: 'd-1', attempt: 1, briefHash: 'h', startedAt: at, host, pid: 1, sessionId: null }
      }]
    };
    await writeRegistry(join(dir, 'agent-registry.json'), registry);
    let called = false;
    const result = await runDoubaoCard(request({ workspaceDir: dir, run: async () => { called = true; return ok('1'); } }));
    assert.equal(result.outcome, 'deferred');
    assert.match(result.outcome === 'deferred' ? result.reason : '', /PENDING_SETTLING/);
    assert.equal(called, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('clear-streak zeroes the counter and nothing else, so the card can be dispatched again', async () => {
  const dir = await workspace();
  try {
    const at = new Date(0).toISOString();
    const registry: RegistryV2 = {
      version: 1, schemaVersion: 2, workspace: dir, agents: [{
        projectId: 'P-NIN-22', projectRef: '', issueIds: ['NIN-123'], sessionId: '38459709161696514', previousSessionId: null,
        title: 't', state: 'active', status: 'idle', harness: 'doubao', cliVersion: '2.39.1', host,
        workspace: dir, createdAt: at, updatedAt: at,
        lastRun: null, contextBaselineAt: null, pending: null, consecutivePreempted: 2
      }]
    };
    await writeRegistry(join(dir, 'agent-registry.json'), registry);
    const cleared = await clearPreemptionStreak(dir, 'NIN-123', { host });
    assert.equal(cleared.changed, true);
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    const record = read.ok ? read.registry.agents[0] : undefined;
    assert.equal(record?.consecutivePreempted, 0);
    assert.equal(record?.sessionId, '38459709161696514', 'the conversation is kept: this is not a re-session');
    const again = await clearPreemptionStreak(dir, 'NIN-123', { host });
    assert.equal(again.changed, false);
    assert.match(again.reason, /NO_STREAK/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('A → B → A is refused: the duplicate guard reads history, not just the last run', async () => {
  const dir = await workspace();
  try {
    const run = async (): Promise<DoubaoDispatchOutcome> => ok('38459709161696514');
    const card = (message: string) => request({
      workspaceDir: dir,
      dispatch: { ...dispatch, message },
      cardStatus: 'Backlog',
      run
    });
    assert.equal((await runDoubaoCard(card('NEW-ISSUE P-NIN-22 A'))).outcome, 'dispatched');
    assert.equal((await runDoubaoCard(card('NEW-ISSUE P-NIN-22 B'))).outcome, 'dispatched');
    const again = await runDoubaoCard(card('NEW-ISSUE P-NIN-22 A'));
    assert.equal(again.outcome, 'refused');
    assert.match(again.outcome === 'refused' ? again.reason : '', /DUPLICATE_BRIEF/);
    assert.match(again.outcome === 'refused' ? again.reason : '', /clear-duplicate NIN-123/, 'the refusal names the human exit');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('clear-duplicate is the human exit from DUPLICATE_BRIEF', async () => {
  const dir = await workspace();
  try {
    const run = async (): Promise<DoubaoDispatchOutcome> => ok('38459709161696514');
    const card = (message = 'NEW-ISSUE P-NIN-22') => request({ workspaceDir: dir, dispatch: { ...dispatch, message }, cardStatus: 'Backlog', run });
    assert.equal((await runDoubaoCard(card())).outcome, 'dispatched');
    assert.equal((await runDoubaoCard(card())).outcome, 'refused', 'the same brief on an unchanged card is not work');
    // Default: forget only the last delivered brief.
    const cleared = await clearDuplicateBrief(dir, 'NIN-123', { host });
    assert.equal(cleared.changed, true);
    assert.match(cleared.reason, /CLEARED/);
    assert.equal((await runDoubaoCard(card())).outcome, 'dispatched', 'the same brief may be sent again once a human said so');
    assert.equal((await runDoubaoCard(card('NEW-ISSUE P-NIN-22 other'))).outcome, 'dispatched', 'a changed brief is always work');
    // --all forgets the whole history, and the emptied history survives the next read (no re-seeding).
    const empty = await clearDuplicateBrief(dir, 'NIN-123', { host, all: true });
    assert.equal(empty.changed, true);
    assert.match(empty.reason, /forgot 2 brief/);
    assert.equal((await runDoubaoCard(card())).outcome, 'dispatched');
    const nothing = await clearDuplicateBrief(dir, 'NIN-999', { host });
    assert.equal(nothing.changed, false);
    assert.match(nothing.reason, /NOT_FOUND/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a legacy hash is not a duplicate proof, so the upgrade re-dispatches at most once instead of refusing forever', async () => {
  const dir = await workspace();
  try {
    const run = async (): Promise<DoubaoDispatchOutcome> => ok('38459709161696514');
    assert.equal((await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run }))).outcome, 'dispatched');
    const path = join(dir, 'agent-registry.json');
    const read = await readRegistry(path);
    assert.equal(read.ok, true);
    if (!read.ok) return;
    const legacy: RegistryV2 = {
      ...read.registry,
      agents: read.registry.agents.map((agent) => {
        const { recentRuns: _dropped, ...rest } = agent;
        return { ...rest, lastRun: agent.lastRun === null ? null : { ...agent.lastRun, briefHash: 'hash31:deadbeef' } };
      })
    };
    await writeRegistry(path, legacy);
    const result = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run }));
    assert.equal(result.outcome, 'dispatched', 'cannot compare ≠ duplicate');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a fresh pending defers even when it already names its session, closing the resume double-writer window', async () => {
  const dir = await workspace();
  try {
    const listing = async () => ({ complete: true as const, sessions: [{ sessionId: '38459709161696514', title: null, updatedAt: '2026-12-16T00:00:00Z', cwd: null }] });
    await runDoubaoCard(request({ workspaceDir: dir, run: async () => ok('38459709161696514') }));
    // A preempted resume leaves `pending` behind on purpose; the next tick must not judge it before it settles.
    await runDoubaoCard(request({ workspaceDir: dir, listing, run: async () => ({ ...ok('38459709161696514'), mode: 'resume', requestedSessionId: '38459709161696514', verdict: 'preempted', result: { verdict: 'preempted', sessionId: '38459709161696514', content: null, codes: [], denials: [], stdoutTail: '', reason: 'interrupted' } }) }));
    const immediate = await runDoubaoCard(request({ workspaceDir: dir, listing, run: async () => ok('38459709161696514') }));
    assert.equal(immediate.outcome, 'deferred');
    assert.match(immediate.outcome === 'deferred' ? immediate.reason : '', /PENDING_SETTLING/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('clear-duplicate --hash releases the brief the refusal is about, not just the newest one', async () => {
  const dir = await workspace();
  try {
    const run = async (): Promise<DoubaoDispatchOutcome> => ok('38459709161696514');
    const card = (message: string) => request({ workspaceDir: dir, dispatch: { ...dispatch, message }, cardStatus: 'Backlog', run });
    await runDoubaoCard(card('NEW-ISSUE P-NIN-22 A'));
    await runDoubaoCard(card('NEW-ISSUE P-NIN-22 B'));
    const refused = await runDoubaoCard(card('NEW-ISSUE P-NIN-22 A'));
    const reason = refused.outcome === 'refused' ? refused.reason : '';
    // The refusal prints the exact hash it is about — on A → B → A the newest entry is B, so dropping "the last
    // one" would release B and leave A still refused. This is the exit the message points at.
    const hash = /--hash (sha256:[0-9a-f]{64})/.exec(reason)?.[1];
    assert.ok(hash, 'the refusal names the hash, not just the subcommand');
    const cleared = await clearDuplicateBrief(dir, 'NIN-123', { host, hash });
    assert.equal(cleared.changed, true);
    assert.match(cleared.reason, /forgot 1 brief/);
    assert.equal((await runDoubaoCard(card('NEW-ISSUE P-NIN-22 A'))).outcome, 'dispatched', 'A is released');
    assert.equal((await runDoubaoCard(card('NEW-ISSUE P-NIN-22 B'))).outcome, 'refused', 'B was not collateral damage');
    const missing = await clearDuplicateBrief(dir, 'NIN-123', { host, hash: 'sha256:' + '0'.repeat(64) });
    assert.equal(missing.changed, false);
    assert.match(missing.reason, /NOT_FOUND/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a pending whose startedAt is in the future is not treated as "just started" forever', async () => {
  const dir = await workspace();
  try {
    const spawned = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run: async () => ok('38459709161696514') }));
    assert.equal(spawned.outcome, 'dispatched');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.ok(read.ok);
    const record = read.registry.agents[0]!;
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    await writeRegistry(join(dir, 'agent-registry.json'), {
      ...read.registry,
      agents: [{
        ...record,
        pending: { phase: 'spawned', kind: 'spawn', dispatchId: 'd-future', attempt: 1, briefHash: 'sha256:' + 'a'.repeat(64), startedAt: future, host, pid: null, sessionId: null }
      }]
    });
    // Read literally, `now - startedAt` is negative and stays "younger than the 60 s grace" on every tick, so
    // the card deferred forever. An unknown (future) age is treated as old instead.
    const outcome = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run: async () => ok('38459709161696514') }));
    assert.notEqual(outcome.outcome, 'deferred');
    assert.match(outcome.outcome === 'refused' ? outcome.reason : '', /PENDING_OVERDUE/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// NIN-846 (2026-12-23): a spawn that died before writing its pid left a record with no `lastRun`, and the
// defect gate refused the card forever — no evidence can supply a field only a finished run writes.
test('a spawn intent that never reached a process does not brick the card forever', async () => {
  const dir = await workspace();
  try {
    const first = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run: async () => ok('38459709161696514') }));
    assert.equal(first.outcome, 'dispatched');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.ok(read.ok);
    const record = read.registry.agents[0]!;
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    await writeRegistry(join(dir, 'agent-registry.json'), {
      ...read.registry,
      agents: [{
        ...record,
        sessionId: null, lastRun: null, recentRuns: [],
        pending: { phase: 'intent', kind: 'spawn', dispatchId: 'd-dead', attempt: 1, briefHash: 'sha256:' + 'a'.repeat(64), startedAt: stale, host, pid: null, sessionId: null }
      }]
    });
    // The gate no longer refuses: the tick gets as far as launching a child. There is no `doubao` binary in the
    // test sandbox, so reaching a spawn attempt IS the proof the card is released again.
    let released = false;
    try {
      const retry = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run: async () => ok('38459709161696514') }));
      released = !(retry.outcome === 'refused' && /RECORD_DEFECTIVE/.test(retry.reason));
    } catch (error) {
      released = /ENOENT/.test(String(error));
    }
    assert.ok(released, 'a dead spawn intent must not be reported as RECORD_DEFECTIVE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a conversation that cannot prove its last run is still refused (the guard is not weakened)', async () => {
  const dir = await workspace();
  try {
    const first = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run: async () => ok('38459709161696514') }));
    assert.equal(first.outcome, 'dispatched');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.ok(read.ok);
    await writeRegistry(join(dir, 'agent-registry.json'), {
      ...read.registry,
      agents: [{ ...read.registry.agents[0]!, lastRun: null, recentRuns: [], pending: null }]
    });
    const retry = await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run: async () => ok('38459709161696514') }));
    assert.equal(retry.outcome, 'refused');
    assert.match(retry.outcome === 'refused' ? retry.reason : '', /RECORD_DEFECTIVE/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('clear-duplicate --hash matches the whole hash, never a prefix or a bare scheme (Muse round 2)', async () => {
  const dir = await workspace();
  try {
    const run = async (): Promise<DoubaoDispatchOutcome> => ok('38459709161696514');
    await runDoubaoCard(request({ workspaceDir: dir, cardStatus: 'Backlog', run }));
    // `startsWith` made this destructive: `sha256:` matched every entry, so a truncated value silently cleared
    // the entire history — an `--all` nobody asked for, on the command that is meant to be the narrow exit.
    for (const prefix of ['sha256:', 'sha256:0', '']) {
      const attempt = await clearDuplicateBrief(dir, 'NIN-123', { host, hash: prefix });
      assert.equal(attempt.changed, false, `${JSON.stringify(prefix)} must not match`);
      assert.match(attempt.reason, /NOT_FOUND/);
    }
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    assert.ok(read.ok);
    assert.equal(read.registry.agents[0]?.recentRuns?.length, 1, 'nothing was cleared by a near-miss');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an unreadable lock is a refusal, not a busy deferral (PR #36 review, should-fix 1)', async () => {
  // A fresh lock file that carries no token is owner-shaped with no owner: the acquire path classifies it
  // `unreadable`. Treating that as `busy` deferred the card and only changed the prefix, so a permissions
  // problem still looked like a healthy queue that never moves.
  assert.deepEqual(classifyLockFailure(new LockBusy('locks/workspace.lock', null, 'the lock file is unreadable but young', 'unreadable')), {
    kind: 'io',
    reason: 'LOCK_UNREADABLE: locks/workspace.lock (the lock file is unreadable but young)'
  });
  assert.deepEqual(classifyLockFailure(new LockBusy('locks/workspace.lock', null, 'held by a live owner')), {
    kind: 'busy',
    reason: 'LOCK_BUSY: locks/workspace.lock (held by a live owner)'
  });
  const dir = await workspace();
  try {
    // The lock files live directly in the workspace dir, not in a `locks/` subdirectory.
    await writeFile(join(dir, 'workspace.lock'), 'not a token');
    const outcome = await runDoubaoCard(request({ workspaceDir: dir, run: async () => { throw new Error('a refused dispatch must not spawn'); } }));
    assert.equal(outcome.outcome, 'refused');
    assert.match(outcome.outcome === 'refused' ? outcome.reason : '', /^LOCK_UNREADABLE: /);
    // The same failure on the clear path must not end up as `LOCK_BUSY: LOCK_UNREADABLE: ...`.
    const cleared = await clearDuplicateBrief(dir, 'NIN-123');
    assert.equal(cleared.changed, false);
    assert.match(cleared.reason, /^LOCK_UNREADABLE: /);
    assert.doesNotMatch(cleared.reason, /LOCK_BUSY/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// §7: the dispatcher used to stamp both ends of a run from a clock frozen at tick start, so a two-minute
// dispatch was recorded as `startedAt == endedAt` and every duration in the registry history was zero.
test('a run that takes time records a duration even when the tick clock is frozen', async () => {
  const dir = await workspace();
  const frozen = Date.parse('2026-12-16T23:00:00.000Z');
  try {
    const result = await runDoubaoCard(request({
      workspaceDir: dir,
      now: () => frozen,
      run: async () => { await new Promise((resolve) => setTimeout(resolve, 60)); return ok('38459709161696514'); }
    }));
    assert.equal(result.outcome, 'dispatched');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    const run = read.ok ? read.registry.agents[0]?.lastRun : null;
    assert.ok(run !== null && run !== undefined);
    const started = Date.parse(String(run?.startedAt));
    const ended = Date.parse(String(run?.endedAt));
    assert.ok(ended > started, `endedAt ${String(run?.endedAt)} must be after startedAt ${String(run?.startedAt)}`);
    assert.ok(ended - started >= 50, 'the recorded duration covers the run, not a single tick instant');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a second card in the same project gets its own conversation, named with its identifier', async () => {
  const dir = await workspace();
  try {
    const named: string[] = [];
    const rename = async (options: { sessionId: string; title: string }): Promise<{ ok: boolean }> => { named.push(`${options.sessionId}:${options.title}`); return { ok: true }; };
    const first = await runDoubaoCard(request({ workspaceDir: dir, rename, run: async () => ok('38459709161696514') }));
    assert.equal(first.outcome === 'dispatched' && first.mode, 'spawn');
    const second = await runDoubaoCard(request({
      workspaceDir: dir,
      identifier: 'NIN-555',
      dispatch: { projectId: 'P-NIN-22', message: 'NEW-ISSUE NIN-555', kind: 'new-issue', issueId: 'NIN-555' },
      rename,
      run: async (options) => {
        assert.equal(options.sessionId, undefined, 'a new card must never be handed the project\'s existing conversation');
        return ok('38461022613229315');
      }
    }));
    assert.equal(second.outcome === 'dispatched' && second.mode, 'spawn');
    assert.equal(second.outcome === 'dispatched' && second.sessionId, '38461022613229315');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    const agents = read.ok ? read.registry.agents : [];
    assert.equal(agents.length, 2, 'one record per card');
    assert.deepEqual(agents.flatMap((agent) => agent.issueIds).sort(), ['NIN-123', 'NIN-555']);
    // The name is the card number and nothing else — the owner's rule for a scannable chat list.
    assert.deepEqual(named, ['38459709161696514:NIN-123', '38461022613229315:NIN-555']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a comment on the same card still resumes that card\'s own conversation', async () => {
  const dir = await workspace();
  try {
    await runDoubaoCard(request({ workspaceDir: dir, rename: async () => ({ ok: true }), run: async () => ok('38459709161696514') }));
    let seen: string | undefined;
    const control = await runDoubaoCard(request({
      workspaceDir: dir,
      dispatch: { projectId: 'P-NIN-22', message: 'FEEDBACK NIN-123', kind: 'control', issueId: 'NIN-123' },
      run: async (options) => { seen = options.sessionId; return { ...ok('38459709161696514'), mode: 'resume', requestedSessionId: '38459709161696514' }; }
    }));
    assert.equal(seen, '38459709161696514');
    assert.equal(control.outcome === 'dispatched' && control.mode, 'resume');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a rename that fails is reported, and the dispatch still counts as delivered', async () => {
  const dir = await workspace();
  try {
    const result = await runDoubaoCard(request({ workspaceDir: dir, rename: async () => ({ ok: false, reason: 'rename exited 1' }), run: async () => ok('38459709161696514') }));
    assert.equal(result.outcome, 'dispatched');
    const read = await readRegistry(join(dir, 'agent-registry.json'));
    const record = read.ok ? read.registry.agents[0] : undefined;
    assert.equal(record?.sessionId, '38459709161696514', 'the conversation is a fact whatever the name says');
    assert.equal(record?.state, 'active');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

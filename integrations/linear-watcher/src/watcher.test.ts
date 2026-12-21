import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dispatchCandidates, poll, pollWithLock } from './watcher.js';
import { emptyState, parseState } from './validate.js';

/** Live `active` records must be fresh or the TTL liveness policy treats them as stale. */
const freshStamp = (offsetMs = 0): string => new Date(Date.now() - offsetMs).toISOString();

async function fixture(active: boolean, monitorMixed = false) {
  const root = await mkdtemp(join(tmpdir(), 'watcher-e2e-'));
  const project = join(root, 'project');
  const bin = join(root, 'bin');
  const state = join(root, 'state.json');
  const lock = join(root, 'watch.lock');
  const log = join(root, 'dispatch.log');
  await mkdir(join(project, '.linear'), { recursive: true });
  await mkdir(bin);
  await writeFile(join(project, '.linear', 'auth.json'), '{}');
  await writeFile(join(root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: root, agents: [
    { projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: active ? 'active' : 'idle', updatedAt: active ? freshStamp() : '2026-01-01T00:00:00Z' }
  ] }));
  const backlog = [{ id: 'NIN-8', uuid: 'u8', identifier: 'NIN-8', title: 'new', createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-22', project: 'P' }];
  // Two monitor cards, deliberately: `reconcileMonitor` refuses a boundary with more than one, which is the
  // "monitor read failed, ordinary dispatch must still work" path the suite exercises.
  if (monitorMixed) backlog.push(
    { id: 'NIN-24', uuid: 'u24', identifier: 'NIN-24', title: 'monitor', createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-24', project: 'Monitor' },
    { id: 'NIN-25', uuid: 'u25', identifier: 'NIN-25', title: 'monitor-2', createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-24', project: 'Monitor' }
  );
  // The poll now reads the project once with no `--status` filter, so the fake returns every assigned
  // card regardless of which status names the caller might have named.
  const all = [...backlog, { id: 'NIN-9', uuid: 'u9', identifier: 'NIN-9', title: 'working', createdAt: '2026-01-01T00:00:00Z', status: 'InProgress', statusType: 'started', projectId: 'P-NIN-22', project: 'P' }];
  const linear = `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==='auth'&&a[1]==='whoami') console.log(JSON.stringify({ok:true,data:{account:{id:'me',name:'me'},workspace:{id:'ws',name:'P',urlKey:'p'}}}));else if(a[0]==='me') console.log(JSON.stringify({id:'me'}));
else if(a[0]==='issue') console.log(JSON.stringify({issues:${JSON.stringify(all)},pageInfo:{hasNextPage:false}}));
else if(a[0]==='comment') console.log(JSON.stringify({comments:[{id:'c1',body:'[CHECK-PROGRESS]',createdAt:'2026-01-02T00:00:00Z',author:{id:'stakeholder'}}]}));
else console.log('{}');`;
  await writeFile(join(bin, 'linear'), linear, { mode: 0o700 });
  await writeFile(join(bin, 'opencode'), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'session' && a[1] === 'list') {
  console.log(JSON.stringify([{ id: 'ses_main' }, { id: 'ses_worker' }]));
  process.exit(0);
}
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(a)+'\\n');
`, { mode: 0o700 });
  await chmod(join(bin, 'linear'), 0o700); await chmod(join(bin, 'opencode'), 0o700);
  return { root, project, bin, state, lock, log };
}

test('end to end defers new work while active but delivers issue feedback', async () => {
  const f = await fixture(true);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    const result = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false });
    assert.equal(result.dispatches, 1);
    assert.equal(result.queued, 1);
    const log = await readFile(f.log, 'utf8');
    assert.match(log, /CHECK-PROGRESS NIN-9/);
    assert.doesNotMatch(log, /NEW-ISSUE/);
    const saved = JSON.parse(await readFile(f.state, 'utf8'));
    assert.equal(saved.processedComments['NIN-9'], 'c1');
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('monitor issues are excluded from queues and live config is read each poll', async () => {
  const f = await fixture(false, true); const oldPath = process.env.PATH; process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    const config = join(f.root, 'config.json'); const options = { projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: config, projectId: 'P-NIN-22', dryRun: false };
    await writeFile(config, JSON.stringify({ schemaVersion: 1, agentMonitor: { projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1', displayTimezone: 'UTC+8' } }));
    await writeFile(f.state, JSON.stringify({ ...emptyState(), pendingNewIssues: { 'P-NIN-22': ['NIN-24'] }, processedComments: { 'NIN-24': 'old' } }));
    await poll(options);
    const state = JSON.parse(await readFile(f.state, 'utf8')); assert.deepEqual(state.pendingNewIssues['P-NIN-22'], []); assert.equal(state.processedComments['NIN-24'], undefined);
    const log = await readFile(f.log, 'utf8'); assert.doesNotMatch(log, /NIN-24/);
    await writeFile(config, JSON.stringify({ schemaVersion: 1 })); await poll(options);
    const after = JSON.parse(await readFile(f.state, 'utf8')); assert.ok(!after.pendingNewIssues['P-NIN-24']);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('only recurrent polls reconcile and monitor failure preserves ordinary dispatch', async () => {
  const f = await fixture(false, true); const oldPath = process.env.PATH; process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    const config = join(f.root, 'config.json'); await writeFile(config, JSON.stringify({ schemaVersion: 1, agentMonitor: { projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1', displayTimezone: 'UTC+8' } }));
    const base = { projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: config, projectId: 'P-NIN-22', dryRun: true };
    const oneShot = await poll(base); assert.equal(oneShot.monitor, undefined);
    const recurrent = await poll({ ...base, everyMs: 300_000 }); assert.equal(recurrent.monitor?.attempted, true); assert.match(recurrent.monitor?.warning ?? '', /exactly one|failed/);
    assert.doesNotMatch(await readFile(f.log, 'utf8').catch(() => ''), /NIN-24/);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('idle capacity releases one new issue and does not repeat it', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await writeFile(f.state, JSON.stringify(emptyState()));
    const options = { projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false };
    await poll(options);
    await poll(options);
    const log = await readFile(f.log, 'utf8');
    assert.equal((log.match(/NEW-ISSUE/g) ?? []).length, 1);
    assert.equal((log.match(/CHECK-PROGRESS/g) ?? []).length, 1);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('missing agent-registry.json (ENOENT) falls back to empty registry without throwing', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await rm(join(f.root, 'agent-registry.json'));
    await writeFile(f.state, JSON.stringify({ ...emptyState(), processedComments: { 'NIN-9': 'c1' }, dispatchedNewIssues: ['NIN-8'] }));
    const result = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: true });
    assert.equal(result.dispatches, 0);
    assert.equal(result.queued, 0);
    assert.equal(result.deferred, false);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('fresh workspace initialized from agent-registry.example.json polls cleanly with dispatches=0', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    const example = JSON.parse(await readFile(new URL('../../../agent-registry.example.json', import.meta.url), 'utf8'));
    assert.equal(example.version, 1);
    assert.deepEqual(example.agents, []);
    await writeFile(join(f.root, 'agent-registry.json'), JSON.stringify({ ...example, workspace: f.root }));
    await writeFile(f.state, JSON.stringify({ ...emptyState(), processedComments: { 'NIN-9': 'c1' }, dispatchedNewIssues: ['NIN-8'] }));
    const result = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: true });
    assert.equal(result.dispatches, 0);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('a missing session defers instead of throwing, and never auto-creates one (NIN-389)', async () => {
  const f = await fixture(true);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await writeFile(join(f.bin, 'opencode'), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'session' && a[1] === 'list') { console.log('[]'); process.exit(0); }
if (a[0] === 'session' && a[1] === 'export') { console.error('Session not found'); process.exit(1); }
require('node:fs').appendFileSync(${JSON.stringify(f.log)}, JSON.stringify(a)+'\\n');
`, { mode: 0o700 });
    const diagnostics: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { diagnostics.push(args.map(String).join(' ')); };
    let result;
    try { result = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false }); }
    finally { console.error = originalError; }
    assert.equal(result.dispatches, 0, 'a missing session must not kill the poll');
    assert.match(diagnostics.join('\n'), /SESSION_MISSING/, 'the skip is reported, not silent');
    await assert.rejects(readFile(f.log, 'utf8'), { code: 'ENOENT' }, 'opencode run is never invoked for an absent session');
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('empty agent-registry.json falls back to .project-coordinator/adpc-session.json or defers safely', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await writeFile(join(f.root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: f.root, agents: [] }));
    await writeFile(f.state, JSON.stringify({ ...emptyState(), processedComments: { 'NIN-9': 'c1' } }));
    // Without adpc-session.json: defers safely instead of crashing
    const deferred = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false });
    assert.equal(deferred.dispatches, 0);
    assert.equal(deferred.deferred, true);

    // With adpc-session.json: dispatches NEW-ISSUE to coordinator session
    await mkdir(join(f.root, '.project-coordinator'), { recursive: true });
    await writeFile(join(f.root, '.project-coordinator', 'adpc-session.json'), JSON.stringify({ sessionId: 'ses_main' }));
    const dispatched = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false });
    assert.equal(dispatched.dispatches, 1);
    assert.match(await readFile(f.log, 'utf8'), /NEW-ISSUE P-NIN-22/);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('real linear comment list string author + authorId shape dispatches FEEDBACK via adpc-session fallback', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await writeFile(join(f.root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: f.root, agents: [] }));
    await mkdir(join(f.root, '.project-coordinator'), { recursive: true });
    await writeFile(join(f.root, '.project-coordinator', 'adpc-session.json'), JSON.stringify({ sessionId: 'ses_main' }));
    await writeFile(join(f.bin, 'linear'), `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==='auth'&&a[1]==='whoami') console.log(JSON.stringify({ok:true,data:{account:{id:'me',name:'me'},workspace:{id:'ws',name:'P',urlKey:'p'}}}));else if(a[0]==='me') console.log(JSON.stringify({id:'me'}));
else if(a[0]==='issue') console.log(JSON.stringify({issues:a.includes('Backlog')?[]:[{id:'NIN-371',uuid:'u371',identifier:'NIN-371',title:'t',createdAt:'2026-01-01T00:00:00Z',status:'InProgress',statusType:'started',projectId:'P-NIN-22',project:'P'}],pageInfo:{hasNextPage:false}}));
else if(a[0]==='comment') console.log(JSON.stringify({ok:true,data:[{id:'c_real_1',author:'Raymond同學',authorId:'6d2d2449-bf54-4c72-a1ff-ca3598de1155',body:'accepted the result',createdAt:'2026-12-03T09:26:18.640Z'}]}));
else console.log('{}');`, { mode: 0o700 });
    const res = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false });
    assert.equal(res.dispatches, 1);
    assert.match(await readFile(f.log, 'utf8'), /FEEDBACK NIN-371/);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('dispatchOpenCode verifies child subagent session via session export when omitted from session list', async () => {
  const f = await fixture(true);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await writeFile(join(f.bin, 'opencode'), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'session' && a[1] === 'list') { console.log(JSON.stringify([{ id: 'ses_main' }])); process.exit(0); }
if (a[0] === 'session' && a[1] === 'export' && a[2] === 'ses_worker') { console.log(JSON.stringify({ info: { id: 'ses_worker', parentID: 'ses_main', directory: process.cwd() } })); process.exit(0); }
if (a[0] === 'session' && a[1] === 'export') { console.error('Session not found'); process.exit(1); }
require('node:fs').appendFileSync(${JSON.stringify(f.log)}, JSON.stringify(a)+'\\n');
`, { mode: 0o700 });
    const res = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false });
    assert.equal(res.dispatches, 1);
    assert.match(await readFile(f.log, 'utf8'), /CHECK-PROGRESS NIN-9/);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('stale active registry still dispatches queued new work (NIN-389 regression)', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await writeFile(join(f.root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: f.root, agents: [
      { projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: 'active', updatedAt: freshStamp(45 * 60_000) }
    ] }));
    // Exactly the live shape: the issue was queued while the worker looked busy, then went stale.
    await writeFile(f.state, JSON.stringify({ ...emptyState(), pendingNewIssues: { 'P-NIN-22': ['NIN-8'] } }));
    const options = { projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false };
    await poll(options);
    const log = () => readFile(f.log, 'utf8');
    const newIssueCount = async (): Promise<number> => ((await log()).match(/NEW-ISSUE P-NIN-22/g) ?? []).length;
    assert.equal(await newIssueCount(), 1, 'a stale active record must not starve the queue forever');
    const saved = JSON.parse(await readFile(f.state, 'utf8'));
    assert.deepEqual(saved.dispatchedNewIssues, ['NIN-8']);
    await poll(options);
    assert.equal(await newIssueCount(), 1, 'the delivered issue must not be dispatched twice');
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('corrupt registry timestamp does not abort the poll or starve the queue (NIN-389 regression)', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await writeFile(join(f.root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: f.root, agents: [
      { projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: 'active', updatedAt: 'garbage-timestamp' }
    ] }));
    await writeFile(f.state, JSON.stringify({ ...emptyState(), pendingNewIssues: { 'P-NIN-22': ['NIN-8'] }, observedBusyCounts: {} }));
    const options = { projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false };
    const diagnostics: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { diagnostics.push(args.map(String).join(' ')); };
    try { await poll(options); } finally { console.error = originalError; }
    assert.match(diagnostics.join('\n'), /REGISTRY_STALE/, 'an unusable freshness signal is reported, not swallowed');
    assert.match(await readFile(f.log, 'utf8'), /NEW-ISSUE P-NIN-22/, 'the poll still dispatches instead of failing the whole tick');
    assert.deepEqual(JSON.parse(await readFile(f.state, 'utf8')).dispatchedNewIssues, ['NIN-8']);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('stale active record with a dead session falls back to the configured coordinator (NIN-389)', async () => {
  const f = await fixture(true);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await mkdir(join(f.root, '.project-coordinator'), { recursive: true });
    await writeFile(join(f.root, '.project-coordinator', 'adpc-session.json'), JSON.stringify({ sessionId: 'ses_main' }));
    await writeFile(join(f.root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: f.root, agents: [
      { projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: 'active', updatedAt: '2026-01-01T00:00:00Z' }
    ] }));
    await writeFile(join(f.state), JSON.stringify({ ...emptyState(), pendingNewIssues: { 'P-NIN-22': ['NIN-8'] }, observedBusyCounts: {} }));
    // Only ses_main exists: the stale record points at a session that is gone.
    await writeFile(join(f.bin, 'opencode'), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'session' && a[1] === 'list') { console.log(JSON.stringify([{ id: 'ses_main' }])); process.exit(0); }
if (a[0] === 'session' && a[1] === 'export') { console.error('Session not found'); process.exit(1); }
require('node:fs').appendFileSync(${JSON.stringify(f.log)}, JSON.stringify(a)+'\\n');
`, { mode: 0o700 });
    await chmod(join(f.bin, 'opencode'), 0o700);
    const result = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false });
    assert.ok(result.dispatches >= 1, 'the poll must reach the live configured session');
    const log = await readFile(f.log, 'utf8');
    assert.match(log, /"ses_main","NEW-ISSUE P-NIN-22"/, 'dispatch is routed to the coordinator, not the dead worker');
    assert.doesNotMatch(log, /"ses_worker"/);
    assert.deepEqual(JSON.parse(await readFile(f.state, 'utf8')).dispatchedNewIssues, ['NIN-8']);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('a non-regular agent-registry.json is rejected instead of blocking the poll', async () => {
  const f = await fixture(false);
  const { execFile } = await import('node:child_process');
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await rm(join(f.root, 'agent-registry.json'));
    await new Promise<void>((resolve, reject) => execFile('mkfifo', [join(f.root, 'agent-registry.json')], (error) => (error ? reject(error) : resolve())));
    const started = Date.now();
    await assert.rejects(
      poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false }),
      /is not a regular file/
    );
    assert.ok(Date.now() - started < 10_000, 'a FIFO must not block the read');
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('the busy TTL used for ordering is the configured one, not the default (NIN-389 review F13)', async () => {
  const f = await fixture(false);
  try {
    await mkdir(join(f.root, '.project-coordinator'), { recursive: true });
    await writeFile(join(f.root, '.project-coordinator', 'adpc-session.json'), JSON.stringify({ sessionId: 'ses_main' }));
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const registry = { version: 1, workspace: f.root, agents: [
      { projectId: 'P-NIN-22', issueIds: ['NIN-8'], sessionId: 'ses_worker', status: 'active' as const, updatedAt: tenMinutesAgo }
    ] };
    const now = Date.now();
    // Default 30m TTL: the record is still a capacity claim, so the owner keeps the work.
    assert.deepEqual(await dispatchCandidates(registry, 'P-NIN-22', f.root, 'NIN-8', now, 30 * 60_000), ['ses_worker', 'ses_main']);
    // A 1m TTL makes the same record stale, so the configured coordinator is tried first.
    assert.deepEqual(await dispatchCandidates(registry, 'P-NIN-22', f.root, 'NIN-8', now, 60_000), ['ses_main', 'ses_worker']);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a FIFO at the state path fails fast instead of parking the poll under the lock', async () => {
  const f = await fixture(false);
  const { execFile } = await import('node:child_process');
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await new Promise<void>((resolve, reject) => execFile('mkfifo', [f.state], (error) => (error ? reject(error) : resolve())));
    const started = Date.now();
    await assert.rejects(
      poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false }),
      /is not a regular file/
    );
    assert.ok(Date.now() - started < 10_000, 'the poll must not block on a FIFO state file');
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('a FIFO at adpc-session.json is ignored and the poll still finishes', async () => {
  const f = await fixture(false);
  const { execFile } = await import('node:child_process');
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await mkdir(join(f.root, '.project-coordinator'), { recursive: true });
    await new Promise<void>((resolve, reject) => execFile('mkfifo', [join(f.root, '.project-coordinator', 'adpc-session.json')], (error) => (error ? reject(error) : resolve())));
    const started = Date.now();
    // The unreadable session file must simply drop out of the candidate list: the work still moves
    // (to the registry worker here) instead of the poll hanging on the FIFO or throwing.
    const result = await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false });
    assert.ok(result.dispatches + result.queued >= 1, 'work is still accounted for');
    assert.ok(Date.now() - started < 10_000, 'the poll must not block on a FIFO coordinator session file');
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('an idle record is tried before an expired active one (NIN-389 review F17)', async () => {
  const f = await fixture(false);
  try {
    const longAgo = '2026-01-01T00:00:00Z';
    // Registry order deliberately puts the expired claim first.
    const registry = { version: 1, workspace: f.root, agents: [
      { projectId: 'P-NIN-22', issueIds: ['NIN-8'], sessionId: 'ses_stale', status: 'active' as const, updatedAt: longAgo },
      { projectId: 'P-NIN-22', issueIds: [], sessionId: 'ses_idle', status: 'idle' as const, updatedAt: longAgo }
    ] };
    const ordered = await dispatchCandidates(registry, 'P-NIN-22', f.root, 'NIN-8', Date.now(), 30 * 60_000);
    assert.deepEqual(ordered, ['ses_idle', 'ses_stale'], 'a live idle agent outranks an expired claim');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a workspace path that never resolves fails with a deadline instead of freezing the tick', async () => {
  const { withDeadline } = await import('./process.js');
  const started = Date.now();
  // The deadline timer is deliberately unref'd, so the test keeps the loop alive itself.
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    await assert.rejects(withDeadline(new Promise<never>(() => {}), 50, 'realpath workspace'), /did not finish within 50ms/);
    assert.ok(Date.now() - started < 2_000);
  } finally { clearTimeout(keepAlive); }
});

test('a dispatch that times out counts as dispatched, so the next tick cannot deliver it twice (NIN-389 review)', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  await writeFile(join(f.bin, 'opencode'), `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==='session'&&a[1]==='list'){console.log(JSON.stringify([{id:'ses_main'},{id:'ses_worker'}]));process.exit(0);}
if(a[0]==='session'&&a[1]==='export'){console.log(JSON.stringify({info:{id:a[2],parentID:'ses_main',directory:process.cwd()},messages:[]}));process.exit(0);}
require('node:fs').appendFileSync(${JSON.stringify(f.log)},JSON.stringify(a)+'\\n');
setTimeout(()=>process.exit(0), 5000);
`, { mode: 0o700 });
  await chmod(join(f.bin, 'opencode'), 0o700);
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    const options = { projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false, dispatchTimeoutMs: 300 };
    const first = await poll(options);
    // Two dispatches timed out here (the NIN-9 feedback and the queued NIN-8); both are recorded, not thrown.
    assert.equal(first.dispatches, 2, 'a timeout is recorded as a dispatch, not a failure');
    const state = JSON.parse(await readFile(f.state, 'utf8'));
    assert.deepEqual(state.pendingNewIssues['P-NIN-22'], [], 'the queue moves on, so a retry cannot re-run it');
    await poll(options);
    const runs = (await readFile(f.log, 'utf8')).trim().split('\n').filter(Boolean).length;
    assert.equal(runs, 2, 'the second tick must not dispatch either issue again');
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('a broken runtime file is announced once across ticks, and announced again if it breaks differently (PR #36 review)', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH; process.env.PATH = `${f.bin}:${oldPath}`;
  const original = console.error; const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.map((value) => String(value)).join(' ')); };
  const hits = (): string[] => errors.filter((line) => line.includes('TIMEOUT_CONFIG_IGNORED'));
  try {
    const options = { projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false };
    const runtime = join(f.root, '.project-coordinator');
    await mkdir(runtime, { recursive: true });
    await writeFile(join(runtime, 'watcher-runtime.json'), JSON.stringify({ dispatchTimeoutMs: 'banana' }));
    await poll(options); await poll(options);
    // The dedupe key lives in the state file, so the second poll has to read it back — a `parseState` that drops
    // the field makes this a per-process notice and the second poll logs again.
    assert.equal(hits().length, 1);
    await writeFile(join(runtime, 'watcher-runtime.json'), JSON.stringify({ dispatchTimeoutMs: 90 * 60_000 }));
    await poll(options);
    assert.equal(hits().length, 1);
    await writeFile(join(runtime, 'watcher-runtime.json'), '[]');
    await poll(options);
    assert.equal(hits().length, 2);
  } finally { console.error = original; process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('a dry-run tick decides but never writes the state it read', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    // A rehearsal must not consume the one-shot markers: `backlogSeeded` false here is exactly the state a
    // fresh (or freshly upgraded) project is in, and a dry run used to flip it on disk without the lock.
    await writeFile(f.state, JSON.stringify({ ...emptyState(), backlogSeeded: false }));
    const before = await stat(f.state);
    await poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: true });
    const after = await stat(f.state);
    const saved = JSON.parse(await readFile(f.state, 'utf8')) as { backlogSeeded: boolean; lastSeenStatus: Record<string, string>; cliVersion: string | null };
    assert.equal(after.mtimeMs, before.mtimeMs, 'dry run must not rewrite the state file at all');
    assert.equal(saved.backlogSeeded, false, 'dry run must not consume the seeding marker');
    assert.deepEqual(saved.lastSeenStatus, {}, 'dry run must not re-baseline status transitions');
    assert.equal(saved.cliVersion, null, 'dry run must not consume the once-per-version notice');
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('a dry-run tick takes no poll lock and writes no state', async () => {
  const f = await fixture(false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${f.bin}:${oldPath}`;
  try {
    await writeFile(f.state, JSON.stringify({ ...emptyState(), backlogSeeded: false }));
    const before = await stat(f.state);
    await pollWithLock({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: true });
    // 1) no lock file, so a rehearsal is safe next to a live watcher; 2) the state it read is byte-identical.
    assert.equal(await stat(f.lock).then(() => 'exists', () => 'missing'), 'missing');
    const after = await stat(f.state);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal((JSON.parse(await readFile(f.state, 'utf8')) as { backlogSeeded: boolean }).backlogSeeded, false);
  } finally { process.env.PATH = oldPath; await rm(f.root, { recursive: true, force: true }); }
});

test('a state written on the all-projects path is readable on the next tick', async () => {
  const root = await mkdtemp(join(tmpdir(), 'watcher-uuid-'));
  const project = join(root, 'project'); const bin = join(root, 'bin');
  const state = join(root, 'state.json'); const lock = join(root, 'watch.lock');
  const projectUuid = '60acdb6f-1711-4339-bfbc-7b2592a6d63c';
  const issues = [{ id: 'NIN-549', uuid: 'u549', identifier: 'NIN-549', title: 'card in a uuid-keyed project', createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId: projectUuid, project: 'Test' }];
  await mkdir(join(project, '.linear'), { recursive: true }); await mkdir(bin);
  await writeFile(join(project, '.linear', 'auth.json'), '{}');
  await writeFile(join(root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: root, agents: [] }));
  await writeFile(join(bin, 'linear'), `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==='auth'&&a[1]==='whoami') console.log(JSON.stringify({ok:true,data:{account:{id:'me',name:'me'},workspace:{id:'ws',name:'Test',urlKey:'test'}}}));
else if(a[0]==='me') console.log(JSON.stringify({id:'me'}));
else if(a[0]==='issue') console.log(JSON.stringify({issues:${JSON.stringify(issues)},pageInfo:{hasNextPage:false}}));
else if(a[0]==='comment') console.log(JSON.stringify({comments:[]}));
else console.log('{}');`, { mode: 0o700 });
  await writeFile(join(bin, 'opencode'), '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o700 });
  const oldPath = process.env.PATH; process.env.PATH = `${bin}:${oldPath}`;
  const options = { projectDir: project, workspaceDir: root, statePath: state, lockPath: lock, monitorConfigPath: join(root, 'missing-config.json'), dryRun: false };
  try {
    await poll(options);
    const written = JSON.parse(await readFile(state, 'utf8')) as { pendingNewIssues: Record<string, string[]>; observedBusyCounts: Record<string, number> };
    assert.deepEqual(Object.keys(written.pendingNewIssues), [projectUuid], 'the queue is bucketed by the project id Linear actually reported');
    // The regression: the second tick parses the file the first tick wrote. Before the fix this threw
    // "pending project key 60acdb6f-… is invalid" on every tick from the second one onwards.
    await poll(options);
    const reread = parseState(JSON.parse(await readFile(state, 'utf8')) as unknown);
    assert.deepEqual(Object.keys(reread.pendingNewIssues), [projectUuid]);
    assert.equal(await stat(lock).then(() => 'exists', () => 'missing'), 'missing', 'the lock is released again');
  } finally { process.env.PATH = oldPath; await rm(root, { recursive: true, force: true }); }
});

test('a queued card whose status came back null is not dispatched blind, and keeps its recorded status (2026-12-21)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'watcher-partial-'));
  const project = join(root, 'project');
  const bin = join(root, 'bin');
  const state = join(root, 'state.json');
  const lock = join(root, 'watch.lock');
  const log = join(root, 'dispatch.log');
  await mkdir(join(project, '.linear'), { recursive: true });
  await mkdir(bin);
  await writeFile(join(project, '.linear', 'auth.json'), '{}');
  await writeFile(join(root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: root, agents: [
    { projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: 'idle', updatedAt: '2026-01-01T00:00:00Z' }
  ] }));
  // Both reads (the first and the retry) come back with NIN-7's status null — a partial response that does not clear.
  const all = [
    { id: 'NIN-7', uuid: 'u7', identifier: 'NIN-7', title: 'unknown', createdAt: '2026-01-01T00:00:00Z', status: null, statusType: null, projectId: 'P-NIN-22', project: 'P' },
    { id: 'NIN-8', uuid: 'u8', identifier: 'NIN-8', title: 'new', createdAt: '2026-01-02T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-22', project: 'P' }
  ];
  await writeFile(join(bin, 'linear'), `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==='auth'&&a[1]==='whoami') console.log(JSON.stringify({ok:true,data:{account:{id:'me',name:'me'},workspace:{id:'ws',name:'P',urlKey:'p'}}}));
else if(a[0]==='me') console.log(JSON.stringify({id:'me'}));
else if(a[0]==='issue') console.log(JSON.stringify({issues:${JSON.stringify(all)},pageInfo:{hasNextPage:false}}));
else if(a[0]==='comment') console.log(JSON.stringify({comments:[]}));
else console.log('{}');`, { mode: 0o700 });
  await writeFile(join(bin, 'opencode'), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'session' && a[1] === 'list') { console.log(JSON.stringify([{ id: 'ses_main' }, { id: 'ses_worker' }])); process.exit(0); }
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(a)+'\\n');
`, { mode: 0o700 });
  await chmod(join(bin, 'linear'), 0o700); await chmod(join(bin, 'opencode'), 0o700);
  await writeFile(state, JSON.stringify({ ...emptyState(), pendingNewIssues: { 'P-NIN-22': ['NIN-7'] }, backlogDispatched: { 'NIN-7': true }, lastSeenStatus: { 'NIN-7': 'Backlog' } }));
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const result = await poll({ projectDir: project, workspaceDir: root, statePath: state, lockPath: lock, monitorConfigPath: join(root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false });
    assert.equal(result.dispatches, 0, 'no card is started on a status we could not read');
    await assert.rejects(() => stat(log), /ENOENT/, 'the dispatcher was never invoked');
    const saved = parseState(JSON.parse(await readFile(state, 'utf8')));
    assert.equal(saved.lastSeenStatus['NIN-7'], 'Backlog', 'the recorded status is neither overwritten with "" nor dropped');
    assert.deepEqual(saved.pendingNewIssues['P-NIN-22'], ['NIN-7', 'NIN-8'], 'the unreadable card keeps its slot; the readable one joins behind it');
    assert.equal(saved.backlogDispatched['NIN-7'], true, 'the dispatched gate is untouched');
  } finally { process.env.PATH = oldPath; await rm(root, { recursive: true, force: true }); }
});

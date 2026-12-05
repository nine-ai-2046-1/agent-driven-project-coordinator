import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { poll } from './watcher.js';
import { emptyState } from './validate.js';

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
    { projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: active ? 'active' : 'idle', updatedAt: '2026-01-01T00:00:00Z' }
  ] }));
  const backlog = [{ id: 'NIN-8', uuid: 'u8', identifier: 'NIN-8', title: 'new', createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-22', project: 'P' }];
  if (monitorMixed) backlog.push({ id: 'NIN-24', uuid: 'u24', identifier: 'NIN-24', title: 'monitor', createdAt: '2026-01-01T00:00:00Z', status: 'Backlog', statusType: 'backlog', projectId: 'P-NIN-24', project: 'Monitor' });
  const linear = `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==='auth'&&a[1]==='whoami') console.log(JSON.stringify({ok:true,data:{account:{id:'me',name:'me'},workspace:{id:'ws',name:'P',urlKey:'p'}}}));else if(a[0]==='me') console.log(JSON.stringify({id:'me'}));
else if(a[0]==='issue') console.log(JSON.stringify({issues:a.includes('Backlog')?${JSON.stringify(backlog)}:[{id:'NIN-9',uuid:'u9',identifier:'NIN-9',title:'working',createdAt:'2026-01-01T00:00:00Z',status:'InProgress',statusType:'started',projectId:'P-NIN-22',project:'P'}],pageInfo:{hasNextPage:false}}));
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

test('dispatchOpenCode fails closed before opencode run when session does not exist', async () => {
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
    await assert.rejects(
      poll({ projectDir: f.project, workspaceDir: f.root, statePath: f.state, lockPath: f.lock, monitorConfigPath: join(f.root, 'missing-config.json'), projectId: 'P-NIN-22', dryRun: false }),
      /does not exist.*refusing to auto-create/
    );
    await assert.rejects(readFile(f.log, 'utf8'), { code: 'ENOENT' });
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

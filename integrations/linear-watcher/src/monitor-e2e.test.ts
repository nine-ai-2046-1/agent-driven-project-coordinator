import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { poll, pollWithLock } from './watcher.js';
import { emptyState } from './validate.js';

/** Live `active` records must be fresh or the TTL liveness policy treats them as stale. */
const freshStamp = (offsetMs = 0): string => new Date(Date.now() - offsetMs).toISOString();

interface Scenario { viewer: string; monitorStatus: string; monitorCount: number; failStatus?: boolean; active?: boolean }
async function fixture(scenario: Scenario) {
  const root = await mkdtemp(join(tmpdir(), 'monitor-e2e-')); const project = join(root, 'project'); const bin = join(root, 'bin'); const calls = join(root, 'calls'); const scenarioPath = join(root, 'scenario.json');
  await mkdir(join(project, '.linear'), { recursive: true }); await mkdir(bin); await writeFile(join(project, '.linear', 'auth.json'), '{}'); await writeFile(scenarioPath, JSON.stringify(scenario));
  await writeFile(join(root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: root, agents: scenario.active ? [{ projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: 'active', updatedAt: freshStamp() }] : [] }));
  const linear = `#!/usr/bin/env node\nconst fs=require('fs');const a=process.argv.slice(2);const s=JSON.parse(fs.readFileSync(${JSON.stringify(scenarioPath)}));fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+'\\n');if(a[0]==='auth'&&a[1]==='whoami'){console.log(JSON.stringify({ok:true,data:{account:{id:s.viewer,name:s.viewer},workspace:{id:'ws',name:'M',urlKey:'m'}}}));}else if(a[0]==='me'){console.log(JSON.stringify({id:s.viewer}));}else if(a[0]==='issue'&&a[1]==='list'&&a.includes('P-NIN-24')){const items=Array.from({length:s.monitorCount},(_,i)=>({id:'NIN-'+(500+i),uuid:'u'+i,identifier:'NIN-'+(500+i),title:'control',createdAt:'2026-01-01T00:00:00Z',status:s.monitorStatus,statusType:'started',projectId:'P-NIN-24',project:'Monitor'}));console.log(JSON.stringify({issues:items,pageInfo:{hasNextPage:false}}));}else if(a[0]==='issue'&&a[1]==='list'){console.log(JSON.stringify({issues:[],pageInfo:{hasNextPage:false}}));}else if(a[0]==='issue'&&a[1]==='status'){if(s.failStatus)process.exit(9);else {s.monitorStatus=a[3];fs.writeFileSync(${JSON.stringify(scenarioPath)},JSON.stringify(s));}}else console.log('{}');`;
  await writeFile(join(bin, 'linear'), linear, { mode: 0o700 }); await chmod(join(bin, 'linear'), 0o700);
  return { root, project, bin, calls, scenarioPath, options: { projectDir: project, workspaceDir: root, statePath: join(root, 'state.json'), lockPath: join(root, 'lock'), monitorConfigPath: join(root, 'config.json'), projectId: 'P-NIN-22', everyMs: 60_000, dryRun: false } };
}
const config = JSON.stringify({ schemaVersion: 1, agentMonitor: { projectNumber: 24, projectId: 'P-NIN-24', providerProjectId: 'c4edb311-f863-4ac9-a1d6-09af2cd916f1', configuredAt: '2026-01-01T00:00:00.000Z', displayTimezone: 'UTC+8' } });

test('live config plus idle/working transitions and one-shot semantics', async () => {
  const f = await fixture({ viewer: 'viewer-1', monitorStatus: 'Agent-idle', monitorCount: 1 }); const old = process.env.PATH; process.env.PATH = `${f.bin}:${old}`;
  try {
    const first = await poll({ projectDir: f.options.projectDir, workspaceDir: f.options.workspaceDir, statePath: f.options.statePath, lockPath: f.options.lockPath, monitorConfigPath: f.options.monitorConfigPath, projectId: f.options.projectId, dryRun: false }); assert.equal(first.monitor, undefined);
    await writeFile(f.options.monitorConfigPath, config);
    const idle = await poll(f.options); assert.equal(idle.monitor?.status, 'Agent-idle'); assert.equal(idle.monitor?.changed, false);
    const scenario = JSON.parse(await readFile(f.scenarioPath, 'utf8')); scenario.active = true; await writeFile(f.scenarioPath, JSON.stringify(scenario)); await writeFile(join(f.root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: f.root, agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: 'active', updatedAt: freshStamp() }] }));
    const working = await poll(f.options); assert.equal(working.monitor?.status, 'Agent-working'); assert.equal(working.monitor?.changed, true);
    const stable = await poll(f.options); assert.equal(stable.monitor?.changed, false);
    const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.filter((args) => args[0] === 'issue' && args[1] === 'status').length, 1);
    assert.ok(calls.filter((args) => args[0] === 'issue' && args[1] === 'status').every((args) => args.length === 5 && args[0] === 'issue' && args[1] === 'status'));
    // The card is asked for as `me`: a UUID costs a second `user(id:)` lookup that the CLI relabels as NOT_FOUND.
    assert.ok(calls.filter((args) => args[0] === 'issue' && args[1] === 'list' && args.includes('P-NIN-24')).every((args) => args[args.indexOf('--assignee') + 1] === 'me'));
  } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
});

test('concurrent recurrent polls serialize status reconciliation', async () => {
  const f = await fixture({ viewer: 'viewer-1', monitorStatus: 'Agent-idle', monitorCount: 1, active: true }); const old = process.env.PATH; process.env.PATH = `${f.bin}:${old}`;
  try {
    await writeFile(f.options.monitorConfigPath, config);
    const results = await Promise.allSettled([pollWithLock(f.options), pollWithLock(f.options)]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
    const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.filter((args) => args[0] === 'issue' && args[1] === 'status').length, 1);
  } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
});

test('viewer change, zero/multiple tickets and update failure are observable without mutation', async () => {
  const f = await fixture({ viewer: 'viewer-1', monitorStatus: 'Agent-idle', monitorCount: 0 }); const old = process.env.PATH; process.env.PATH = `${f.bin}:${old}`;
  try {
    await writeFile(f.options.monitorConfigPath, config);
    let result = await poll(f.options); assert.match(result.monitor?.warning ?? '', /found 0/);
    let scenario = JSON.parse(await readFile(f.scenarioPath, 'utf8')); scenario.monitorCount = 2; scenario.viewer = 'viewer-2'; await writeFile(f.scenarioPath, JSON.stringify(scenario));
    result = await poll(f.options); assert.match(result.monitor?.warning ?? '', /found 2/);
    scenario = JSON.parse(await readFile(f.scenarioPath, 'utf8')); scenario.monitorCount = 1; scenario.failStatus = true; await writeFile(f.scenarioPath, JSON.stringify(scenario));
    await writeFile(join(f.root, 'agent-registry.json'), JSON.stringify({ version: 1, workspace: f.root, agents: [{ projectId: 'P-NIN-22', issueIds: ['NIN-9'], sessionId: 'ses_worker', status: 'active', updatedAt: freshStamp() }] }));
    result = await poll({ ...f.options, dryRun: false }); assert.match(result.monitor?.warning ?? '', /failed/);
  } finally { process.env.PATH = old; await rm(f.root, { recursive: true, force: true }); }
});

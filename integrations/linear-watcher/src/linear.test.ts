import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { getAssignedIssues, getLatestComment, validateProjectAuth } from './linear.js';

async function fakeLinear(projectDir: string, body: string): Promise<string> {
  const bin = join(projectDir, 'bin');
  await mkdir(join(projectDir, '.linear'), { recursive: true });
  await writeFile(join(projectDir, '.linear', 'auth.json'), '{}', { mode: 0o600 });
  await mkdir(bin, { recursive: true });
  const path = join(bin, 'linear');
  await writeFile(path, body, { mode: 0o700 });
  await chmod(path, 0o700);
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  return old ?? '';
}

test('auth and issue polling paginate using the target folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconst a=process.argv.slice(2);\nif(a[0]==='issue'){const next=a.includes('--cursor')?'':',C2'; console.log(JSON.stringify({issues:[{id:'NIN-'+(next?'2':'1'),uuid:'u',identifier:'NIN-'+(next?'2':'1'),title:'x',createdAt:'2026-01-01T00:00:00Z',status:'Backlog',statusType:'backlog',projectId:'P-NIN-22',project:'P'}],pageInfo:{hasNextPage:!!next,endCursor:next||null}}));} else console.log(JSON.stringify({ok:true,data:{account:{id:'viewer-1',name:'V'},workspace:{id:'ws-1',name:'W',urlKey:'nineai'}}}));`);
  try {
    await validateProjectAuth(dir);
    const result = await getAssignedIssues(dir, 'P-NIN-22');
    assert.equal(result.backlog.length, 2);
    assert.equal(result.inProgress.length, 2);
  } finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

test('latest comment is selected by creation time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconsole.log(JSON.stringify({comments:[{id:'old',body:'old',createdAt:'2026-01-01T00:00:00Z',author:{id:'me'}},{id:'new',body:'[CHECK-AGENTS]',createdAt:'2026-01-02T00:00:00Z',author:{id:'other'}}]}));`);
  try { assert.equal((await getLatestComment(dir, 'NIN-1'))?.id, 'new'); }
  finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

test('missing folder-local auth fails before Linear is run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  try { await assert.rejects(() => validateProjectAuth(dir), /folder-local Linear authentication/); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('preflight gate is a single folder-scoped auth whoami call (NIN-391)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const calls = join(dir, 'calls.jsonl');
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconst fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))},JSON.stringify({argv:a,cwd:process.cwd()})+'\\n');if(a[0]==='auth'&&a[1]==='whoami')console.log(JSON.stringify({ok:true,data:{account:{id:'viewer-1',name:'Raymond同學'},workspace:{id:'ws-1',name:'nineai',urlKey:'nineai'}}}));else console.log(JSON.stringify({ok:true,data:{authenticated:true}}));`);
  try {
    const identity = await validateProjectAuth(dir);
    const recorded = (await readFile(calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; cwd: string });
    assert.deepEqual(recorded.map((item) => item.argv), [['auth', 'whoami', '--json']]);
    const canonical = await realpath(dir);
    assert.ok(recorded.every((item) => item.cwd === canonical));
    assert.ok(!recorded.some((item) => item.argv[0] === 'me'));
    assert.ok(!recorded.some((item) => item.argv[0] === 'auth' && item.argv[1] === 'status'));
    assert.equal(identity.dir, canonical);
    assert.equal(identity.viewer.id, 'viewer-1');
    assert.equal(identity.viewer.name, 'Raymond同學');
    assert.deepEqual(identity.workspace, { id: 'ws-1', name: 'nineai', urlKey: 'nineai' });
  } finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

test('preflight gate forwards expectations and maps exit 3 to an identity mismatch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const calls = join(dir, 'calls.jsonl');
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconst fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))},JSON.stringify(a)+'\\n');if(a.includes('--expect-user')&&a[a.indexOf('--expect-user')+1]==='nope')process.exit(3);console.log(JSON.stringify({ok:true,data:{account:{id:'viewer-1',name:'V'},workspace:{id:'ws-1',name:'nineai',urlKey:'nineai'}}}));`);
  try {
    const identity = await validateProjectAuth(dir, { workspace: 'nineai', user: 'viewer-1' });
    assert.equal(identity.viewer.id, 'viewer-1');
    assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)), [['auth', 'whoami', '--json', '--expect-workspace', 'nineai', '--expect-user', 'viewer-1']]);
    await assert.rejects(() => validateProjectAuth(dir, { user: 'nope' }), /does not match the expected workspace\/user/);
  } finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

test('preflight gate maps exit 2 to missing folder-local authentication', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nprocess.exit(2);`);
  try { await assert.rejects(() => validateProjectAuth(dir), /folder-local Linear authentication is missing/); }
  finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

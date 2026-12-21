import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { getLatestComment, getProjectIssues, runLinear, validateProjectAuth } from './linear.js';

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
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconst a=process.argv.slice(2);\nif(a[0]==='issue'){const next=a.includes('--cursor')?'':',C2'; console.log(JSON.stringify({issues:[{id:'NIN-'+(next?'2':'1'),uuid:'u',identifier:'NIN-'+(next?'2':'1'),title:'x',createdAt:'2026-01-01T00:00:00Z',status:'Backlog',statusType:'backlog',projectId:'P-NIN-22',project:'P'}],pageInfo:{hasNextPage:!!next,endCursor:next||null}}));} else if(a[0]==='auth'&&a[1]==='whoami'){console.log(JSON.stringify({ok:true,data:{account:{id:'viewer-1',name:'V'},workspace:{id:'ws-1',name:'W',urlKey:'nineai'}}}));} else console.log('{}');`);
  try {
    await validateProjectAuth(dir);
    const result = await getProjectIssues(dir, 'P-NIN-22');
    assert.equal(result.length, 2, 'one unfiltered query, paginated: no --status filter narrows the read');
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
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconst fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))},JSON.stringify({argv:a,cwd:process.cwd()})+'\\n');console.log(JSON.stringify({ok:true,data:{account:{id:'viewer-1',name:'Raymond同學'},workspace:{id:'ws-1',name:'nineai',urlKey:'nineai'}}}));`);
  try {
    const identity = await validateProjectAuth(dir);
    const recorded = (await readFile(calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; cwd: string });
    assert.deepEqual(recorded.map((item) => item.argv), [['auth', 'whoami', '--json']], 'exactly one Linear call, and it is whoami');
    assert.ok(recorded.every((item) => typeof item.cwd === 'string'));
    assert.ok(!recorded.some((item) => item.argv[0] === 'me'));
    assert.ok(!recorded.some((item) => item.argv[1] === 'status'));
    const canonical = await realpath(dir);
    assert.ok(recorded.every((item) => item.cwd === canonical), 'every Linear call runs in the folder');
    assert.equal(identity.dir, canonical);
    assert.equal(identity.viewer.id, 'viewer-1');
    assert.equal(identity.viewer.name, 'Raymond同學');
    assert.deepEqual(identity.workspace, { id: 'ws-1', name: 'nineai', urlKey: 'nineai' });
  } finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

test('preflight gate maps exit 2 to missing folder-local authentication', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nprocess.exit(2);`);
  try { await assert.rejects(() => validateProjectAuth(dir), /folder-local Linear authentication is missing/); }
  finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

test('the gate fails fast when the folder binding is missing or the workspace does not match', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconst a=process.argv.slice(2);if(a.includes('--expect-workspace')){console.error(JSON.stringify({ok:false,error:{code:'FORBIDDEN',exitCode:3,message:'workspace mismatch'}}));process.exit(3);}console.error(JSON.stringify({ok:false,error:{code:'AUTH_REQUIRED',exitCode:2,message:'no auth'}}));process.exit(2);`);
  try {
    await assert.rejects(validateProjectAuth(dir), /folder-local Linear authentication is missing/);
    await assert.rejects(validateProjectAuth(dir, { workspace: 'nineai' }), /does not match the expected workspace/);
  } finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

test('a hung Linear CLI call is bounded instead of freezing the poll', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-linear-timeout-'));
  try {
    const bin = join(dir, 'bin'); await mkdir(bin);
    await writeFile(join(bin, 'linear'), '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o700 });
    await chmod(join(bin, 'linear'), 0o700);
    await writeFile(join(dir, '.linear-placeholder'), '');
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    process.env.ADPC_LINEAR_TIMEOUT = '1s';
    try {
      const started = Date.now();
      await assert.rejects(
        () => runLinear(dir, ['me', '--json'], 'linear me'),
        /LINEAR_TIMEOUT: linear me/,
        'a hung linear child must surface as a timeout, not an endless await'
      );
      assert.ok(Date.now() - started < 20_000);
    } finally { process.env.PATH = oldPath; delete process.env.ADPC_LINEAR_TIMEOUT; }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a perpetually advancing cursor fails at the page ceiling instead of looping forever', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-cursor-cap-'));
  try {
    const script = `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'issue') {
  const i = a.indexOf('--cursor');
  const next = i === -1 ? 1 : Number(a[i + 1]) + 1;
  console.log(JSON.stringify({ issues: [], pageInfo: { hasNextPage: true, endCursor: String(next) } }));
} else console.log('{}');`;
    const project = join(dir, 'project');
    await mkdir(project, { recursive: true });
    await mkdir(join(project, '.linear'), { recursive: true });
    await writeFile(join(project, '.linear', 'auth.json'), '{}');
    const bin = join(dir, 'bin'); await mkdir(bin);
    await writeFile(join(bin, 'linear'), script, { mode: 0o700 });
    await chmod(join(bin, 'linear'), 0o700);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      await assert.rejects(() => getProjectIssues(project, 'P-NIN-22'), /pagination exceeded/);
    } finally { process.env.PATH = oldPath; }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a repeating pagination cursor fails instead of looping forever', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-cursor-'));
  try {
    const script = `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'issue') console.log(JSON.stringify({ issues: [], pageInfo: { hasNextPage: true, endCursor: 'C1' } }));
else console.log('{}');`;
    const project = join(dir, 'project');
    await mkdir(project, { recursive: true });
    await mkdir(join(project, '.linear'), { recursive: true });
    await writeFile(join(project, '.linear', 'auth.json'), '{}');
    const bin = join(dir, 'bin'); await mkdir(bin);
    await writeFile(join(bin, 'linear'), script, { mode: 0o700 });
    await chmod(join(bin, 'linear'), 0o700);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      await assert.rejects(() => getProjectIssues(project, 'P-NIN-22'), /repeated pagination cursor/);
    } finally { process.env.PATH = oldPath; }
  } finally { await rm(dir, { recursive: true, force: true }); }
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

test('a partial issue listing is re-read before any card is treated as unreadable (2026-12-21)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const counter = join(dir, 'reads.txt');
  const node = (id: string, identifier: string, status: string | null) => ({ id, uuid: id, identifier, title: 'x', createdAt: '2026-01-01T00:00:00Z', status, statusType: status === null ? null : 'backlog', projectId: 'P-NIN-22', project: 'P' });
  const old = await fakeLinear(dir, `#!/usr/bin/env node
const fs=require('fs');const a=process.argv.slice(2);const p=${JSON.stringify(counter)};
if(a[0]!=='issue'){console.log('{}');process.exit(0);}
const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));
const first=${JSON.stringify(node('u1','NIN-1','Backlog'))};
const blank=${JSON.stringify(node('u2','NIN-2',null))};
if(n===1){console.log(JSON.stringify({issues:[first,blank],pageInfo:{hasNextPage:false,endCursor:null}}));}
else{const fixed={...blank,status:'Backlog',statusType:'backlog'};console.log(JSON.stringify({issues:[first,fixed],pageInfo:{hasNextPage:false,endCursor:null}}));}
`);
  try {
    const issues = await getProjectIssues(dir, 'P-NIN-22');
    assert.equal(Number(await readFile(counter, 'utf8')), 2, 'the null moved between calls, so one re-read is enough');
    assert.equal(issues.length, 2);
    assert.ok(issues.every((issue) => issue.statusUnknown === undefined), 'nothing is left marked unreadable when the re-read is clean');
    assert.deepEqual(issues.map((issue) => issue.status), ['Backlog', 'Backlog']);
  } finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

test('a listing that stays partial after the retries keeps the card and its queue slot instead of failing the tick', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const counter = join(dir, 'reads.txt');
  const node = (id: string, identifier: string, status: string | null) => ({ id, uuid: id, identifier, title: 'x', createdAt: '2026-01-01T00:00:00Z', status, statusType: status === null ? null : 'backlog', projectId: 'P-NIN-22', project: 'P' });
  const old = await fakeLinear(dir, `#!/usr/bin/env node
const fs=require('fs');const a=process.argv.slice(2);const p=${JSON.stringify(counter)};
if(a[0]!=='issue'){console.log('{}');process.exit(0);}
const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));
console.log(JSON.stringify({issues:[${JSON.stringify(node('u1','NIN-1','Backlog'))},${JSON.stringify(node('u2','NIN-2',null))}],pageInfo:{hasNextPage:false,endCursor:null}}));
`);
  try {
    const issues = await getProjectIssues(dir, 'P-NIN-22');
    assert.equal(Number(await readFile(counter, 'utf8')), 3, 'the retries are bounded: one read plus two re-reads');
    assert.deepEqual(issues.map((issue) => issue.identifier), ['NIN-1', 'NIN-2'], 'the unreadable card is kept, not dropped');
    assert.equal(issues[0]?.statusUnknown, undefined);
    assert.equal(issues[1]?.statusUnknown, true);
  } finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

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
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconst a=process.argv.slice(2);\nif(a[0]==='issue'){const next=a.includes('--cursor')?'':',C2'; console.log(JSON.stringify({issues:[{id:'NIN-'+(next?'2':'1'),uuid:'u',identifier:'NIN-'+(next?'2':'1'),title:'x',createdAt:'2026-01-01T00:00:00Z',status:'Backlog',statusType:'backlog',projectId:'P-NIN-22',project:'P'}],pageInfo:{hasNextPage:!!next,endCursor:next||null}}));} else console.log('{}');`);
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

test('preflight gate uses folder-local auth status plus live me and never auth whoami', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linear-watcher-'));
  const calls = join(dir, 'calls.jsonl');
  const old = await fakeLinear(dir, `#!/usr/bin/env node\nconst fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))},JSON.stringify({argv:a,cwd:process.cwd()})+'\\n');if(a[0]==='me')console.log(JSON.stringify({id:'viewer-1'}));else console.log(JSON.stringify({ok:true,data:{authenticated:true}}));`);
  try {
    await validateProjectAuth(dir);
    const recorded = (await readFile(calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; cwd: string });
    assert.deepEqual(recorded.map((item) => item.argv), [['auth', 'status', '--json'], ['me', '--json']]);
    const canonical = await realpath(dir);
    assert.ok(recorded.every((item) => item.cwd === canonical));
    assert.ok(!recorded.some((item) => item.argv.includes('whoami')));
    assert.ok(!recorded.some((item) => item.argv[0] === 'auth' && item.argv[1] === 'whoami'));
  } finally { process.env.PATH = old; await rm(dir, { recursive: true, force: true }); }
});

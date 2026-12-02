import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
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

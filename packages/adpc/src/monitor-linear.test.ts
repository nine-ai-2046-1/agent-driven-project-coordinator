import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseProject, resolveMonitorProject } from './monitor-linear.js';

test('setup monitor resolution uses exact folder auth and canonical project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-linear-')); const bin = join(root, 'bin'); const project = join(root, 'project'); const old = process.env.PATH;
  try {
    await mkdir(bin); await mkdir(join(project, '.linear'), { recursive: true }); await writeFile(join(project, '.linear', 'auth.json'), '{}');
    await writeFile(join(bin, 'linear'), `#!/usr/bin/env node\nconst a=process.argv.slice(2); if(a[0]==='auth') console.log('{}'); else if(a[0]==='project') console.log(JSON.stringify({id:'c4edb311-f863-4ac9-a1d6-09af2cd916f1',uuid:'c4edb311-f863-4ac9-a1d6-09af2cd916f1',identifier:'P-NIN-24'}));`, { mode: 0o700 }); await chmod(join(bin, 'linear'), 0o700); process.env.PATH = `${bin}:${old}`;
    const result = await resolveMonitorProject('24', project); assert.equal(result.projectId, 'P-NIN-24'); assert.equal(result.projectNumber, 24);
    await assert.rejects(resolveMonitorProject('NIN-24', project), /project number/);
  } finally { process.env.PATH = old; await rm(root, { recursive: true, force: true }); }
});

test('invalid Linear project response fails closed', () => {
  assert.throws(() => parseProject('{"id":"x","identifier":"24"}'), /UUID/);
  assert.throws(() => parseProject('not-json'), /invalid JSON/);
});

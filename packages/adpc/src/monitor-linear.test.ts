import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseProject, resolveMonitorProject } from './monitor-linear.js';

const fixturePath = resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'test',
  'fixtures',
  'transcripts',
  'linear',
  '0.1.0',
  'project-get-P-NIN-24.stdout.json'
);

test('setup monitor resolution uses exact folder auth and real Linear CLI transcript', async () => {
  const fixtureRaw = await readFile(fixturePath, 'utf8');
  const root = await mkdtemp(join(tmpdir(), 'monitor-linear-'));
  const bin = join(root, 'bin');
  const project = join(root, 'project');
  const old = process.env.PATH;
  try {
    await mkdir(bin);
    await mkdir(join(project, '.linear'), { recursive: true });
    await writeFile(join(project, '.linear', 'auth.json'), '{}');
    const calls = join(root, 'calls.jsonl');
    await writeFile(
      join(bin, 'linear'),
      `#!/usr/bin/env node\nconst fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(join(root, 'calls.jsonl'))},JSON.stringify(a)+'\\n');if(a[0]==='auth') console.log(JSON.stringify({ok:true,data:{authenticated:true}})); else if(a[0]==='me') console.log(JSON.stringify({id:'viewer-1'})); else if(a[0]==='project') process.stdout.write(${JSON.stringify(fixtureRaw)});`,
      { mode: 0o700 }
    );
    await chmod(join(bin, 'linear'), 0o700);
    process.env.PATH = `${bin}:${old}`;
    const byNumber = await resolveMonitorProject('24', project);
    assert.equal(byNumber.projectId, 'P-NIN-24');
    assert.equal(byNumber.projectNumber, 24);
    assert.equal(byNumber.providerProjectId, 'c4edb311-f863-4ac9-a1d6-09af2cd916f1');

    const byFull = await resolveMonitorProject('P-NIN-24', project);
    assert.equal(byFull.projectId, 'P-NIN-24');
    assert.equal(byFull.providerProjectId, 'c4edb311-f863-4ac9-a1d6-09af2cd916f1');

    await assert.rejects(resolveMonitorProject('NIN-24', project), /project number/);

    const recorded = (await readFile(join(root, 'calls.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
    const authGates = recorded.filter((argv) => argv[0] === 'auth');
    assert.ok(authGates.length >= 1);
    assert.ok(authGates.every((argv) => argv.join(' ') === 'auth status --json'));
    assert.ok(recorded.filter((argv) => argv.join(' ') === 'me --json').length === authGates.length);
    assert.ok(!recorded.some((argv) => argv.join(' ') === 'auth whoami --json'));
  } finally {
    process.env.PATH = old;
    await rm(root, { recursive: true, force: true });
  }
});

test('invalid Linear project response fails closed', () => {
  assert.throws(() => parseProject('{"id":"x","identifier":"24"}'), /UUID/);
  assert.throws(() => parseProject('{"ok":true,"data":{"id":"c4edb311-f863-4ac9-a1d6-09af2cd916f1"}}'), /lacks identifier, slugId, and url/);
  assert.throws(() => parseProject('{"ok":false,"error":"not found"}'), /ok=false/);
  assert.throws(() => parseProject('not-json'), /invalid JSON/);
});
